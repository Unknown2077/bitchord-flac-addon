import {
  DOLBY_ATMOS_WAIT_CAP_MS,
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
  probeDolbyTrack,
  streamResponse,
} from "./media.js";
import { isCircuitOpen } from "./metrics.js";
import { getKgDoc } from "./sources/kugou.js";
import { getKwDoc } from "./sources/kuwo.js";
import { evictGdDolbyCache, getGdDoc, getGdDolbyDoc, setCachedGdDolbyDoc } from "./sources/netease.js";
import {
  decodeId,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  isValidSourceRef,
  parseAtmosMode,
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

  const singleStart = Date.now();
  const probeTimeoutMs = src === "gd" ? (hasFallback ? 2000 : 2800) : hasFallback ? 2200 : 3200;
  const doc = await fetchDoc();
  if (signal?.aborted) return null;
  const first = await evaluateDoc(doc, probeTimeoutMs);
  const unverifiedProbeFallback = Boolean(first.result && first.result.rank === 3);
  if ((first.result && !unverifiedProbeFallback) || signal?.aborted) return first.result;

  if (unverifiedProbeFallback && hasFallback && Date.now() - singleStart >= 2400) {
    return first.result;
  }

  // Recover from expired cached CDN URLs (refresh same mirror), unverified probe timeouts (try alternate mirror),
  // or fresh 30s VIP preview / disguised MP3 (exclude mirror).
  const mirrorCount = MIRROR_CATALOG[src]?.length || 0;
  const expiredCachedUrl = first.probeStatus === "not_found" && doc?._fromCache === true;
  const canRetryMirror =
    (first.retryableBadProbe || unverifiedProbeFallback) &&
    remainingSubrequests(ctx) >= 3 &&
    (expiredCachedUrl || (Boolean(doc?._mirror) && mirrorCount > 1));
  if (canRetryMirror) {
    const retryOpts = expiredCachedUrl
      ? { bypassCache: true }
      : { excludeMirrors: [doc._mirror], bypassCache: true };
    const retryDoc = await fetchDoc(retryOpts);
    if (!signal?.aborted && retryDoc?.url && retryDoc.url !== doc.url) {
      const retryProbeCap = unverifiedProbeFallback ? 1500 : 2200;
      const second = await evaluateDoc(retryDoc, Math.min(probeTimeoutMs, retryProbeCap));
      if (second.result && (!first.result || second.result.rank < first.result.rank)) {
        setCachedDirectDoc(src, parsed.i, retryDoc, ctx, { preferFastCd, edgeCacheEnabled });
        return second.result;
      }
    }
  }
  return first.result || null;
}

function trackBackground(ctx, promise) {
  const settled = promise.catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(settled);
  }
}

function makeLinkedController(parentSignal = null) {
  const ctrl = new AbortController();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  return ctrl;
}

async function resolveGdDolbyStream(
  ref,
  { expectedDuration = 0, signal = null, ctx, env, edgeCacheEnabled = true },
) {
  if (signal?.aborted || !isValidSourceRef(ref) || ref.s !== "gd") return null;
  const checkDur = ref.d || expectedDuration || 0;

  const evaluateAtmos = async (doc) => {
    if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return { result: null, retryExpired: false };
    const probed = await probeDolbyTrack(ref.i, doc.url, {
      timeoutMs: 2000,
      durationSec: checkDur,
      ctx,
      edgeCacheEnabled,
      signal,
    });
    if (signal?.aborted || probed?.status === "aborted") return { result: null, retryExpired: false };
    if (probed?.status === "ok" && probed.info?.codec === "eac3-joc") {
      if (isProbedDurationMismatch(checkDur, probed.info)) {
        evictGdDolbyCache(ref.i, edgeCacheEnabled, ctx, { markMiss: true });
        return { result: null, retryExpired: false };
      }
      return {
        result: {
          rank: 0,
          isHiRes: false,
          isAtmos: true,
          source: "gd",
          mirror: doc._mirror || "bileizhen",
          probeStatus: "ok",
          response: streamResponse(doc.url, probed.info),
        },
        retryExpired: false,
      };
    }
    if (probed?.status === "not_found") {
      evictGdDolbyCache(ref.i, edgeCacheEnabled, ctx);
      return { result: null, retryExpired: Boolean(doc._fromCache) };
    }
    if (probed?.status === "mp4_lossy" || probed?.status === "lossy") {
      evictGdDolbyCache(ref.i, edgeCacheEnabled, ctx, { markMiss: true });
    }
    return { result: null, retryExpired: false };
  };

  const doc = await getGdDolbyDoc(ref.i, ctx, { env, edgeCacheEnabled, signal });
  if (!doc || signal?.aborted) return null;
  const first = await evaluateAtmos(doc);
  if (first.result || signal?.aborted) return first.result;
  if (first.retryExpired && remainingSubrequests(ctx) >= 3) {
    const freshDoc = await getGdDolbyDoc(ref.i, ctx, { env, edgeCacheEnabled, bypassCache: true, signal });
    if (freshDoc?.url && freshDoc.url !== doc.url && !signal?.aborted) {
      const second = await evaluateAtmos(freshDoc);
      if (second.result) {
        setCachedGdDolbyDoc(ref.i, { url: freshDoc.url, _mirror: freshDoc._mirror || "bileizhen" }, ctx, {
          edgeCacheEnabled,
        });
      }
      return second.result;
    }
  }
  return null;
}

