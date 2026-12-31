import {
  AUDIO_VIVID_PATH_RE,
  DEFAULT_GD_BASE,
  GD_HEADERS,
  LX_MUSIC_UA,
  MIN_LOSSLESS_FLAC_KBPS,
  NETEASE_HEADERS,
  NETEASE_SQ_HIRES_KBPS,
  TTL_GD_URL_MS,
  consumeSubrequest,
} from "../config.js";
import { cached, deleteEdgeCache, deleteL1, getCachedDirectDoc, putEdgeCache, setL1 } from "../cache.js";
import { isCircuitOpen, isMirrorCoolingDown, recordMirrorResult, recordSourceLatency } from "../metrics.js";
import {
  classifyJsonMirrorFailure,
  fetchJsonWithStatus,
  isRetryableUpstreamStatus,
  postJsonWithStatus,
  probeMirrorPool,
  redirectMirrorOutcome,
  resolveRedirectMirror,
  runMirrorPool,
} from "../net.js";
import {
  durationSeconds,
  encodeId,
  getGdBase,
  getNeteaseBileizhenBase,
  getNeteaseJfjtBase,
  getNeteaseKxwaBase,
  getNeteaseQijieyaBase,
  getNeteaseSearchUrl,
  getNeteaseZddyrBase,
  isCleanUnencryptedAudio,
  isExplicitLossyUrl,
  isLosslessAudioUrl,
  normalizeAudioHref,
  parseBitrateKbps,
} from "../utils.js";

export async function searchGdNetease(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q) return [];
  if (!ignoreCircuit && isCircuitOpen("gd")) return [];

  const neUrl = `${getNeteaseSearchUrl(env)}?s=${encodeURIComponent(q)}&type=1&limit=10`;
  consumeSubrequest(ctx);
  const neRes = await fetchJsonWithStatus(neUrl, 2200, NETEASE_HEADERS);
  const neSongs = neRes.ok ? neRes.data?.result?.songs : null;
  if (neRes.ok && neRes.data?.code === 200 && Number(neRes.data?.result?.songCount) === 0) {
    recordSourceLatency("gd", neRes.ms, true, neRes.status, ctx, "search");
    return [];
  }
  if (Array.isArray(neSongs) && neSongs.length > 0) {
    recordSourceLatency("gd", neRes.ms, true, neRes.status, ctx, "search");
    const out = [];
    for (const song of neSongs) {
      if (!song?.id || !song.name) continue;
      const artist = Array.isArray(song.ar)
        ? song.ar.map((a) => a?.name).filter(Boolean).join(", ")
        : "NetEase";
      const duration = durationSeconds(song.dt, { isMs: true });
      const rawArt = typeof song.al?.picUrl === "string" ? song.al.picUrl.trim() : "";
      const artworkURL = rawArt ? rawArt.replace(/^http:\/\//i, "https://") : undefined;
      const hrBr = parseBitrateKbps(song.hr?.br);
      const hrSr = Number(song.hr?.sr) || 0;
      const sqBr = parseBitrateKbps(song.sq?.br);
      const cdKbps = sqBr > 0 ? sqBr : 1000;
      const priv = song.privilege;
      const privLevel = typeof priv?.maxBrLevel === "string" ? priv.maxBrLevel.trim().toLowerCase() : "";
      const privBlocksLossless =
        (privLevel && (privLevel === "none" || privLevel === "standard" || privLevel === "higher" || privLevel === "exhigh")) ||
        (Number(priv?.maxbr) > 0 && Number(priv.maxbr) < 999000);
      const privBlocksHr = privBlocksLossless || privLevel === "lossless";
      let hiresRank = 0;
      let kbps = cdKbps;
      if (!privBlocksHr && song.hr && song.hr.size !== 0 && (hrBr > 0 || hrSr >= 48000)) {
        hiresRank = hrSr >= 88200 || hrBr >= 2400 ? 2 : 1;
        kbps = hrBr > 0 ? hrBr : hiresRank === 2 ? 3000 : 1800;
      } else if (!privBlocksLossless && sqBr >= NETEASE_SQ_HIRES_KBPS) {
        hiresRank = 1;
        kbps = sqBr;
      }
      out.push({
        id: encodeId({ s: "gd", i: String(song.id), ...(duration ? { d: duration } : {}) }),
        title: String(song.name).trim(),
        artist: artist || "NetEase",
        album: String(song.al?.name || ""),
        ...(artworkURL ? { artworkURL } : {}),
        ...(duration ? { duration } : {}),
        format: "flac",
        audioQuality: hiresRank > 0 ? "HI_RES_LOSSLESS" : "LOSSLESS",
        _source: "gd",
        _tier: 2,
        _kbps: kbps,
        _cdKbps: cdKbps,
        _hiresRank: hiresRank,
      });
    }
    if (out.length > 0) return out;
  }

  const url = `${getGdBase(env)}?types=search&source=netease&name=${encodeURIComponent(q)}&count=10&pages=1`;
  consumeSubrequest(ctx);
  let res = await fetchJsonWithStatus(url, 2200, GD_HEADERS);
  if (!res.ok && isRetryableUpstreamStatus(res.status)) {
    await new Promise((r) => setTimeout(r, 250));
    consumeSubrequest(ctx);
    res = await fetchJsonWithStatus(url, 2200, GD_HEADERS);
  }
  recordSourceLatency("gd", res.ms, res.ok && Array.isArray(res.data), res.status, ctx, "search");
  if (!res.ok || !Array.isArray(res.data)) return [];

  const out = [];
  for (const item of res.data) {
    const rawId = item?.url_id ?? item?.id;
    if (!rawId || !item.name) continue;
    const artist = Array.isArray(item.artist)
      ? item.artist.join(", ")
      : String(item.artist || "NetEase");
    out.push({
      id: encodeId({ s: "gd", i: String(rawId) }),
      title: String(item.name).trim(),
      artist,
      album: String(item.album || ""),
      format: "flac",
      audioQuality: "LOSSLESS",
      _source: "gd",
      _tier: 2,
      _kbps: 1000,
    });
  }
  return out;
}

