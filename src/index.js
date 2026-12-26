// BitChord addon: Speed-Benchmarked Lossless FLAC Aggregator (v1.2.1)
// - Verified 16-bit and 24-bit Lossless FLAC across 3 direct-CDN catalogs (gd -> kw -> kg)
// - Hedged mirror pools, circuit breakers, cross-script CJK bridging, and L1/L2 SWR caching
// Protocol: https://bitchord.kushagrasingh.in/docs

import {
  ARTIST_STOPWORDS,
  BRIDGE_FORBIDDEN_PUNCT_RE,
  CJK_CHAR_RE,
  HARD_PENALTY_TAG_REGEXES,
  HIRES_KBPS_THRESHOLD,
  LATIN_CHAR_RE,
  MANIFEST,
  MANIFEST_ETAG,
  MAX_EMBEDDED_FALLBACKS,
  MAX_QUERY_LENGTH,
  MIN_HQ_LOSSY_KBPS,
  MIN_LOSSLESS_FLAC_KBPS,
  PENALTY_TAG_REGEXES,
  SLOW_SOURCE_GRACE_MS,
  STREAM_TOTAL_BUDGET_MS,
  TTL_ACTIVE_BENCHMARK_MS,
  TTL_EMPTY_SEARCH_MS,
  TTL_SEARCH_FRESH_MS,
  TTL_SEARCH_STALE_MS,
  emptyResponse,
  json,
  raceWithTimeout,
  withCors,
} from "./config.js";
import {
  cached,
  cachedSwr,
  getL1,
  isEdgeCacheAvailable,
  setL1,
  writeSearchBackfillCache,
} from "./cache.js";
import {
  applyBilingualTitleBridge,
  applyCjkArtistBridge,
  extractBilingualTitle,
  extractCatalogCjkBridge,
  lookupCrossScriptBridge,
  matchesBridgedLatinTitle,
  matchesExactCjkArtist,
} from "./bridge.js";
import {
  buildProbedFlacResult,
  detectMp4Codec,
  isMp4Header,
  parseFlacHeader,
  probeDirectTrack,
  probeMedia,
  streamResponse,
} from "./media.js";
import {
  getBenchmarkSnapshot,
  getMirrorSnapshot,
  getSourceScore,
  hydrateSourceMetrics,
  isCircuitOpen,
  isMirrorCoolingDown,
  recordMirrorResult,
  recordSourceLatency,
  resetMirrorMetrics,
  resetSourceMetrics,
} from "./metrics.js";
import { safeFetch } from "./net.js";
import { rankAndFilterTracks, relevanceScore } from "./ranking.js";
import { cleanKugouArtist, getKgDoc, searchKugou } from "./sources/kugou.js";
import { cleanKuwoArtist, cleanKuwoTitle, getKwDoc, parseKuwoJson, searchKuwo } from "./sources/kuwo.js";
import { getGdDoc, searchGdNetease } from "./sources/netease.js";
import {
  artistMatchesTargetSet,
  cleanSearchQuery,
  cleanTrackTitle,
  collectArtistVariants,
  decodeId,
  durationSeconds,
  encodeId,
  estimateKbps,
  extractLeakedPackagingAsides,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  isValidSourceRef,
  normalizeCjkCore,
  normalizeText,
  parseBitrateKbps,
  parseQualityMode,
  safeList,
  stripLeakedPackagingWords,
  stripPackagingAsides,
  timingSafeEqualStr,
  tokenize,
} from "./utils.js";

export {
  cachedSwr,
  cleanKugouArtist,
  cleanKuwoArtist,
  cleanKuwoTitle,
  cleanSearchQuery,
  cleanTrackTitle,
  decodeId,
  detectMp4Codec,
  durationSeconds,
  encodeId,
  estimateKbps,
  extractBilingualTitle,
  extractLeakedPackagingAsides,
  getBenchmarkSnapshot,
  getMirrorSnapshot,
  getSourceScore,
  isCircuitOpen,
  isEdgeCacheAvailable,
  isMirrorCoolingDown,
  isMp4Header,
  isSafeUpstreamUrl,
  isValidSourceRef,
  parseBitrateKbps,
  parseFlacHeader,
  parseKuwoJson,
  parseQualityMode,
  probeMedia,
  rankAndFilterTracks,
  recordMirrorResult,
  recordSourceLatency,
  relevanceScore,
  resetMirrorMetrics,
  resetSourceMetrics,
  safeFetch,
  stripLeakedPackagingWords,
  stripPackagingAsides,
};

