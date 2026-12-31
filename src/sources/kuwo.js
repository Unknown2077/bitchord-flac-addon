import {
  BROWSER_UA,
  CJK_CHAR_RE,
  HQ_LOSSY_FORMAT_RE,
  KUWO_FF_HIRES_KBPS,
  LX_MUSIC_UA,
  MAX_KUWO_SEARCH_BYTES,
  MIRROR_HEDGE_DELAY_MS,
  consumeSubrequest,
} from "../config.js";
import { getCachedDirectDoc } from "../cache.js";
import { isCircuitOpen, isMirrorCoolingDown, recordSourceLatency } from "../metrics.js";
import {
  classifyJsonMirrorFailure,
  fetchJsonWithStatus,
  probeMirrorPool,
  readCappedBytes,
  redirectMirrorOutcome,
  resolveRedirectMirror,
  runMirrorPool,
  safeFetch,
} from "../net.js";
import {
  cleanTrackTitle,
  decodeHtmlEntities,
  durationSeconds,
  encodeId,
  estimateKbps,
  getKuwoHaitangwBase,
  getKuwoHaitangwCcBase,
  getKuwoNxinxzBase,
  getKuwoSearchUrl,
  getKuwoZddyrBase,
  getNeteaseKxwaBase,
  isCleanUnencryptedAudio,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  normalizeAudioHref,
  parseBitrateKbps,
} from "../utils.js";

export function cleanKuwoArtist(raw) {
  return decodeHtmlEntities(raw)
    .replace(/\s*&\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

const KUWO_VARIANT_PRESERVE_RE =
  /(?:\b(?:off\s*-?\s*vocal|vocal\s*off|less\s*vocal|without\s*vocal|instrumental|karaoke|backing\s*track|minus\s*one|originally\s+performed\s+by|in\s+the\s+style\s+of|made\s+famous\s+by|tribute\s+to|acoustic|unplugged|remix|rmix|funkymix|ultimix|megamix|x[-–—\s]?mix|(?:select|mega|dj|club|extended)[-–—\s]+mix|the\s+first\s+take|(?:a\s*capp?ella|[a-z]{2,}pella)|lo[-–—\s]?fi|piano\s+(?:cover|version|ver\.?)|drumless|sped\s+up|slowed|live|in\s+concert|bootleg|tv\s*-?\s*size|anime\s*-?\s*size|game\s*-?\s*size|short\s+ver(?:sion)?)\b|(?:^|[^\p{L}\p{N}])inst\.?(?=$|[^\p{L}\p{N}])|伴奏|纯音乐|无人声|消音|翻自|カラオケ|インスト(?:ゥ?ル?メンタル|(?=$|[^\p{Script=Katakana}ー]))|オフ[・\s]?[ボヴ]ーカル|ボーカルオフ|歌なし|ボーカルなし|アコースティック|リミックス|テレビサイズ|アニメサイズ|ゲームサイズ|ショート\s*(?:サイズ|バージョン|ver\.?)|TV版|动画版|DJ版|串烧|电音版)/giu;

function hasVariantTagInText(text, tag) {
  if (!text || !tag) return false;
  if (CJK_CHAR_RE.test(tag)) return text.toLowerCase().includes(tag.toLowerCase());
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "iu").test(text);
}

export function cleanKuwoTitle(raw) {
  const full = decodeHtmlEntities(raw);
  const preservedTags = [];
  const stripAndPreserve = (text, re) =>
    text.replace(re, (match) => {
      const scanText = match.replace(/《[^》]*》/gu, " ");
      for (const m of scanText.matchAll(KUWO_VARIANT_PRESERVE_RE)) {
        const cleanedTag = m[0].replace(/^[^\p{L}\p{N}]+/u, "").trim();
        if (cleanedTag) preservedTags.push(cleanedTag);
      }
      return "";
    });
  let stripped = stripAndPreserve(full, /\s*[-–—]\s*《[^》]*》.*$/u);
  stripped = stripAndPreserve(
    stripped,
    /(?<=.+)\s*[-–—]\s*[^-–—]*(?:TV动画|片尾曲|片头曲|插曲|主题曲|推广曲|宣传曲|广告曲|片中曲|表演歌曲|发布会|原声带|剧场版|电视剧|网络剧)[^-–—]*$/u,
  );
  stripped = stripAndPreserve(
    stripped,
    /\s*[（(][^）)]*(?:TV动画|片尾曲|片头曲|插曲|主题曲|电影|剧场版)[^）)]*[）)]\s*$/u,
  );
  let decoded = stripped.replace(/\s+/g, " ").trim() || full;
  for (const tag of preservedTags) {
    if (!hasVariantTagInText(decoded, tag)) {
      decoded = `${decoded} (${tag})`;
    }
  }
  return cleanTrackTitle(decoded);
}