export async function handleStream(url, id, env, ctx, edgeCacheEnabled) {
  const startedAt = Date.now();
  const { preferFastCd, strictOnly } = parseQualityMode(
    url.searchParams.get("quality"),
    url.searchParams.get("tier"),
  );
  const wantAtmos = !strictOnly && parseAtmosMode(url.searchParams.get("atmos"));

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

  const resolveStereoChain = async (parentSignal = null) => {
    let best = null;
    let startIdx = 0;

    // Hedged cross-source failover: if source #0 stalls past hedgeDelayMs, launch source #1 in parallel and abort loser on win.
    if (activeChain.length >= 2 && hedgeDelayMs > 0 && !parentSignal?.aborted) {
      const ref0 = activeChain[0];
      const ref1 = activeChain[1];
      const ctrl0 = makeLinkedController(parentSignal);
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
      if (parentSignal?.aborted) {
        try {
          ctrl0.abort();
        } catch {
          // ignore
        }
        trackBackground(ctx, p0);
        return null;
      }
      if (early0 !== HEDGE_TICK) {
        if (early0?.rank === 1) return { candidate: early0, extra: { chainIdx: 0 } };
        if (early0) best = early0;
        startIdx = 1;
      } else if (remainingSubrequests(ctx) >= 10 && streamDeadline - Date.now() >= 1200) {
        const ctrl1 = makeLinkedController(parentSignal);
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
        if (parentSignal?.aborted) {
          try {
            ctrl0.abort();
            ctrl1.abort();
          } catch {
            // ignore
          }
          trackBackground(ctx, p0);
          trackBackground(ctx, p1);
          return null;
        }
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
          return { candidate: firstDone.res, extra: { chainIdx: firstDone.idx, hedged: true } };
        }
        if (firstDone.res && (!best || firstDone.res.rank < best.rank)) best = firstDone.res;

        const rawSecondRem = Math.max(0, streamDeadline - Date.now() - 800);
        const secondRem = backup16VsPrimaryHiRes ? Math.min(rawSecondRem, 2500) : rawSecondRem;
        const SECOND_TIMEOUT = Symbol("second_stream_timeout");
        const secondP = firstDone.idx === 0 ? tagged1 : tagged0;
        const secondCtrl = firstDone.idx === 0 ? ctrl1 : ctrl0;
        const secondDone =
          secondRem >= 200 ? await raceWithTimeout(secondP, secondRem, SECOND_TIMEOUT) : SECOND_TIMEOUT;
        if (parentSignal?.aborted) {
          try {
            secondCtrl.abort();
          } catch {
            // ignore
          }
          trackBackground(ctx, secondP);
          return null;
        }
        if (secondDone === SECOND_TIMEOUT) {
          try {
            secondCtrl.abort();
          } catch {
            // ignore
          }
          trackBackground(ctx, secondP);
        } else if (secondDone.res) {
          if (secondDone.res.rank === 1 && (!backup16VsPrimaryHiRes || secondDone.res.isHiRes)) {
            return { candidate: secondDone.res, extra: { chainIdx: secondDone.idx, hedged: true } };
          }
          if (!best || secondDone.res.rank < best.rank) best = secondDone.res;
        }
        if (best?.rank === 1) {
          return { candidate: best, extra: { chainIdx: firstDone.idx, hedged: true } };
        }
      } else {
        const res0 = await p0;
        if (parentSignal?.aborted) return null;
        if (res0?.rank === 1) return { candidate: res0, extra: { chainIdx: 0 } };
        if (res0) best = res0;
        startIdx = 1;
      }
    }

    for (let i = startIdx; i < activeChain.length; i += 1) {
      if (parentSignal?.aborted) return null;
      if (i > 0 && streamDeadline - Date.now() < 800) break;
      const ref = activeChain[i];
      const candidate = await resolveSingleStream(ref, {
        preferFastCd,
        strictOnly,
        hasFallback: i < activeChain.length - 1,
        expectedDuration: ref.d || primaryExpectedDur,
        signal: parentSignal,
        ctx,
        env,
        edgeCacheEnabled,
      });
      if (!candidate) continue;
      if (candidate.rank === 1) return { candidate, extra: { chainIdx: i } };
      if (!best || candidate.rank < best.rank) best = candidate;
    }

    if (!best && circuitSkipped.length > 0 && !parentSignal?.aborted) {
      const uniqueSkipped = [];
      const seenBypassSrc = new Set();
      for (const ref of circuitSkipped) {
        if (seenBypassSrc.has(ref.s)) continue;
        seenBypassSrc.add(ref.s);
        uniqueSkipped.push(ref);
        if (uniqueSkipped.length >= 2) break;
      }
      for (let idx = 0; idx < uniqueSkipped.length; idx += 1) {
        if (parentSignal?.aborted || streamDeadline - Date.now() < 800) break;
        const ref = uniqueSkipped[idx];
        const candidate = await resolveSingleStream(ref, {
          preferFastCd,
          strictOnly,
          hasFallback: idx < uniqueSkipped.length - 1,
          expectedDuration: ref.d || primaryExpectedDur,
          ignoreCircuit: true,
          signal: parentSignal,
          ctx,
          env,
          edgeCacheEnabled,
        });
        if (!candidate) continue;
        if (candidate.rank === 1) return { candidate, extra: { circuitBypass: true } };
        if (!best || candidate.rank < best.rank) best = candidate;
      }
    }

    return best ? { candidate: best, extra: {} } : null;
  };

  const atmosRef = wantAtmos && remainingSubrequests(ctx) >= 6 ? activeChain.find((ref) => ref.s === "gd") : null;
  if (atmosRef) {
    const atmosCtrl = new AbortController();
    const stereoCtrl = new AbortController();
    const atmosPromise = resolveGdDolbyStream(atmosRef, {
      expectedDuration: atmosRef.d || primaryExpectedDur,
      signal: atmosCtrl.signal,
      ctx,
      env,
      edgeCacheEnabled,
    });
    const stereoPromise = resolveStereoChain(stereoCtrl.signal);
    const first = await Promise.race([
      atmosPromise.then((res) => ({ kind: "atmos", res })),
      stereoPromise.then((res) => ({ kind: "stereo", res })),
    ]);

    if (first.kind === "atmos") {
      if (first.res) {
        try {
          stereoCtrl.abort();
        } catch {
          // ignore
        }
        trackBackground(ctx, stereoPromise);
        return logAndReturn(first.res, { atmos: true });
      }
      const stereoRes = await stereoPromise;
      if (stereoRes) return logAndReturn(stereoRes.candidate, stereoRes.extra);
    } else {
      const waitCap = first.res
        ? Math.max(0, DOLBY_ATMOS_WAIT_CAP_MS - (Date.now() - startedAt))
        : Math.max(0, streamDeadline - Date.now() - 800);
      const ATMOS_TIMEOUT = Symbol("atmos_timeout");
      const atmosRes =
        waitCap >= 50 ? await raceWithTimeout(atmosPromise, waitCap, ATMOS_TIMEOUT) : ATMOS_TIMEOUT;
      if (atmosRes === ATMOS_TIMEOUT) {
        try {
          atmosCtrl.abort();
        } catch {
          // ignore
        }
        trackBackground(ctx, atmosPromise);
      } else if (atmosRes) {
        return logAndReturn(atmosRes, { atmos: true });
      }
      if (first.res) return logAndReturn(first.res.candidate, first.res.extra);
    }
  } else {
    const stereoRes = await resolveStereoChain(null);
    if (stereoRes) return logAndReturn(stereoRes.candidate, stereoRes.extra);
  }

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