function buildGdMirrors(id, { preferFastCd = false, hasFallback = false, ctx = null, env = null } = {}) {
  const encId = encodeURIComponent(id);
  const fallbackBr = preferFastCd ? 950 : 1800;
  const hasCustomGdBase = getGdBase(env) !== DEFAULT_GD_BASE;
  const buildDoc = (href, rawBr = 0, extra = {}) => {
    const parsedBr = parseBitrateKbps(rawBr);
    const isFlac = isLosslessAudioUrl(href);
    const isLossy = isExplicitLossyUrl(href);
    const br = parsedBr > 0 ? parsedBr : isFlac ? fallbackBr : isLossy ? 320 : fallbackBr;
    return { ...extra, url: href, br, _losslessCandidate: isFlac || (!isLossy && br >= MIN_LOSSLESS_FLAC_KBPS) };
  };

  const makeLxNeteaseMirror = (name, base, { flacOnly = false, timeoutMs = 2100 } = {}) => ({
    name,
    timeoutMs,
    run: async (timeout, signal) => {
      const t0 = Date.now();
      const requestedQuality = preferFastCd || flacOnly ? "flac" : "hires";
      const url = `${base}/?source=wy&songmid=${encId}&quality=${requestedQuality}`;
      const res = await fetchJsonWithStatus(url, timeout, { "user-agent": LX_MUSIC_UA }, { signal });
      let firstLossy = null;
      if (res.ok && res.data?.code === 200) {
        const href = normalizeAudioHref(res.data?.url);
        if (isCleanUnencryptedAudio(res.data, href)) {
          const doc = buildDoc(href, res.data?.br);
          if (doc._losslessCandidate) {
            return { doc, status: res.status, ms: Date.now() - t0 };
          }
          firstLossy = doc;
        }
      }
      const fail = classifyJsonMirrorFailure(res);
      if (requestedQuality === "hires" && (firstLossy || fail.catalogMiss)) {
        const rem = timeout - (Date.now() - t0);
        if (rem >= 350) {
          const flacUrl = `${base}/?source=wy&songmid=${encId}&quality=flac`;
          consumeSubrequest(ctx);
          const resFlac = await fetchJsonWithStatus(flacUrl, rem, { "user-agent": LX_MUSIC_UA }, { signal });
          if (resFlac.ok && resFlac.data?.code === 200) {
            const href = normalizeAudioHref(resFlac.data?.url);
            if (isCleanUnencryptedAudio(resFlac.data, href)) {
              const flacDoc = buildDoc(href, resFlac.data?.br);
              if (flacDoc._losslessCandidate) {
                return { doc: flacDoc, status: resFlac.status, ms: Date.now() - t0 };
              }
              if (!firstLossy || (Number(flacDoc.br) || 0) > (Number(firstLossy.br) || 0)) {
                firstLossy = flacDoc;
              }
            }
          }
        }
      }
      if (firstLossy) {
        return { doc: firstLossy, status: res.status || 200, ms: Date.now() - t0 };
      }
      return { doc: null, ms: Date.now() - t0, ...fail };
    },
  });

  const mirrors = [
    makeLxNeteaseMirror("kxwa", getNeteaseKxwaBase(env), { timeoutMs: 2100 }),
    {
      name: "bileizhen",
      timeoutMs: 2100,
      run: async (timeout, signal) => {
        const base = getNeteaseBileizhenBase(env);
        const level = preferFastCd ? "lossless" : "hires";
        const out = await resolveRedirectMirror(`${base}?id=${encId}&level=${level}`, base, { timeoutMs: timeout, signal });
        return redirectMirrorOutcome(out, (href) => buildDoc(href, 0));
      },
    },
    {
      name: "gdstudio",
      pinned: hasCustomGdBase,
      timeoutMs: hasFallback ? 1800 : 2600,
      run: async (timeout, signal) => {
        const br = preferFastCd ? 740 : 999;
        const url = `${getGdBase(env)}?types=url&source=netease&id=${encId}&br=${br}`;
        const res = await fetchJsonWithStatus(url, timeout, GD_HEADERS, { signal });
        const href = res.ok ? normalizeAudioHref(res.data?.url) : "";
        if (isCleanUnencryptedAudio(res.data, href)) {
          return { doc: buildDoc(href, res.data?.br, res.data), status: res.status, ms: res.ms };
        }
        return { doc: null, ms: res.ms, ...classifyJsonMirrorFailure(res) };
      },
    },
    makeLxNeteaseMirror("zddyr", getNeteaseZddyrBase(env), { flacOnly: true, timeoutMs: 2200 }),
    {
      name: "jfjt",
      timeoutMs: 2300,
      run: async (timeout, signal) => {
        const base = getNeteaseJfjtBase(env);
        const level = preferFastCd ? "lossless" : "hires";
        const referer = `${new URL(base).origin}/`;
        const res = await postJsonWithStatus(
          base,
          { url: String(id), level, type: "json" },
          timeout,
          { referer },
          { signal },
        );
        const payload = res.data?.data || res.data;
        const href = res.ok ? normalizeAudioHref(payload?.url) : "";
        if (isCleanUnencryptedAudio(payload, href)) {
          return { doc: buildDoc(href, payload?.br), status: res.status, ms: res.ms };
        }
        return { doc: null, ms: res.ms, ...classifyJsonMirrorFailure(res) };
      },
    },
    {
      name: "qijieya",
      timeoutMs: 2400,
      run: async (timeout, signal) => {
        const base = getNeteaseQijieyaBase(env);
        const br = preferFastCd ? 999 : 2000;
        const out = await resolveRedirectMirror(`${base}/?server=netease&type=url&id=${encId}&br=${br}`, base, {
          timeoutMs: timeout,
          signal,
        });
        return redirectMirrorOutcome(out, (href) => buildDoc(href, 0));
      },
    },
  ];
  return mirrors;
}