export function parseKuwoJson(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_KUWO_SEARCH_BYTES) return null;
  if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to single-quote normalization.
  }
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const code = ch.charCodeAt(0);
    if (inSingle) {
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) break;
        if (next.charCodeAt(0) < 0x20) {
          out += " ";
          i += 1;
        } else if (next === "'") {
          out += "'";
          i += 1;
        } else if (next === '"') {
          out += '\\"';
          i += 1;
        } else if (/["\\/bfnrtu]/.test(next)) {
          out += ch + next;
          i += 1;
        } else {
          out += "\\\\" + next;
          i += 1;
        }
      } else if (ch === "'") {
        out += '"';
        inSingle = false;
      } else if (ch === '"') {
        out += '\\"';
      } else if (code < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
    } else if (inDouble) {
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) break;
        if (next.charCodeAt(0) < 0x20) {
          out += " ";
          i += 1;
        } else if (next === "'") {
          out += "'";
          i += 1;
        } else if (/["\\/bfnrtu]/.test(next)) {
          out += ch + next;
          i += 1;
        } else {
          out += "\\\\" + next;
          i += 1;
        }
      } else if (ch === '"') {
        out += '"';
        inDouble = false;
      } else if (code < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
    } else if (ch === "'") {
      out += '"';
      inSingle = true;
    } else if (ch === '"') {
      out += '"';
      inDouble = true;
    } else {
      out += ch;
    }
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function buildKuwoArtworkUrl(rawPic) {
  const pic = String(rawPic || "").trim();
  if (!pic) return undefined;
  if (/^https?:\/\//i.test(pic)) {
    const upgraded = pic.replace(/^http:\/\//i, "https://");
    return isSafeUpstreamUrl(upgraded) ? upgraded : undefined;
  }
  if (pic.includes("..") || pic.includes("\\") || !/^[a-z0-9/._-]+$/i.test(pic)) return undefined;
  const clean = pic.replace(/^\/+/, "").replace(/^120\//, "300/");
  if (!clean || clean === "." || clean.endsWith("/")) return undefined;
  return `https://img4.kuwo.cn/star/albumcover/${clean}`;
}

export async function searchKuwo(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q || (!ignoreCircuit && isCircuitOpen("kw"))) return [];
  const base = getKuwoSearchUrl(env);
  const url = new URL(base);
  url.searchParams.set("all", q);
  url.searchParams.set("ft", "music");
  url.searchParams.set("rformat", "json");
  url.searchParams.set("encoding", "utf8");
  url.searchParams.set("pn", "0");
  url.searchParams.set("rn", "10");
  url.searchParams.set("vipver", "1");

  const t0 = Date.now();
  let parsed = null;
  let status = 0;
  consumeSubrequest(ctx);
  try {
    const res = await safeFetch(
      url,
      {
        headers: { "user-agent": BROWSER_UA },
        signal: AbortSignal.timeout(4500),
      },
      fetch,
      3,
    );
    status = res.status;
    if (res.ok) {
      const capped = await readCappedBytes(res, MAX_KUWO_SEARCH_BYTES);
      parsed = parseKuwoJson(new TextDecoder().decode(capped));
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    status = 0;
  }
  const ms = Date.now() - t0;
  const rows = Array.isArray(parsed?.abslist) ? parsed.abslist : null;
  const validResponse = Boolean(rows || (parsed && ("TOTAL" in parsed || "HIT" in parsed)));
  recordSourceLatency("kw", ms, validResponse, status, ctx, "search");
  if (!rows || rows.length === 0) return [];

  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const dcId = String(item.DC_TARGETID || "").trim();
    const rid = String(item.MUSICRID || "").replace(/^MUSIC_/i, "").trim();
    const rawId = dcId && dcId !== "0" ? dcId : rid;
    const rawName = String(item.SONGNAME || item.NAME || "").trim();
    if (!rawId || !rawName) continue;
    const formats = String(item.FORMATS || "");
    const minfo = String(item.MINFO || "");
    const nMinfo = String(item.N_MINFO || "");
    const hasFlac = /\b(?:AL|HIR|EX)?FLAC\b/i.test(formats) || /format:flac/i.test(minfo);
    if (!hasFlac) continue;

    const title = cleanKuwoTitle(rawName);
    if (!title) continue;
    const artist = cleanKuwoArtist(item.ARTIST || "Kuwo");
    const album = decodeHtmlEntities(item.ALBUM || "");
    const duration = durationSeconds(item.DURATION, { isMs: false });
    const artworkURL = buildKuwoArtworkUrl(item.web_albumpic_short) || buildKuwoArtworkUrl(item.hts_MVPIC);

    let ffKbps = 950;
    const sizeMatch =
      /level:ff,[^;]*format:flac,size:([\d.]+)\s*Mb/i.exec(minfo) ||
      /format:flac,size:([\d.]+)\s*Mb/i.exec(minfo);
    if (sizeMatch && duration > 0) {
      const est = estimateKbps(Number(sizeMatch[1]) * 1024 * 1024, duration);
      if (est > 0) ffKbps = est;
    }

    const hrInfoText = `${nMinfo};${minfo}`;
    const hrEntryMatch = /level:hr,bitrate:\d+,format:flac(?:,size:([\d.]+)\s*Mb)?/i.exec(hrInfoText);
    const hrSizeMb = hrEntryMatch?.[1] != null ? Number(hrEntryMatch[1]) : NaN;
    const hrZeroSize = Number.isFinite(hrSizeMb) && hrSizeMb <= 0;
    const hasHirFlac = !hrZeroSize && (/\bHIRFLAC\b/i.test(formats) || Boolean(hrEntryMatch));
    const hrKbps =
      hasHirFlac && Number.isFinite(hrSizeMb) && hrSizeMb > 0 && duration > 0
        ? estimateKbps(hrSizeMb * 1024 * 1024, duration)
        : 0;

    const hiresRank = hasHirFlac ? 2 : ffKbps >= KUWO_FF_HIRES_KBPS ? 1 : 0;
    const kbps = hasHirFlac ? hrKbps || Math.max(ffKbps, 3000) : ffKbps;

    out.push({
      id: encodeId({ s: "kw", i: rawId, ...(duration ? { d: duration } : {}) }),
      title,
      artist: artist || "Kuwo",
      album,
      ...(artworkURL ? { artworkURL } : {}),
      ...(duration ? { duration } : {}),
      format: "flac",
      audioQuality: hiresRank > 0 ? "HI_RES_LOSSLESS" : "LOSSLESS",
      _source: "kw",
      _tier: 2,
      _kbps: kbps,
      _cdKbps: ffKbps,
      _hiresRank: hiresRank,
    });
  }
  return out;
}

function buildKwMirrors(id, { preferFastCd = false, hasFallback = false, ctx = null, env = null } = {}) {
  const encId = encodeURIComponent(id);
  const buildKwDoc = (href, rawBr) => ({
    url: href,
    br: parseBitrateKbps(rawBr) || 950,
    _losslessCandidate: true,
  });
  const jsonKuwoMirror = (name, baseUrl, timeoutMs) => ({
    name,
    timeoutMs,
    run: async (timeout, signal) => {
      const url = `${baseUrl}?id=${encId}&level=lossless&type=json`;
      const res = await fetchJsonWithStatus(url, timeout, { "user-agent": BROWSER_UA }, { signal });
      const payload = res.data?.data || res.data;
      const href = res.ok ? normalizeAudioHref(payload?.url) : "";
      const fmt = String(payload?.format || "").trim().toLowerCase();
      if (isCleanUnencryptedAudio(payload, href) && !isExplicitLossyUrl(href) && !HQ_LOSSY_FORMAT_RE.test(fmt)) {
        return { doc: buildKwDoc(href, payload?.br), status: res.status, ms: res.ms };
      }
      return { doc: null, ms: res.ms, ...classifyJsonMirrorFailure(res) };
    },
  });

  const makeLxKuwoMirror = (name, base, { flacOnly = false, pinned = false, timeoutMs } = {}) => ({
    name,
    ...(pinned ? { pinned: true } : {}),
    timeoutMs: timeoutMs || (preferFastCd ? (hasFallback ? 2400 : 3200) : hasFallback ? 2600 : 3600),
    run: async (timeout, signal) => {
      const t0 = Date.now();
      const requestedQuality = preferFastCd || flacOnly ? "flac" : "hires";

      const tryQuality = async (quality, budgetMs) => {
        const url = `${base}/?source=kw&songmid=${encId}&quality=${quality}`;
        const res = await fetchJsonWithStatus(
          url,
          Math.min(budgetMs, 2200),
          { "user-agent": LX_MUSIC_UA },
          { signal },
        );
        if (res.ok && res.data?.code === 200) {
          const href = normalizeAudioHref(res.data?.url);
          const fmt = String(res.data?.format || "").trim().toLowerCase();
          if (isCleanUnencryptedAudio(res.data, href) && !isExplicitLossyUrl(href) && !HQ_LOSSY_FORMAT_RE.test(fmt)) {
            if (/\/kwplay\.php(?:\?|$)/i.test(href)) {
              const unwrapRem = timeout - (Date.now() - t0);
              if (unwrapRem < 250) {
                return { doc: null, status: 0, ms: Date.now() - t0, aborted: Boolean(signal?.aborted) };
              }
              consumeSubrequest(ctx);
              const unwrapped = await resolveRedirectMirror(href, base, {
                timeoutMs: unwrapRem,
                headers: { "user-agent": LX_MUSIC_UA },
                signal,
                maxHops: 2,
              });
              return redirectMirrorOutcome(unwrapped, (uHref) => buildKwDoc(uHref, res.data?.br), {
                data: res.data,
                requireNonLossy: true,
                elapsedMs: Date.now() - t0,
              });
            }
            return { doc: buildKwDoc(href, res.data?.br), status: res.status, ms: Date.now() - t0 };
          }
        }
        return { doc: null, ms: Date.now() - t0, ...classifyJsonMirrorFailure(res) };
      };

      const first = await tryQuality(requestedQuality, timeout);
      if (first.doc) return first;
      // On non-HIRFLAC Kuwo tracks with Atmos (ZPGA501), kxwa quality=hires returns encrypted mflac; fall back to quality=flac.
      if (requestedQuality === "hires" && first.catalogMiss && !signal?.aborted) {
        const rem = timeout - (Date.now() - t0);
        if (rem >= 350) {
          consumeSubrequest(ctx);
          const second = await tryQuality("flac", rem);
          if (second.doc) return second;
          if (!second.aborted && !second.endpointBroken && second.status === 0) {
            return { ...first, ms: Date.now() - t0 };
          }
          return second;
        }
      }
      return first;
    },
  });

  return [
    makeLxKuwoMirror("kxwa", getNeteaseKxwaBase(env), {
      pinned: !preferFastCd && !isMirrorCoolingDown("kw", "kxwa"),
    }),
    jsonKuwoMirror("haitangw", getKuwoHaitangwBase(env), hasFallback ? 2400 : 3400),
    // Cloudflare-fronted Xinghai backup (quality=flac only; hires returns 525/timeout).
    makeLxKuwoMirror("zddyr", getKuwoZddyrBase(env), {
      flacOnly: true,
      timeoutMs: hasFallback ? 2400 : 3400,
    }),
    jsonKuwoMirror("haitangw-cc", getKuwoHaitangwCcBase(env), hasFallback ? 2400 : 3400),
    jsonKuwoMirror("nxinxz", getKuwoNxinxzBase(env), hasFallback ? 2400 : 3600),
  ];
}

async function resolveKuwo(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, excludeMirrors = null, signal = null, ctx = null, env = null } = {},
) {
  const totalBudgetMs = prewarm ? 3200 : hasFallback ? 4200 : 6200;
  const mirrors = buildKwMirrors(id, { preferFastCd, hasFallback, ctx, env });
  return runMirrorPool("kw", mirrors, {
    totalBudgetMs,
    // In Hi-Res mode, give kxwa (only HIRFLAC 24/96 mirror) headroom before hedging lossless-only haitangw.
    hedgeDelayMs: preferFastCd ? MIRROR_HEDGE_DELAY_MS : 1800,
    maxMirrors: prewarm ? 2 : 0,
    allowLastResort: !prewarm,
    excludeMirrors,
    parentSignal: signal,
    ctx,
  });
}

export function probeKwMirrors(id, ctx, env = null) {
  if (!id) return Promise.resolve();
  return probeMirrorPool("kw", buildKwMirrors(id, { preferFastCd: true, hasFallback: true, ctx, env }), {
    timeoutMs: 2000,
    ctx,
  });
}

export function getKwDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("kw", id, ctx, resolveKuwo, opts);
}
