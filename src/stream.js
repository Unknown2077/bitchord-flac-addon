import {
  HIRES_KBPS_THRESHOLD,
  MAX_EMBEDDED_FALLBACKS,
  MIN_HQ_LOSSY_KBPS,
  MIN_LOSSLESS_FLAC_KBPS,
  MIRROR_CATALOG,
  STREAM_SOURCE_HEDGE_DELAY_MS,
  STREAM_TOTAL_BUDGET_MS,
  emptyResponse,
  logEvent,
  raceWithTimeout,
  remainingSubrequests,
} from "./config.js";
import { setCachedDirectDoc } from "./cache.js";
import {
  buildProbedFlacResult,
  evictDirectDocCache,
  isProbedDurationMismatch,
  probeDirectTrack,
  streamResponse,
} from "./media.js";
import { isCircuitOpen } from "./metrics.js";
import { getKgDoc } from "./sources/kugou.js";
import { getKwDoc } from "./sources/kuwo.js";
import { getGdDoc } from "./sources/netease.js";
import {
  decodeId,
  getKugouBackupBase,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  isValidSourceRef,
  parseQualityMode,
} from "./utils.js";

export async function resolveSingleStream(
  parsed,
  {
    preferFastCd,
    strictOnly,
    hasFallback,
    expectedDuration = 0,
    ignoreCircuit = false,
    signal = null,
    ctx,
    env,
    edgeCacheEnabled = true,
  },
) {
  if (signal?.aborted || !isValidSourceRef(parsed)) return null;
  const src = parsed.s;
  if (!ignoreCircuit && isCircuitOpen(src)) return null;
  const checkDur = parsed.d || expectedDuration || 0;

  const fetchDoc = (extra = {}) => {
    const opts = { preferFastCd, hasFallback, edgeCacheEnabled, env, signal, ...extra };
    if (src === "gd") return getGdDoc(parsed.i, ctx, opts);
    if (src === "kw") return getKwDoc(parsed.i, ctx, opts);
    return getKgDoc(parsed.i, ctx, opts);
  };

  const evaluateDoc = async (doc, probeTimeoutMs) => {
    if (!doc?.url || !isSafeUpstreamUrl(doc.url)) {
      return { result: null, retryableBadProbe: false, probeStatus: "no_url" };
    }
    if (src === "gd") {
      const br = Number(doc.br) || 0;
      const isFlacUrl = /\.flac(\?|$)/i.test(doc.url);
      const looksFlac = isFlacUrl || (!isExplicitLossyUrl(doc.url) && br >= MIN_LOSSLESS_FLAC_KBPS);
      if (!looksFlac) {
        if (!strictOnly && br >= MIN_HQ_LOSSY_KBPS) {
          let lowerPath = doc.url.toLowerCase();
          try {
            lowerPath = new URL(doc.url).pathname.toLowerCase();
          } catch {}
          const isAac = /\.(m4a|aac)$/.test(lowerPath);
          const isOpus = /\.(ogg|opus)$/.test(lowerPath);
          return {
            result: {
              rank: 4,
              source: src,
              mirror: doc._mirror || "",
              probeStatus: "hq_lossy",
              response: streamResponse(doc.url, {
                codec: isAac ? "aac" : isOpus ? "opus" : "mp3",
                container: isAac ? "mp4" : isOpus ? "ogg" : "mp3",
                mimeType: isAac ? "audio/mp4" : isOpus ? "audio/ogg" : "audio/mpeg",
                bitrate: br,
                isLossless: false,
              }),
            },
            retryableBadProbe: false,
            probeStatus: "hq_lossy",
          };
        }
        return { result: null, retryableBadProbe: false, probeStatus: "lossy_url" };
      }
    }

    const probed = await probeDirectTrack(src, parsed.i, doc.url, {
      preferFastCd,
      timeoutMs: probeTimeoutMs,
      ctx,
      edgeCacheEnabled,
      signal,
    });
    if (signal?.aborted || probed?.status === "aborted") {
      return { result: null, retryableBadProbe: false, probeStatus: "aborted" };
    }
    const durMismatch = probed?.status === "ok" && isProbedDurationMismatch(checkDur, probed.info);
    if (durMismatch) {
      evictDirectDocCache(src, parsed.i, preferFastCd, edgeCacheEnabled, ctx);
    }
    const isFlacUrl = /\.flac(\?|$)/i.test(doc.url);
    const br = Number(doc.br) || 0;
    const built = buildProbedFlacResult(probed, doc.url, {
      checkDur,
      strictOnly,
      fallbackBitrate: br,
      allowUnverifiedFlac: isFlacUrl,
      unverifiedHiRes: src === "gd" && br >= HIRES_KBPS_THRESHOLD,
    });
    if (built) {
      return {
        result: { ...built, source: src, mirror: doc._mirror || "", probeStatus: probed?.status || "unknown" },
        retryableBadProbe: false,
        probeStatus: probed?.status || "unknown",
      };
    }
    const retryableBadProbe =
      durMismatch ||
      probed?.status === "not_found" ||
      probed?.status === "lossy" ||
      probed?.status === "mp4_lossy" ||
      probed?.status === "hq_lossy";
    return {
      result: null,
      retryableBadProbe,
      probeStatus: durMismatch ? "duration_mismatch" : probed?.status || "error",
    };
  };

  const probeTimeoutMs = src === "gd" ? (hasFallback ? 2000 : 2800) : hasFallback ? 2200 : 3200;
  const doc = await fetchDoc();
  if (signal?.aborted) return null;
  const first = await evaluateDoc(doc, probeTimeoutMs);
  if (first.result || signal?.aborted) return first.result;

  // Recover from expired cached CDN URLs (refresh same mirror) or fresh 30s VIP preview / disguised MP3 (exclude mirror).
  const mirrorCount = (MIRROR_CATALOG[src]?.length || 0) + (src === "kg" && getKugouBackupBase(env) ? 1 : 0);
  const expiredCachedUrl = first.probeStatus === "not_found" && doc?._fromCache === true;
  const canRetryMirror =
    first.retryableBadProbe &&
    remainingSubrequests(ctx) >= 3 &&
    (expiredCachedUrl || (Boolean(doc?._mirror) && mirrorCount > 1));
  if (canRetryMirror) {
    const retryOpts = expiredCachedUrl
      ? { bypassCache: true }
      : { excludeMirrors: [doc._mirror], bypassCache: true };
    const retryDoc = await fetchDoc(retryOpts);
    if (!signal?.aborted && retryDoc?.url && retryDoc.url !== doc.url) {
      const second = await evaluateDoc(retryDoc, Math.min(probeTimeoutMs, 2200));
      if (second.result) {
        setCachedDirectDoc(src, parsed.i, retryDoc, ctx, { preferFastCd, edgeCacheEnabled });
        return second.result;
      }
    }
  }
  return null;
}

