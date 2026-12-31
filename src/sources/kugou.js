import {
  BROWSER_UA,
  HIRES_KBPS_THRESHOLD,
  HQ_LOSSY_FORMAT_RE,
  KUGOU_ATTR1_HIRES_24_MASK,
  KUGOU_ATTR1_HIRES_96_MASK,
  LX_MUSIC_UA,
  MIRROR_HEDGE_DELAY_MS,
  consumeSubrequest,
} from "../config.js";
import { getCachedDirectDoc } from "../cache.js";
import { isCircuitOpen, isMirrorCoolingDown, recordSourceLatency } from "../metrics.js";
import { classifyJsonMirrorFailure, fetchJsonWithStatus, probeMirrorPool, runMirrorPool } from "../net.js";
import {
  decodeHtmlEntities,
  durationSeconds,
  encodeId,
  estimateKbps,
  foldLatinDiacritics,
  getKugouBackupBase,
  getKugouKxwaBase,
  getKugouSearchUrl,
  isCleanUnencryptedAudio,
  isExplicitLossyUrl,
  isSafeSegmentId,
  isSafeUpstreamUrl,
  normalizeAudioHref,
  parseBitrateKbps,
} from "../utils.js";
import { cleanKuwoTitle } from "./kuwo.js";

export function cleanKugouArtist(raw) {
  return decodeHtmlEntities(raw)
    .replace(/\s*、\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildKugouArtworkUrl(rawCover) {
  const raw = String(rawCover || "").trim();
  if (!raw) return undefined;
  const sized = raw.replace(/\{size\}/gi, "400").replace(/^http:\/\//i, "https://");
  if (!/^https:\/\//i.test(sized) || sized.includes("{") || sized.includes("}")) return undefined;
  return isSafeUpstreamUrl(sized) ? sized : undefined;
}

export async function searchKugou(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q || (!ignoreCircuit && isCircuitOpen("kg"))) return [];
  const base = getKugouSearchUrl(env);
  const sep = base.includes("?") ? "&" : "?";
  const keyword = foldLatinDiacritics(q)
    .replace(/,\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!keyword) return [];
  // Kugou mobile search requires %20-encoded spaces (URLSearchParams '+' breaks matching).
  const url = `${base}${sep}format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=10`;
  consumeSubrequest(ctx);
  const res = await fetchJsonWithStatus(url, 3200, { "user-agent": BROWSER_UA });
  const apiOk = res.data?.status === 1 || (res.data?.status === undefined && !Number(res.data?.errcode));
  const rows = res.ok && apiOk && Array.isArray(res.data?.data?.info) ? res.data.data.info : null;
  const validResponse = Boolean(res.ok && apiOk && (rows || res.data?.status === 1));
  recordSourceLatency("kg", res.ms, validResponse, res.status, ctx, "search");
  if (!rows || rows.length === 0) return [];

  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const hash = String(item.hash || "").trim();
    const sqhash = String(item.sqhash || "").trim();
    const rawName = String(item.songname || item.songname_original || "").trim();
    if (!hash || !sqhash || !rawName || !isSafeSegmentId(hash, 256)) continue;

    const title = cleanKuwoTitle(rawName);
    if (!title) continue;
    const artist = cleanKugouArtist(item.singername || "Kugou");
    const album = decodeHtmlEntities(item.album_name || "");
    const duration = durationSeconds(item.duration, { isMs: false });
    const artworkURL =
      buildKugouArtworkUrl(item.trans_param?.union_cover) || buildKugouArtworkUrl(item.album_sizable_cover);

    const sqSize = Number(item.sqfilesize) || 0;
    const sqKbps = (sqSize > 0 && duration > 0 ? estimateKbps(sqSize, duration) : 0) || 950;
    const rawAttr1 = Number(item.trans_param?.qualitymap?.attr1);
    const attr1 = Number.isFinite(rawAttr1) && rawAttr1 !== -1 ? rawAttr1 >>> 0 : 0;
    const hasHiRes96 = (attr1 & KUGOU_ATTR1_HIRES_96_MASK) !== 0;
    const hasHiRes24 = hasHiRes96 || (attr1 & KUGOU_ATTR1_HIRES_24_MASK) !== 0;
    const hiresRank = hasHiRes96 ? 2 : hasHiRes24 || sqKbps >= HIRES_KBPS_THRESHOLD ? 1 : 0;
    const kbps = hasHiRes96 ? Math.max(sqKbps, 3000) : hasHiRes24 ? Math.max(sqKbps, 1800) : sqKbps;

    out.push({
      id: encodeId({ s: "kg", i: hash, ...(duration ? { d: duration } : {}) }),
      title,
      artist: artist || "Kugou",
      album,
      ...(artworkURL ? { artworkURL } : {}),
      ...(duration ? { duration } : {}),
      format: "flac",
      audioQuality: hiresRank > 0 ? "HI_RES_LOSSLESS" : "LOSSLESS",
      _source: "kg",
      _tier: 2,
      _kbps: kbps,
      _cdKbps: sqKbps,
      _hiresRank: hiresRank,
    });
  }
  return out;
}

function buildKgMirrors(id, { preferFastCd = false, hasFallback = false, ctx = null, env = null } = {}) {
  const encId = encodeURIComponent(id);
  const extractCleanFlac = (res) => {
    if (!res.ok || res.data?.code !== 200) return null;
    const href = normalizeAudioHref(res.data?.url);
    const fmt = String(res.data?.format || "").trim().toLowerCase();
    if (
      !href ||
      !isCleanUnencryptedAudio(res.data, href) ||
      isExplicitLossyUrl(href) ||
      HQ_LOSSY_FORMAT_RE.test(fmt)
    ) {
      return null;
    }
    return {
      url: href,
      br: parseBitrateKbps(res.data?.br) || 950,
      _losslessCandidate: true,
    };
  };

  const makeKxwaMirror = (name, base, { flacOnly = false, pinned = false } = {}) => ({
    name,
    ...(pinned ? { pinned: true } : {}),
    timeoutMs: hasFallback ? 3400 : 4800,
    run: async (timeout, signal) => {
      const t0 = Date.now();
      const requestedQuality = preferFastCd || flacOnly ? "flac" : "hires";
      const firstUrl = `${base}/?source=kg&songmid=${encId}&quality=${requestedQuality}`;
      const res = await fetchJsonWithStatus(
        firstUrl,
        Math.min(timeout, 2400),
        { "user-agent": LX_MUSIC_UA },
        { signal },
      );
      const doc = extractCleanFlac(res);
      if (doc) {
        return { doc, status: res.status, ms: Date.now() - t0 };
      }
      const fail = classifyJsonMirrorFailure(res);
      // kxwa silently downgrades Kugou quality=hires to 128k MP3 when only 16-bit FLAC exists; retry quality=flac on catalog misses only.
      if (requestedQuality === "hires" && fail.catalogMiss && !signal?.aborted) {
        const rem = timeout - (Date.now() - t0);
        if (rem >= 350) {
          const flacUrl = `${base}/?source=kg&songmid=${encId}&quality=flac`;
          consumeSubrequest(ctx);
          const resFlac = await fetchJsonWithStatus(
            flacUrl,
            Math.min(rem, 2200),
            { "user-agent": LX_MUSIC_UA },
            { signal },
          );
          const flacDoc = extractCleanFlac(resFlac);
          if (flacDoc) {
            return { doc: flacDoc, status: resFlac.status, ms: Date.now() - t0 };
          }
          const secondFail = classifyJsonMirrorFailure(resFlac);
          if (!secondFail.aborted && !secondFail.endpointBroken && secondFail.status === 0) {
            return { doc: null, ms: Date.now() - t0, ...fail };
          }
          return { doc: null, ms: Date.now() - t0, ...secondFail };
        }
      }
      return { doc: null, ms: Date.now() - t0, ...fail };
    },
  });

  const mirrors = [
    makeKxwaMirror("kxwa", getKugouKxwaBase(env), {
      pinned: !preferFastCd && !isMirrorCoolingDown("kg", "kxwa"),
    }),
  ];
  const backupBase = getKugouBackupBase(env);
  if (backupBase) {
    // yy1.zddyr.top returns 525/timeout on quality=hires; keep backup mirror on quality=flac for reliable lossless failover.
    mirrors.push(makeKxwaMirror("kxwa-backup", backupBase, { flacOnly: true }));
  }
  return mirrors;
}

async function resolveKugou(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, excludeMirrors = null, signal = null, ctx = null, env = null } = {},
) {
  const totalBudgetMs = prewarm ? 2800 : hasFallback ? 3600 : 5200;
  const mirrors = buildKgMirrors(id, { preferFastCd, hasFallback, ctx, env });
  return runMirrorPool("kg", mirrors, {
    totalBudgetMs,
    hedgeDelayMs: preferFastCd ? MIRROR_HEDGE_DELAY_MS : 1800,
    maxMirrors: prewarm ? 1 : 0,
    allowLastResort: !prewarm,
    excludeMirrors,
    parentSignal: signal,
    ctx,
  });
}

export function probeKgMirrors(id, ctx, env = null) {
  if (!id) return Promise.resolve();
  return probeMirrorPool("kg", buildKgMirrors(id, { preferFastCd: true, hasFallback: true, ctx, env }), {
    timeoutMs: 2000,
    ctx,
  });
}

export function getKgDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("kg", id, ctx, resolveKugou, opts);
}