export function matchRoute(pathname) {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/manifest.json" || clean.endsWith("/manifest.json")) {
    return { route: "manifest", prefix: clean.slice(0, -"/manifest.json".length) };
  }
  if (clean === "/benchmark" || clean.endsWith("/benchmark") || clean === "/health" || clean.endsWith("/health")) {
    const suffix = clean.endsWith("/benchmark") ? "/benchmark" : "/health";
    return { route: "benchmark", prefix: clean.slice(0, -suffix.length) };
  }
  if (clean === "/search" || clean.endsWith("/search")) {
    return { route: "search", prefix: clean.slice(0, -"/search".length) };
  }
  const streamIdx = clean.lastIndexOf("/stream/");
  if (streamIdx !== -1) {
    const rawId = clean.slice(streamIdx + "/stream/".length);
    if (rawId && !rawId.includes("/")) {
      try {
        return {
          route: "stream",
          id: decodeURIComponent(rawId),
          prefix: clean.slice(0, streamIdx),
        };
      } catch {
        return { route: "not_found" };
      }
    }
  }
  return { route: "not_found" };
}

async function resolveSingleStream(
  parsed,
  {
    preferFastCd,
    strictOnly,
    hasFallback,
    expectedDuration = 0,
    ignoreCircuit = false,
    ctx,
    env,
    edgeCacheEnabled = true,
  },
) {
  if (!isValidSourceRef(parsed)) return null;
  const checkDur = parsed.d || expectedDuration || 0;

  if (parsed.s === "gd") {
    if (!ignoreCircuit && isCircuitOpen("gd")) return null;
    const doc = await getGdDoc(parsed.i, ctx, { preferFastCd, hasFallback, edgeCacheEnabled, env });
    if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return null;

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
          rank: 4,
          response: streamResponse(doc.url, {
            codec: isAac ? "aac" : isOpus ? "opus" : "mp3",
            container: isAac ? "mp4" : isOpus ? "ogg" : "mp3",
            mimeType: isAac ? "audio/mp4" : isOpus ? "audio/ogg" : "audio/mpeg",
            bitrate: br,
            isLossless: false,
          }),
        };
      }
      return null;
    }

    const probed = await probeDirectTrack("gd", parsed.i, doc.url, {
      preferFastCd,
      timeoutMs: hasFallback ? 2000 : 2800,
      ctx,
      edgeCacheEnabled,
    });
    return buildProbedFlacResult(probed, doc.url, {
      checkDur,
      strictOnly,
      fallbackBitrate: br,
      allowUnverifiedFlac: isFlacUrl,
      unverifiedHiRes: br >= HIRES_KBPS_THRESHOLD,
    });
  }

  const src = parsed.s;
  if (!ignoreCircuit && isCircuitOpen(src)) return null;
  const doc =
    src === "kw"
      ? await getKwDoc(parsed.i, ctx, { preferFastCd, hasFallback, edgeCacheEnabled, env })
      : await getKgDoc(parsed.i, ctx, { preferFastCd, hasFallback, edgeCacheEnabled, env });
  if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return null;

  const probed = await probeDirectTrack(src, parsed.i, doc.url, {
    preferFastCd,
    timeoutMs: hasFallback ? 2200 : 3200,
    ctx,
    edgeCacheEnabled,
  });
  return buildProbedFlacResult(probed, doc.url, {
    checkDur,
    strictOnly,
    fallbackBitrate: doc.br || 0,
    allowUnverifiedFlac: /\.flac(\?|$)/i.test(doc.url),
  });
}

function prewarmTopTracks(tracks, ctx, preferFastCd, env, edgeCacheEnabled = true, { maxTracks = 2 } = {}) {
  if (!ctx || typeof ctx.waitUntil !== "function" || !tracks.length || maxTracks <= 0) return;
  const seenSources = new Set();
  let warmed = 0;
  const limit = Math.min(tracks.length, 3);
  const prewarmDirect = (src, id, docPromise, requireFlacCheck = false) => {
    seenSources.add(src);
    warmed += 1;
    ctx.waitUntil(
      docPromise
        .then((doc) => {
          if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return null;
          if (
            requireFlacCheck &&
            (isExplicitLossyUrl(doc.url) || (!/\.flac(\?|$)/i.test(doc.url) && !(Number(doc.br) >= MIN_LOSSLESS_FLAC_KBPS)))
          ) {
            return null;
          }
          return probeDirectTrack(src, id, doc.url, { preferFastCd, timeoutMs: 2200, ctx, edgeCacheEnabled });
        })
        .catch(() => {}),
    );
  };

  for (let idx = 0; idx < limit && warmed < maxTracks; idx += 1) {
    const candidate = tracks[idx];
    if (!candidate?.id) continue;
    const parsed = decodeId(candidate.id);
    if (!isValidSourceRef(parsed)) continue;
    const src = parsed.s;
    if (seenSources.has(src) || isCircuitOpen(src)) continue;

    const opts = { preferFastCd, hasFallback: true, prewarm: true, edgeCacheEnabled, env };
    if (src === "gd") {
      prewarmDirect("gd", parsed.i, getGdDoc(parsed.i, ctx, opts), true);
    } else if (src === "kw") {
      prewarmDirect("kw", parsed.i, getKwDoc(parsed.i, ctx, opts));
    } else if (idx === 0 && src === "kg") {
      prewarmDirect("kg", parsed.i, getKgDoc(parsed.i, ctx, opts));
    }
  }
}