async function resolveGdNetease(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, excludeMirrors = null, signal = null, ctx = null, env = null } = {},
) {
  const totalBudgetMs = prewarm ? 3000 : hasFallback ? 4800 : 8000;
  const mirrors = buildGdMirrors(id, { preferFastCd, hasFallback, ctx, env });
  return runMirrorPool("gd", mirrors, {
    totalBudgetMs,
    maxMirrors: prewarm ? 2 : 0,
    allowLastResort: !prewarm,
    excludeMirrors,
    parentSignal: signal,
    ctx,
  });
}

export function probeGdMirrors(id, ctx, env = null) {
  if (!id) return Promise.resolve();
  return probeMirrorPool("gd", buildGdMirrors(id, { preferFastCd: true, hasFallback: true, ctx, env }), {
    timeoutMs: 2000,
    ctx,
  });
}

export function getGdDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("gd", id, ctx, resolveGdNetease, opts);
}

function gdDolbyCacheKey(id) {
  return `dolby:gd:v1:${encodeURIComponent(id)}`;
}

export function evictGdDolbyCache(id, edgeCacheEnabled, ctx, { markMiss = false } = {}) {
  const key = gdDolbyCacheKey(id);
  if (markMiss) {
    const missVal = { miss: true };
    setL1(key, missVal, TTL_GD_URL_MS);
    if (edgeCacheEnabled) {
      putEdgeCache(key, { __v: missVal, __exp: Date.now() + TTL_GD_URL_MS }, TTL_GD_URL_MS, ctx);
    }
    return;
  }
  deleteL1(key);
  if (edgeCacheEnabled) deleteEdgeCache(key, ctx);
}