function trackBackground(ctx, promise) {
  const settled = promise.catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(settled);
  }
}

export async function handleStream(url, id, env, ctx, edgeCacheEnabled) {
  const startedAt = Date.now();
  const { preferFastCd, strictOnly } = parseQualityMode(
    url.searchParams.get("quality"),
    url.searchParams.get("tier"),
  );

  const parsed = decodeId(id);
  if (!isValidSourceRef(parsed)) return emptyResponse(404);

  const validFallbacks = Array.isArray(parsed.fb)
    ? parsed.fb.filter(isValidSourceRef).slice(0, MAX_EMBEDDED_FALLBACKS)
    : [];
  const primaryExpectedDur = parsed.d || 0;
  const chain = [parsed, ...validFallbacks];

  const activeChain = [];
  const circuitSkipped = [];
  for (const ref of chain) {
    if (isCircuitOpen(ref.s)) circuitSkipped.push(ref);
    else activeChain.push(ref);
  }

  const streamDeadline = Date.now() + STREAM_TOTAL_BUDGET_MS;
  const rawHedge = env?.STREAM_HEDGE_DELAY_MS;
  const parsedHedge = rawHedge != null && String(rawHedge).trim() !== "" ? Number(rawHedge) : NaN;
  const hedgeDelayMs = Number.isFinite(parsedHedge) ? Math.max(0, parsedHedge) : STREAM_SOURCE_HEDGE_DELAY_MS;
  let best = null;
  let startIdx = 0;

  const logAndReturn = (candidate, extra = {}) => {
    logEvent(env, {
      event: "stream",
      status: 200,
      source: candidate.source || parsed.s,
      mirror: candidate.mirror || null,
      rank: candidate.rank,
      probe: candidate.probeStatus || "ok",
      subrequests: ctx?.subrequests?.used ?? 0,
      ms: Date.now() - startedAt,
      ...extra,
    });
    return candidate.response;
  };

  // Hedged cross-source failover: if source #0 stalls past hedgeDelayMs, launch source #1 in parallel and abort loser on win.
  if (activeChain.length >= 2 && hedgeDelayMs > 0) {
    const ref0 = activeChain[0];
    const ref1 = activeChain[1];
    const ctrl0 = new AbortController();
    const p0 = resolveSingleStream(ref0, {
      preferFastCd,
      strictOnly,
      hasFallback: true,
      expectedDuration: ref0.d || primaryExpectedDur,
      signal: ctrl0.signal,
      ctx,
      env,
      edgeCacheEnabled,
    });
    const HEDGE_TICK = Symbol("stream_hedge");
    const early0 = await raceWithTimeout(p0, hedgeDelayMs, HEDGE_TICK);
    if (early0 !== HEDGE_TICK) {
      if (early0?.rank === 1) return logAndReturn(early0, { chainIdx: 0 });
      if (early0) best = early0;
      startIdx = 1;
    } else if (remainingSubrequests(ctx) >= 6 && streamDeadline - Date.now() >= 1200) {
      const ctrl1 = new AbortController();
      const p1 = resolveSingleStream(ref1, {
        preferFastCd,
        strictOnly,
        hasFallback: activeChain.length > 2,
        expectedDuration: ref1.d || primaryExpectedDur,
        signal: ctrl1.signal,
        ctx,
        env,
        edgeCacheEnabled,
      });
      startIdx = 2;
      const tagged0 = p0.then((res) => ({ idx: 0, res }));
      const tagged1 = p1.then((res) => ({ idx: 1, res }));
      const firstDone = await Promise.race([tagged0, tagged1]);
      // In Hi-Res mode, don't let a fast 16-bit fallback (#1) abort an in-flight primary (#0) that may return 24-bit.
      const backup16VsPrimaryHiRes =
        firstDone.idx === 1 && firstDone.res?.rank === 1 && !preferFastCd && !firstDone.res.isHiRes;
      if (firstDone.res?.rank === 1 && !backup16VsPrimaryHiRes) {
        const loserCtrl = firstDone.idx === 0 ? ctrl1 : ctrl0;
        try {
          loserCtrl.abort();
        } catch {
          // ignore
        }
        trackBackground(ctx, firstDone.idx === 0 ? p1 : p0);
        return logAndReturn(firstDone.res, { chainIdx: firstDone.idx, hedged: true });
      }
      if (firstDone.res && (!best || firstDone.res.rank < best.rank)) best = firstDone.res;

      const rawSecondRem = Math.max(0, streamDeadline - Date.now() - 800);
      const secondRem = backup16VsPrimaryHiRes ? Math.min(rawSecondRem, 2500) : rawSecondRem;
      const SECOND_TIMEOUT = Symbol("second_stream_timeout");
      const secondP = firstDone.idx === 0 ? tagged1 : tagged0;
      const secondCtrl = firstDone.idx === 0 ? ctrl1 : ctrl0;
      const secondDone =
        secondRem >= 200 ? await raceWithTimeout(secondP, secondRem, SECOND_TIMEOUT) : SECOND_TIMEOUT;
      if (secondDone === SECOND_TIMEOUT) {
        try {
          secondCtrl.abort();
        } catch {
          // ignore
        }
        trackBackground(ctx, secondP);
      } else if (secondDone.res) {
        if (secondDone.res.rank === 1 && (!backup16VsPrimaryHiRes || secondDone.res.isHiRes)) {
          return logAndReturn(secondDone.res, { chainIdx: secondDone.idx, hedged: true });
        }
        if (!best || secondDone.res.rank < best.rank) best = secondDone.res;
      }
      if (best?.rank === 1) {
        return logAndReturn(best, { chainIdx: firstDone.idx, hedged: true });
      }
    } else {
      const res0 = await p0;
      if (res0?.rank === 1) return logAndReturn(res0, { chainIdx: 0 });
      if (res0) best = res0;
      startIdx = 1;
    }
  }

  for (let i = startIdx; i < activeChain.length; i += 1) {
    if (i > 0 && streamDeadline - Date.now() < 800) break;
    const ref = activeChain[i];
    const candidate = await resolveSingleStream(ref, {
      preferFastCd,
      strictOnly,
      hasFallback: i < activeChain.length - 1,
      expectedDuration: ref.d || primaryExpectedDur,
      ctx,
      env,
      edgeCacheEnabled,
    });
    if (!candidate) continue;
    if (candidate.rank === 1) return logAndReturn(candidate, { chainIdx: i });
    if (!best || candidate.rank < best.rank) best = candidate;
  }

  if (!best && circuitSkipped.length > 0) {
    const uniqueSkipped = [];
    const seenBypassSrc = new Set();
    for (const ref of circuitSkipped) {
      if (seenBypassSrc.has(ref.s)) continue;
      seenBypassSrc.add(ref.s);
      uniqueSkipped.push(ref);
      if (uniqueSkipped.length >= 2) break;
    }
    for (let idx = 0; idx < uniqueSkipped.length; idx += 1) {
      if (streamDeadline - Date.now() < 800) break;
      const ref = uniqueSkipped[idx];
      const candidate = await resolveSingleStream(ref, {
        preferFastCd,
        strictOnly,
        hasFallback: idx < uniqueSkipped.length - 1,
        expectedDuration: ref.d || primaryExpectedDur,
        ignoreCircuit: true,
        ctx,
        env,
        edgeCacheEnabled,
      });
      if (!candidate) continue;
      if (candidate.rank === 1) return logAndReturn(candidate, { circuitBypass: true });
      if (!best || candidate.rank < best.rank) best = candidate;
    }
  }

  if (best) return logAndReturn(best);
  logEvent(env, {
    event: "stream",
    status: 404,
    source: parsed.s,
    mirror: null,
    rank: 0,
    probe: "miss",
    subrequests: ctx?.subrequests?.used ?? 0,
    ms: Date.now() - startedAt,
  });
  return emptyResponse(404);
}