async function runLiveBenchmark(ctx, env, edgeCacheEnabled = true) {
  return cached(
    "benchmark:active:v2",
    TTL_ACTIVE_BENCHMARK_MS,
    async () => {
      const query = "beethoven";
      await Promise.all([
        safeList(() => searchGdNetease(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKuwo(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKugou(query, ctx, { ignoreCircuit: true, env })),
      ]);
      return getBenchmarkSnapshot();
    },
    { ctx, edgeCacheEnabled },
  );
}

async function handleSearch(url, env, ctx, edgeCacheEnabled) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const title = (url.searchParams.get("title") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const artist = (url.searchParams.get("artist") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const rawQuery = (q || `${artist} ${title}`.trim()).slice(0, MAX_QUERY_LENGTH);
  const effectiveQuery = stripLeakedPackagingWords(cleanSearchQuery(rawQuery), title, artist).slice(
    0,
    MAX_QUERY_LENGTH,
  );
  const { preferFastCd, strictOnly } = parseQualityMode(
    url.searchParams.get("quality"),
    url.searchParams.get("tier"),
  );

  if (!effectiveQuery) return json({ tracks: [] });

  const bilingual = extractBilingualTitle(title, artist);
  const cjkQuery =
    bilingual && !CJK_CHAR_RE.test(effectiveQuery)
      ? cleanSearchQuery(artist ? `${bilingual.cjk} ${artist}` : bilingual.cjk).slice(0, MAX_QUERY_LENGTH)
      : effectiveQuery;

  const key = encodeURIComponent(effectiveQuery.toLowerCase());
  const cjkKey = encodeURIComponent(cjkQuery.toLowerCase());
  const titleKey = encodeURIComponent(title.toLowerCase());
  const artistKey = encodeURIComponent(artist.toLowerCase());
  const modeTag = `${preferFastCd ? "cd" : "hr"}-${strictOnly ? "st" : "hq"}`;
  const searchCacheKey = `search:v17:${modeTag}:${key}:${titleKey}:${artistKey}`;
  const emptyCacheKey = `search-empty:v17:${modeTag}:${key}:${titleKey}:${artistKey}`;

  if (getL1(emptyCacheKey) === true) {
    return json({ tracks: [] });
  }

  let skipSearchCache = false;
  let didFastCutoff = false;
  let didBridge = false;
  const tracks = await cachedSwr(
    searchCacheKey,
    TTL_SEARCH_FRESH_MS,
    TTL_SEARCH_STALE_MS,
    async () => {
      const gdPromise = cached(
        `gd:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchGdNetease(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );
      const kwPromise = cached(
        `kw:v5:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchKuwo(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );
      const kgPromise = cached(
        `kg:v1:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchKugou(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );

      const rankAll = (gdRows, kwRows, kgRows) => {
        const allRows = [...gdRows, ...kwRows, ...kgRows];
        if (!bilingual) {
          return rankAndFilterTracks(allRows, { q: effectiveQuery, title, artist, preferFastCd });
        }
        let effectiveBilingual = bilingual;
        if (artist && !CJK_CHAR_RE.test(artist)) {
          const targetArtistSet = collectArtistVariants(artist);
          const isCleanCjkTitle = (t) => {
            const raw = String(t?.title || "").trim();
            return (
              Boolean(raw) &&
              CJK_CHAR_RE.test(raw) &&
              !LATIN_CHAR_RE.test(raw) &&
              !BRIDGE_FORBIDDEN_PUNCT_RE.test(raw) &&
              !PENALTY_TAG_REGEXES.some((re) => re.test(raw)) &&
              !HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(t?.album || ""))) &&
              normalizeCjkCore(raw) === bilingual.cjkCore
            );
          };
          const normBilingualLatin = normalizeText(bilingual.latin);
          const normBilingualFull = normalizeText(`${bilingual.cjk} - ${bilingual.latin}`);
          const normReqTitle = normalizeText(title);
          const isCleanTargetTitle = (t) => {
            if (isCleanCjkTitle(t)) return true;
            const raw = String(t?.title || "").trim();
            if (
              !raw ||
              PENALTY_TAG_REGEXES.some((re) => re.test(raw)) ||
              HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(t?.album || "")))
            ) {
              return false;
            }
            const nt = normalizeText(raw);
            return Boolean(nt) && (nt === normBilingualLatin || nt === normBilingualFull || nt === normReqTitle);
          };
          const latinSeeds = allRows.filter(
            (t) => Number(t?.duration) > 0 && isCleanTargetTitle(t) && artistMatchesTargetSet(t.artist, targetArtistSet),
          );
          const latinMatchedSeed = latinSeeds.find((t) => Number(t.duration) >= 120) || latinSeeds[0];
          let seedDuration = Number(latinMatchedSeed?.duration) || 0;
          let nativeAlias = "";
          if (!seedDuration) {
            const hasDirectLatinArtist = allRows.some(
              (t) => isCleanTargetTitle(t) && artistMatchesTargetSet(t.artist, targetArtistSet),
            );
            if (!hasDirectLatinArtist) {
              const nativeDirects = allRows.filter((t) => {
                const a = String(t?.artist || "").trim();
                return isCleanCjkTitle(t) && CJK_CHAR_RE.test(a) && !LATIN_CHAR_RE.test(a) && Number(t?.duration) > 0;
              });
              const firstNativeDirect = nativeDirects.find((t) => Number(t.duration) >= 120) || nativeDirects[0];
              if (firstNativeDirect) {
                seedDuration = Number(firstNativeDirect.duration) || 0;
                nativeAlias = String(firstNativeDirect.artist || "").trim();
              }
            }
          }
          effectiveBilingual = {
            ...bilingual,
            artist: nativeAlias || artist,
            bridgeArtist: artist,
            ...(seedDuration > 0 ? { seedDuration } : {}),
          };
        }
        const bridgedRows = applyBilingualTitleBridge(allRows, effectiveBilingual, artist);
        return rankAndFilterTracks(bridgedRows, {
          q: effectiveQuery,
          title: `${bilingual.cjk} - ${bilingual.latin}`,
          artist,
          preferFastCd,
        });
      };

      const hadOpenCircuit = isCircuitOpen("gd") || isCircuitOpen("kw") || isCircuitOpen("kg");

      let gd = await gdPromise;
      let kw = [];
      let kg = [];
      let fastCutoffUsed = false;

      if (gd.length > 0) {
        fastCutoffUsed = true;
        const kwGraceMs = !isCircuitOpen("kw") ? 1600 : SLOW_SOURCE_GRACE_MS;
        const kgGraceMs = !isCircuitOpen("kg") ? 1400 : SLOW_SOURCE_GRACE_MS;
        [kw, kg] = await Promise.all([
          raceWithTimeout(kwPromise, kwGraceMs, []),
          raceWithTimeout(kgPromise, kgGraceMs, []),
        ]);
      } else {
        [kw, kg] = await Promise.all([kwPromise, kgPromise]);
      }

      let initialRanked = rankAll(gd, kw, kg);
      let topInitialRel = initialRanked.length
        ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
        : 0;
      if (fastCutoffUsed && (initialRanked.length === 0 || topInitialRel < 70)) {
        const [fullKw, fullKg] = await Promise.all([
          kw.length > 0 ? kw : raceWithTimeout(kwPromise, 3200, []),
          kg.length > 0 ? kg : raceWithTimeout(kgPromise, 2600, []),
        ]);
        if (fullKw.length > kw.length) kw = fullKw;
        if (fullKg.length > kg.length) kg = fullKg;
        if (initialRanked.length === 0) fastCutoffUsed = false;
        initialRanked = rankAll(gd, kw, kg);
        topInitialRel = initialRanked.length
          ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
          : 0;
      }

      const normEffQuery = normalizeText(effectiveQuery);
      const normEffCompact = normEffQuery.replace(/\s+/g, "");
      const effQueryTokens = tokenize(effectiveQuery);
      const effQueryTokenSet = new Set(effQueryTokens);
      const qTokenCount = effQueryTokens.length;
      const computeDirectSummary = (gdList, kwList, kgList) => {
        const rows = [...gdList, ...kwList, ...kgList];
        let topRel = 0;
        let hasFull = false;
        let bestRow = null;
        for (const row of rows) {
          const rel = relevanceScore(row, title, artist, effectiveQuery);
          const dur = Number(row.duration) || 0;
          const isFull = dur === 0 || dur >= 120;
          if (
            rel > topRel ||
            (rel === topRel &&
              bestRow &&
              isFull &&
              (Number(bestRow.duration) || 0) > 0 &&
              Number(bestRow.duration) < 120)
          ) {
            topRel = rel;
            bestRow = row;
          }
          if (rel >= 70 && isFull) {
            hasFull = true;
          }
        }
        const bestTitle = bestRow ? String(bestRow.title || "").trim() : "";
        const bestHasSubtitle =
          Boolean(bestTitle) &&
          BRIDGE_FORBIDDEN_PUNCT_RE.test(bestTitle) &&
          normalizeText(bestTitle) !== normEffQuery;
        const bestArtistTokens = bestRow
          ? tokenize(bestRow.artist).filter((t) => !ARTIST_STOPWORDS.has(t))
          : [];
        const bestArtistInQuery =
          bestArtistTokens.length > 0 &&
          bestArtistTokens.some(
            (t) => effQueryTokenSet.has(t) || (t.length >= 4 && normEffCompact.includes(t)),
          );
        const isSubtitleOrCover =
          !title &&
          !artist &&
          qTokenCount >= 2 &&
          topRel < 85 &&
          bestHasSubtitle &&
          (!bestArtistInQuery || qTokenCount <= 3);
        const bestRowHasUnmatchedCjkArtist = Boolean(
          bestRow &&
            artist &&
            !CJK_CHAR_RE.test(artist) &&
            CJK_CHAR_RE.test(String(bestRow.artist || "")) &&
            !artistMatchesTargetSet(bestRow.artist, collectArtistVariants(artist)),
        );
        return {
          directRows: rows,
          topDirectRel: topRel,
          topDirectHasFullLength: hasFull,
          isDirectSubtitleOrCoverCandidate: isSubtitleOrCover,
          bestRowHasUnmatchedCjkArtist,
        };
      };
      let {
        directRows,
        topDirectRel,
        topDirectHasFullLength,
        isDirectSubtitleOrCoverCandidate,
        bestRowHasUnmatchedCjkArtist,
      } = computeDirectSummary(gd, kw, kg);
      topInitialRel = initialRanked.length
        ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
        : 0;
      const isShortDirectOnly = !title && !artist && topDirectRel >= 70 && !topDirectHasFullLength;
      const wantsCrossScriptBridge =
        !bilingual &&
        !CJK_CHAR_RE.test(effectiveQuery) &&
        (topDirectRel < 70 ||
          isDirectSubtitleOrCoverCandidate ||
          isShortDirectOnly ||
          (topDirectRel < 90 && bestRowHasUnmatchedCjkArtist));

      if (wantsCrossScriptBridge) {
        didBridge = true;
        let settledKw = kw;
        let settledKg = kg;
        let bridgeTransportFailed = false;
        let jpBridge = extractCatalogCjkBridge(
          [...settledKw.slice(0, 5), ...settledKg.slice(0, 5)],
          effectiveQuery,
        );
        if (!jpBridge) {
          const needKwWait = settledKw.length === 0;
          const needKgWait = settledKg.length === 0;
          const kwWaitPromise = needKwWait
            ? topDirectRel < 70 && isCircuitOpen("kw")
              ? raceWithTimeout(
                  safeList(() => searchKuwo(effectiveQuery, ctx, { ignoreCircuit: true, env })),
                  3200,
                  [],
                )
              : fastCutoffUsed
                ? raceWithTimeout(kwPromise, 3200, [])
                : []
            : settledKw;
          const kgWaitPromise =
            needKgWait && fastCutoffUsed ? raceWithTimeout(kgPromise, 2200, []) : settledKg;
          const [fullKw, fullKg, metaRes] = await Promise.all([
            kwWaitPromise,
            kgWaitPromise,
            lookupCrossScriptBridge(effectiveQuery, { ctx, env, edgeCacheEnabled }),
          ]);
          if (Array.isArray(fullKw) && fullKw.length) settledKw = fullKw;
          if (Array.isArray(fullKg) && fullKg.length) settledKg = fullKg;
          bridgeTransportFailed = Boolean(metaRes?.failed);
          jpBridge =
            extractCatalogCjkBridge(
              [...settledKw.slice(0, 5), ...settledKg.slice(0, 5)],
              effectiveQuery,
            ) ||
            metaRes?.bridge ||
            null;
        }

        if (settledKw.length > kw.length || settledKg.length > kg.length) {
          if (settledKw.length > kw.length) kw = settledKw;
          if (settledKg.length > kg.length) kg = settledKg;
          initialRanked = rankAll(gd, kw, kg);
          topInitialRel = initialRanked.length
            ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
            : 0;
          ({
            directRows,
            topDirectRel,
            topDirectHasFullLength,
            isDirectSubtitleOrCoverCandidate,
            bestRowHasUnmatchedCjkArtist,
          } = computeDirectSummary(gd, kw, kg));
        }

        if (jpBridge && topDirectRel >= 70 && topDirectHasFullLength) {
          const bridgeArtistSet = { variants: new Set(), compact: new Set() };
          const checkArtists =
            jpBridge.kind === "artist"
              ? [jpBridge.bridgeArtist]
              : [jpBridge.artist, jpBridge.bridgeArtist];
          for (const candidateArtist of checkArtists) {
            if (!candidateArtist) continue;
            const sub = collectArtistVariants(candidateArtist);
            for (const v of sub.variants) bridgeArtistSet.variants.add(v);
            for (const c of sub.compact) bridgeArtistSet.compact.add(c);
          }
          const artistAlreadyPresent = directRows.some((row) => {
            const dur = Number(row.duration) || 0;
            if (dur > 0 && dur < 120) return false;
            if (jpBridge.kind === "artist" && CJK_CHAR_RE.test(String(row.artist || ""))) return false;
            if (relevanceScore(row, title, artist, effectiveQuery) < 70) return false;
            return artistMatchesTargetSet(row.artist, bridgeArtistSet);
          });
          if (artistAlreadyPresent) jpBridge = null;
        }

        let bridgeSucceeded = false;
        if (jpBridge) {
          const isArtistBridge = jpBridge.kind === "artist";
          const bridgeQuery = cleanSearchQuery(`${jpBridge.cjk} ${jpBridge.artist}`).slice(0, MAX_QUERY_LENGTH);
          const bridgeKey = encodeURIComponent(bridgeQuery.toLowerCase());
          const bGdPromise = cached(
            `gd:${bridgeKey}`,
            TTL_SEARCH_FRESH_MS,
            () => safeList(() => searchGdNetease(bridgeQuery, ctx, { env })),
            { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
          );
          const bKwPromise = cached(
            `kw:v5:${bridgeKey}`,
            TTL_SEARCH_FRESH_MS,
            () => safeList(() => searchKuwo(bridgeQuery, ctx, { env })),
            { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
          );
          const bKgPromise = cached(
            `kg:v1:${bridgeKey}`,
            TTL_SEARCH_FRESH_MS,
            () => safeList(() => searchKugou(bridgeQuery, ctx, { env })),
            { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
          );

          const latinArtistSet = isArtistBridge ? collectArtistVariants(jpBridge.bridgeArtist) : null;
          const hasWave1Hit = (rows) =>
            isArtistBridge
              ? rows.some(
                  (t) =>
                    matchesExactCjkArtist(String(t.artist || "").trim(), jpBridge.artist) &&
                    matchesBridgedLatinTitle(t.title, jpBridge.titleNorm),
                )
              : rows.some((t) => normalizeCjkCore(t.title) === jpBridge.cjkCore);
          const settledKwHasHit = hasWave1Hit(settledKw);
          const settledKgHasHit = hasWave1Hit(settledKg);
          const settledGdWave1 = isArtistBridge && hasWave1Hit(gd) ? gd : [];
          const settledKwWave1 = settledKwHasHit ? settledKw : [];
          const settledKgWave1 = settledKgHasHit ? settledKg : [];
          const [bGd, bKw, bKg] = await Promise.all([
            raceWithTimeout(bGdPromise, settledGdWave1.length ? 1200 : 2200, []),
            raceWithTimeout(bKwPromise, settledKwHasHit ? 1200 : 2200, []),
            raceWithTimeout(bKgPromise, settledKgHasHit ? 1000 : 1600, []),
          ]);
          const mergedGd = isArtistBridge ? [...bGd, ...settledGdWave1] : bGd;
          const mergedKw = isArtistBridge ? [...bKw, ...settledKwWave1] : bKw.length ? bKw : settledKwWave1;
          const mergedKg = isArtistBridge ? [...bKg, ...settledKgWave1] : bKg.length ? bKg : settledKgWave1;
          const altBridgeArtist =
            jpBridge.bridgeArtist && jpBridge.bridgeArtist !== jpBridge.artist ? jpBridge.bridgeArtist : "";
          const wave1Retained = !isArtistBridge && topDirectRel >= 70 && topDirectHasFullLength ? gd : [];
          const bridgedSuffix = ` - ${jpBridge.latin}`;
          const reqQueryLower = `${effectiveQuery} ${title}`.toLowerCase();
          const hasValidBridgedHit = (rows) =>
            rows.some((t) => {
              const raw = String(t.title || "").trim();
              if (
                !raw ||
                PENALTY_TAG_REGEXES.some((re) => re.test(raw) && !re.test(reqQueryLower)) ||
                HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(t.album || "")) && !re.test(reqQueryLower))
              ) {
                return false;
              }
              if (isArtistBridge) {
                return (
                  matchesBridgedLatinTitle(raw, jpBridge.titleNorm) &&
                  artistMatchesTargetSet(t.artist, latinArtistSet)
                );
              }
              return raw.endsWith(bridgedSuffix) && normalizeCjkCore(raw.slice(0, -bridgedSuffix.length)) === jpBridge.cjkCore;
            });
          const rankBridged = (gdRows, kwRows, kgRows) => {
            const combined = [...gdRows, ...kwRows, ...kgRows];
            if (isArtistBridge) {
              const bridgedWave2 = applyCjkArtistBridge(combined, jpBridge);
              return rankAndFilterTracks(bridgedWave2, {
                q: effectiveQuery,
                title: jpBridge.latin,
                artist: jpBridge.bridgeArtist,
                altArtist: jpBridge.artist,
                preferFastCd,
              });
            }
            const bridgedWave2 = applyBilingualTitleBridge(combined, jpBridge, jpBridge.artist);
            return rankAndFilterTracks([...bridgedWave2, ...wave1Retained], {
              q: bridgeQuery,
              title: `${jpBridge.cjk} - ${jpBridge.latin}`,
              artist: jpBridge.artist,
              altArtist: altBridgeArtist,
              preferFastCd,
            });
          };
          if (mergedGd.length + mergedKw.length + mergedKg.length > 0) {
            const bridgedRanked = rankBridged(mergedGd, mergedKw, mergedKg);
            if (bridgedRanked.length > 0 && hasValidBridgedHit(bridgedRanked)) {
              bridgeSucceeded = true;
              fastCutoffUsed = false;
              initialRanked = bridgedRanked;
              if (ctx && typeof ctx.waitUntil === "function") {
                ctx.waitUntil(
                  Promise.all([bGdPromise, bKwPromise, bKgPromise])
                    .then(([fullBGd, fullBKw, fullBKg]) => {
                      const finalGd = isArtistBridge ? [...fullBGd, ...settledGdWave1] : fullBGd;
                      const finalKw = isArtistBridge
                        ? [...fullBKw, ...settledKwWave1]
                        : fullBKw.length
                          ? fullBKw
                          : settledKwWave1;
                      const finalKg = isArtistBridge
                        ? [...fullBKg, ...settledKgWave1]
                        : fullBKg.length
                          ? fullBKg
                          : settledKgWave1;
                      const gainedSource =
                        fullBGd.length > bGd.length ||
                        (bKw.length === 0 && fullBKw.length > 0) ||
                        (bKg.length === 0 && fullBKg.length > 0);
                      if (gainedSource) {
                        const enriched = rankBridged(finalGd, finalKw, finalKg);
                        if (enriched.length > 0 && hasValidBridgedHit(enriched)) {
                          writeSearchBackfillCache(searchCacheKey, emptyCacheKey, enriched, edgeCacheEnabled, ctx);
                        }
                      }
                    })
                    .catch(() => {}),
                );
              }
            }
          }
        }
        const resolvedDirectLatin =
          !jpBridge &&
          topDirectRel >= 70 &&
          topDirectHasFullLength &&
          !isDirectSubtitleOrCoverCandidate &&
          !bestRowHasUnmatchedCjkArtist;
        if (
          !bridgeSucceeded &&
          !resolvedDirectLatin &&
          (topInitialRel < 70 || bridgeTransportFailed || Boolean(jpBridge))
        ) {
          skipSearchCache = true;
          fastCutoffUsed = false;
        }
      }

      if (initialRanked.length === 0 && hadOpenCircuit) {
        fastCutoffUsed = false;
        const [retryGd, retryKw, retryKg] = await Promise.all([
          isCircuitOpen("gd") ? safeList(() => searchGdNetease(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
          isCircuitOpen("kw") ? safeList(() => searchKuwo(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
          isCircuitOpen("kg") ? safeList(() => searchKugou(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
        ]);
        if (retryGd.length) gd = retryGd;
        if (retryKw.length) kw = retryKw;
        if (retryKg.length) kg = retryKg;
        initialRanked = rankAll(gd, kw, kg);
      }

      didFastCutoff = fastCutoffUsed;
      if (fastCutoffUsed && ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(
          Promise.all([gdPromise, kwPromise, kgPromise])
            .then(([fullGd, fullKw, fullKg]) => {
              const bestKw = fullKw.length >= kw.length ? fullKw : kw;
              const bestKg = fullKg.length >= kg.length ? fullKg : kg;
              const fullCount = fullGd.length + bestKw.length + bestKg.length;
              const initCount = gd.length + kw.length + kg.length;
              if (fullCount > initCount) {
                const enriched = rankAll(fullGd, bestKw, bestKg);
                if (enriched.length > 0) {
                  writeSearchBackfillCache(searchCacheKey, emptyCacheKey, enriched, edgeCacheEnabled, ctx);
                }
              }
            })
            .catch(() => {}),
        );
      }

      return initialRanked;
    },
    { ctx, edgeCacheEnabled, shouldCache: (rows) => !skipSearchCache && Array.isArray(rows) && rows.length > 0 },
  );

  const anySourceDegraded = isCircuitOpen("gd") || isCircuitOpen("kw") || isCircuitOpen("kg");
  if (tracks.length === 0) {
    if (!anySourceDegraded && !skipSearchCache && !didFastCutoff) {
      setL1(emptyCacheKey, true, TTL_EMPTY_SEARCH_MS);
    }
  } else {
    const prewarmMax = didBridge ? (edgeCacheEnabled ? 0 : 1) : 2;
    prewarmTopTracks(tracks, ctx, preferFastCd, env, edgeCacheEnabled, { maxTracks: prewarmMax });
  }
  return json({ tracks });
}

async function handleStream(url, id, env, ctx, edgeCacheEnabled) {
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

  const streamDeadline = Date.now() + STREAM_TOTAL_BUDGET_MS;
  let best = null;
  const circuitSkipped = [];
  for (let i = 0; i < chain.length; i += 1) {
    if (i > 0 && streamDeadline - Date.now() < 800) break;
    const ref = chain[i];
    if (isCircuitOpen(ref.s)) {
      circuitSkipped.push(ref);
      continue;
    }
    const candidate = await resolveSingleStream(ref, {
      preferFastCd,
      strictOnly,
      hasFallback: i < chain.length - 1,
      expectedDuration: ref.d || primaryExpectedDur,
      ctx,
      env,
      edgeCacheEnabled,
    });
    if (!candidate) continue;
    if (candidate.rank === 1) return candidate.response;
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
      if (candidate.rank === 1) return candidate.response;
      if (!best || candidate.rank < best.rank) best = candidate;
    }
  }
  return best ? best.response : emptyResponse(404);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: withCors({
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-allow-headers": "range, if-none-match",
        }),
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return emptyResponse(405);
    }

    const url = new URL(request.url);
    const matched = matchRoute(url.pathname);
    if (matched.route === "not_found") return emptyResponse(404);

    const requiredSecret =
      env && typeof env.ADDON_SECRET === "string" ? env.ADDON_SECRET.trim() : "";
    if (requiredSecret && !(await timingSafeEqualStr(matched.prefix, `/${requiredSecret}`))) {
      return emptyResponse(404);
    }

    if (request.method === "HEAD" && matched.route !== "manifest") {
      return emptyResponse(405);
    }

    if (matched.route === "manifest") {
      const inm = request.headers.get("if-none-match") || "";
      if (inm.includes(MANIFEST_ETAG)) {
        return emptyResponse(304, {
          etag: MANIFEST_ETAG,
          "cache-control": "public, max-age=300",
        });
      }
      if (request.method === "HEAD") {
        return emptyResponse(200, {
          "content-type": "application/json; charset=utf-8",
          etag: MANIFEST_ETAG,
          "cache-control": "public, max-age=300",
        });
      }
      return json(MANIFEST, 200, "public, max-age=300", { etag: MANIFEST_ETAG });
    }

    const edgeCacheEnabled = isEdgeCacheAvailable(url.hostname);
    const rawCtx = ctx;
    ctx =
      rawCtx && typeof rawCtx.waitUntil === "function"
        ? { waitUntil: (promise) => rawCtx.waitUntil(promise), edgeCacheEnabled }
        : { edgeCacheEnabled };
    await hydrateSourceMetrics(edgeCacheEnabled);

    if (matched.route === "benchmark") {
      const active = url.searchParams.get("probe") === "1";
      const ranking = active ? await runLiveBenchmark(ctx, env, edgeCacheEnabled) : getBenchmarkSnapshot();
      return json({ version: MANIFEST.version, ranking, mirrors: getMirrorSnapshot() });
    }

    if (matched.route === "search") {
      return handleSearch(url, env, ctx, edgeCacheEnabled);
    }

    if (matched.route === "stream") {
      return handleStream(url, matched.id, env, ctx, edgeCacheEnabled);
    }

    return emptyResponse(404);
  },
};