export function setCachedGdDolbyDoc(id, value, ctx, { edgeCacheEnabled = true } = {}) {
  if (!value?.url) return;
  const key = gdDolbyCacheKey(id);
  setL1(key, value, TTL_GD_URL_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(key, { __v: value, __exp: Date.now() + TTL_GD_URL_MS }, TTL_GD_URL_MS, ctx);
  }
}

export async function getGdDolbyDoc(
  id,
  ctx,
  { env = null, edgeCacheEnabled = true, bypassCache = false, signal = null } = {},
) {
  if (signal?.aborted || isCircuitOpen("gd") || isMirrorCoolingDown("gd", "bileizhen")) return null;
  const encId = encodeURIComponent(id);
  const fetchFresh = async () => {
    if (signal?.aborted) return null;
    const base = getNeteaseBileizhenBase(env);
    consumeSubrequest(ctx);
    const out = await resolveRedirectMirror(`${base}?id=${encId}&level=dolby`, base, {
      timeoutMs: 2000,
      signal,
    });
    if (out.aborted || signal?.aborted) return null;
    if (out.href) {
      // NetEase returns unplayable Audio Vivid (av3a) under /jd-audio-vivid/ when a track has no Dolby Atmos master.
      if (AUDIO_VIVID_PATH_RE.test(out.href)) {
        recordMirrorResult("gd", "bileizhen", out.ms, true, 200, { ctx });
        return { miss: true };
      }
      if (isCleanUnencryptedAudio(null, out.href) && !/\.(?:mp3|aac|ogg|opus|flac)(\?|$)/i.test(out.href)) {
        recordMirrorResult("gd", "bileizhen", out.ms, true, 200, { ctx });
        return { url: out.href, _mirror: "bileizhen" };
      }
      recordMirrorResult("gd", "bileizhen", out.ms, true, 200, { ctx });
      return { miss: true };
    }
    if (out.endpointBroken) {
      recordMirrorResult("gd", "bileizhen", out.ms, false, out.status, { endpointBroken: true, ctx });
      return null;
    }
    if (isRetryableUpstreamStatus(out.status)) {
      recordMirrorResult("gd", "bileizhen", out.ms, false, out.status, { ctx });
      return null;
    }
    if (out.catalogMiss) {
      recordMirrorResult("gd", "bileizhen", out.ms, true, out.status || 200, { ctx });
      return { miss: true };
    }
    recordMirrorResult("gd", "bileizhen", out.ms, false, out.status, { ctx });
    return null;
  };

  if (bypassCache) {
    const fresh = await fetchFresh();
    if (fresh?.miss) {
      evictGdDolbyCache(id, edgeCacheEnabled, ctx, { markMiss: true });
      return null;
    }
    return fresh?.url ? { ...fresh, _fromCache: false } : null;
  }

  let fromCache = true;
  const entry = await cached(
    gdDolbyCacheKey(id),
    TTL_GD_URL_MS,
    () => {
      fromCache = false;
      return fetchFresh();
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (v) => Boolean(v && (v.url || v.miss)),
    },
  );
  if (!entry || entry.miss || !entry.url) return null;
  return { ...entry, _fromCache: fromCache };
}
