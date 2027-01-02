import {
  ARTIST_STOPWORDS,
  BRIDGE_FORBIDDEN_PUNCT_RE,
  CJK_CHAR_RE,
  HARD_PENALTY_TAG_REGEXES,
  LATIN_CHAR_RE,
  MAX_QUERY_LENGTH,
  MIN_LOSSLESS_FLAC_KBPS,
  PENALTY_TAG_REGEXES,
  SLOW_SOURCE_GRACE_MS,
  TTL_ACTIVE_BENCHMARK_MS,
  TTL_EMPTY_SEARCH_MS,
  TTL_SEARCH_FRESH_MS,
  TTL_SEARCH_STALE_MS,
  json,
  logEvent,
  raceWithTimeout,
  remainingSubrequests,
} from "./config.js";
import { cached, cachedSwr, getL1, setL1, writeSearchBackfillCache } from "./cache.js";
import {
  applyBilingualTitleBridge,
  applyCjkArtistBridge,
  extractBilingualTitle,
  extractCatalogCjkBridge,
  lookupCrossScriptBridge,
  matchesBridgedLatinTitle,
  matchesExactCjkArtist,
  stripFeatSuffix,
} from "./bridge.js";
import { probeDirectTrack } from "./media.js";
import { flushBenchmarkMetrics, getBenchmarkSnapshot, getSearchFailureSeq, isCircuitOpen } from "./metrics.js";
import { rankAndFilterTracks, relevanceScore } from "./ranking.js";
import { getKgDoc, probeKgMirrors, searchKugou } from "./sources/kugou.js";
import { getKwDoc, probeKwMirrors, searchKuwo } from "./sources/kuwo.js";
import { getGdDoc, probeGdMirrors, searchGdNetease } from "./sources/netease.js";
import {
  artistMatchesTargetSet,
  cleanSearchQuery,
  collectArtistVariants,
  decodeId,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  isValidSourceRef,
  normalizeCjkCore,
  normalizeText,
  parseQualityMode,
  safeList,
  stripLeakedPackagingWords,
  tokenize,
} from "./utils.js";

function prewarmTopTracks(tracks, ctx, preferFastCd, env, edgeCacheEnabled = true, { maxTracks = 2 } = {}) {
  if (!ctx || typeof ctx.waitUntil !== "function" || !tracks.length || maxTracks <= 0) return;
  const budgetAllows = Math.floor(Math.max(0, remainingSubrequests(ctx) - 4) / 5);
  const effectiveMax = Math.min(maxTracks, budgetAllows);
  if (effectiveMax <= 0) return;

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

  for (let idx = 0; idx < limit && warmed < effectiveMax; idx += 1) {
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

export async function runLiveBenchmark(ctx, env, edgeCacheEnabled = true) {
  return cached(
    "benchmark:active:v3",
    TTL_ACTIVE_BENCHMARK_MS,
    async () => {
      const query = "hotel california";
      const [gdRows, kwRows, kgRows] = await Promise.all([
        safeList(() => searchGdNetease(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKuwo(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKugou(query, ctx, { ignoreCircuit: true, env })),
      ]);
      const pickId = (rows) => {
        for (const row of rows || []) {
          const decoded = decodeId(row?.id);
          if (decoded?.i) return decoded.i;
        }
        return "";
      };
      if (remainingSubrequests(ctx) >= 18) {
        const gdId = pickId(gdRows);
        const kwId = pickId(kwRows);
        const kgId = pickId(kgRows);
        await Promise.all([
          gdId ? probeGdMirrors(gdId, ctx, env) : Promise.resolve(),
          kwId ? probeKwMirrors(kwId, ctx, env) : Promise.resolve(),
          kgId ? probeKgMirrors(kgId, ctx, env) : Promise.resolve(),
        ]);
      }
      flushBenchmarkMetrics(ctx);
      return getBenchmarkSnapshot();
    },
    { ctx, edgeCacheEnabled },
  );
}

function rankCatalogRows(gdRows, kwRows, kgRows, { bilingual, effectiveQuery, title, artist, preferFastCd }) {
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
}

function summarizeDirectRows(gdList, kwList, kgList, { effectiveQuery, title, artist }) {
  const normEffQuery = normalizeText(effectiveQuery);
  const normEffCompact = normEffQuery.replace(/\s+/g, "");
  const effQueryTokens = tokenize(effectiveQuery);
  const effQueryTokenSet = new Set(effQueryTokens);
  const qTokenCount = effQueryTokens.length;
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
    if (rel >= 70 && isFull) hasFull = true;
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
    bestArtistTokens.some((t) => effQueryTokenSet.has(t) || (t.length >= 4 && normEffCompact.includes(t)));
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
}

async function runCrossScriptBridgePass({
  gd,
  kw,
  kg,
  kwPromise,
  kgPromise,
  fastCutoffUsed,
  initialRanked,
  directSummary,
  effectiveQuery,
  title,
  artist,
  preferFastCd,
  searchCacheKey,
  emptyCacheKey,
  rankAll,
  ctx,
  env,
  edgeCacheEnabled,
}) {
  let settledKw = kw;
  let settledKg = kg;
  let bridgeTransportFailed = false;
  let summary = directSummary;
  let ranked = initialRanked;
  let topInitialRel = ranked.length ? relevanceScore(ranked[0], title, artist, effectiveQuery) : 0;

  const needKwWait = settledKw.length === 0;
  const needKgWait = settledKg.length === 0;
  const kwWaitPromise = needKwWait
    ? summary.topDirectRel < 70 && isCircuitOpen("kw")
      ? raceWithTimeout(safeList(() => searchKuwo(effectiveQuery, ctx, { ignoreCircuit: true, env })), 3200, [])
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
  let jpBridge =
    metaRes?.bridge ||
    extractCatalogCjkBridge(settledKw.slice(0, 5), effectiveQuery) ||
    extractCatalogCjkBridge(settledKg.slice(0, 5), effectiveQuery) ||
    null;

  if (settledKw.length > kw.length || settledKg.length > kg.length) {
    if (settledKw.length > kw.length) kw = settledKw;
    if (settledKg.length > kg.length) kg = settledKg;
    ranked = rankAll(gd, kw, kg);
    topInitialRel = ranked.length ? relevanceScore(ranked[0], title, artist, effectiveQuery) : 0;
    summary = summarizeDirectRows(gd, kw, kg, { effectiveQuery, title, artist });
  }

  if (jpBridge && summary.topDirectRel >= 70 && summary.topDirectHasFullLength) {
    const bridgeArtistSet = { variants: new Set(), compact: new Set() };
    const checkArtists =
      jpBridge.kind === "artist" ? [jpBridge.bridgeArtist] : [jpBridge.artist, jpBridge.bridgeArtist];
    for (const candidateArtist of checkArtists) {
      if (!candidateArtist) continue;
      const sub = collectArtistVariants(candidateArtist);
      for (const v of sub.variants) bridgeArtistSet.variants.add(v);
      for (const c of sub.compact) bridgeArtistSet.compact.add(c);
    }
    const artistAlreadyPresent = summary.directRows.some((row) => {
      const dur = Number(row.duration) || 0;
      if (dur > 0 && dur < 120) return false;
      if (jpBridge.kind === "artist" && CJK_CHAR_RE.test(String(row.artist || ""))) return false;
      if (relevanceScore(row, title, artist, effectiveQuery) < 70) return false;
      return artistMatchesTargetSet(row.artist, bridgeArtistSet);
    });
    if (artistAlreadyPresent) jpBridge = null;
  }

  let bridgeSucceeded = false;
  let nextFastCutoff = fastCutoffUsed;
  if (jpBridge) {
    const isArtistBridge = jpBridge.kind === "artist";
    const bridgeQuery = cleanSearchQuery(`${jpBridge.cjk} ${jpBridge.artist}`).slice(0, MAX_QUERY_LENGTH);
    const bridgeKey = encodeURIComponent(bridgeQuery.toLowerCase());
    const bGdPromise = cached(
      `gd:v2:${bridgeKey}`,
      TTL_SEARCH_FRESH_MS,
      () => safeList(() => searchGdNetease(bridgeQuery, ctx, { env })),
      { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
    );
    const bKwPromise = cached(
      `kw:v6:${bridgeKey}`,
      TTL_SEARCH_FRESH_MS,
      () => safeList(() => searchKuwo(bridgeQuery, ctx, { env })),
      { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
    );
    const bKgPromise = cached(
      `kg:v2:${bridgeKey}`,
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
        : rows.some((t) => normalizeCjkCore(stripFeatSuffix(t.title)) === jpBridge.cjkCore);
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
    const wave1Retained = !isArtistBridge && summary.topDirectRel >= 70 && summary.topDirectHasFullLength ? gd : [];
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
        nextFastCutoff = false;
        ranked = bridgedRanked;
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
    summary.topDirectRel >= 70 &&
    summary.topDirectHasFullLength &&
    !summary.isDirectSubtitleOrCoverCandidate &&
    !summary.bestRowHasUnmatchedCjkArtist;
  const skipCache =
    !bridgeSucceeded &&
    !resolvedDirectLatin &&
    (topInitialRel < 70 || bridgeTransportFailed || Boolean(jpBridge));

  return {
    ranked,
    kw,
    kg,
    fastCutoffUsed: skipCache ? false : nextFastCutoff,
    skipSearchCache: skipCache,
  };
}

export async function handleSearch(url, env, ctx, edgeCacheEnabled) {
  const startedAt = Date.now();
  const q = (url.searchParams.get("q") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const title = (url.searchParams.get("title") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const artist = (url.searchParams.get("artist") || "").trim().slice(0, MAX_QUERY_LENGTH);
  const rawQuery = (q || `${title} ${artist}`.trim()).slice(0, MAX_QUERY_LENGTH);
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
  const searchCacheKey = `search:v20:${modeTag}:${key}:${titleKey}:${artistKey}`;
  const emptyCacheKey = `search-empty:v20:${modeTag}:${key}:${titleKey}:${artistKey}`;

  if (getL1(emptyCacheKey) === true) {
    return json({ tracks: [] });
  }

  let skipSearchCache = false;
  let didFastCutoff = false;
  let didBridge = false;
  let hadTransientSearchFailure = false;
  const rankAll = (gdRows, kwRows, kgRows) =>
    rankCatalogRows(gdRows, kwRows, kgRows, { bilingual, effectiveQuery, title, artist, preferFastCd });

  const tracks = await cachedSwr(
    searchCacheKey,
    TTL_SEARCH_FRESH_MS,
    TTL_SEARCH_STALE_MS,
    async () => {
      const failSeqBefore = getSearchFailureSeq();
      const waveStart = Date.now();
      const gdPromise = cached(
        `gd:v2:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchGdNetease(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );
      const kwPromise = cached(
        `kw:v6:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchKuwo(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );
      const kgPromise = cached(
        `kg:v2:${cjkKey}`,
        TTL_SEARCH_FRESH_MS,
        () => safeList(() => searchKugou(cjkQuery, ctx, { env })),
        { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
      );

      const hadOpenCircuit = isCircuitOpen("gd") || isCircuitOpen("kw") || isCircuitOpen("kg");
      const TIMED_OUT = Symbol("timed_out");
      let kwSettled = false;
      let kgSettled = false;

      let gd = await gdPromise;
      let kw = [];
      let kg = [];
      let fastCutoffUsed = false;

      if (gd.length > 0) {
        fastCutoffUsed = true;
        const waveElapsed = Math.max(0, Date.now() - waveStart);
        const gdPreview = rankAll(gd, [], []);
        const gdTopRel = gdPreview.length
          ? relevanceScore(gdPreview[0], title, artist, effectiveQuery)
          : 0;
        const gdTopDur = Number(gdPreview[0]?.duration) || 0;
        const gdStrong = gdTopRel >= 85 && !(gdTopDur > 0 && gdTopDur < 120);
        const gdHasHiRes = !preferFastCd && gdStrong && gdPreview[0]?.audioQuality === "HI_RES_LOSSLESS";
        const kwTargetMs = preferFastCd
          ? gdStrong
            ? 900
            : 1200
          : gdStrong && gdHasHiRes
            ? 950
            : gdStrong
              ? 1250
              : 1500;
        const kgTargetMs = preferFastCd
          ? gdStrong
            ? 850
            : 1150
          : gdStrong && gdHasHiRes
            ? 900
            : gdStrong
              ? 1150
              : 1400;
        const kwGraceMs = !isCircuitOpen("kw") ? Math.max(200, kwTargetMs - waveElapsed) : SLOW_SOURCE_GRACE_MS;
        const kgGraceMs = !isCircuitOpen("kg") ? Math.max(200, kgTargetMs - waveElapsed) : SLOW_SOURCE_GRACE_MS;
        const [kwRace, kgRace] = await Promise.all([
          raceWithTimeout(kwPromise, kwGraceMs, TIMED_OUT),
          raceWithTimeout(kgPromise, kgGraceMs, TIMED_OUT),
        ]);
        if (kwRace !== TIMED_OUT) {
          kw = kwRace;
          kwSettled = true;
        }
        if (kgRace !== TIMED_OUT) {
          kg = kgRace;
          kgSettled = true;
        }
        if (kwSettled && kgSettled) fastCutoffUsed = false;
      } else {
        [kw, kg] = await Promise.all([kwPromise, kgPromise]);
        kwSettled = true;
        kgSettled = true;
      }

      let initialRanked = rankAll(gd, kw, kg);
      let topInitialRel = initialRanked.length
        ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
        : 0;
      const topInitialDur = Number(initialRanked[0]?.duration) || 0;
      const topIsShort = topInitialDur > 0 && topInitialDur < 120;
      if (fastCutoffUsed && (initialRanked.length === 0 || topInitialRel < 70 || topIsShort)) {
        const [kwRace2, kgRace2] = await Promise.all([
          kwSettled ? kw : raceWithTimeout(kwPromise, 3200, TIMED_OUT),
          kgSettled ? kg : raceWithTimeout(kgPromise, 2600, TIMED_OUT),
        ]);
        if (kwRace2 !== TIMED_OUT) {
          if (kwRace2.length > kw.length) kw = kwRace2;
          kwSettled = true;
        }
        if (kgRace2 !== TIMED_OUT) {
          if (kgRace2.length > kg.length) kg = kgRace2;
          kgSettled = true;
        }
        if (kwSettled && kgSettled) fastCutoffUsed = false;
        initialRanked = rankAll(gd, kw, kg);
        topInitialRel = initialRanked.length
          ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
          : 0;
      }

      const directSummary = summarizeDirectRows(gd, kw, kg, { effectiveQuery, title, artist });
      const isShortDirectOnly = directSummary.topDirectRel >= 70 && !directSummary.topDirectHasFullLength;
      const wantsCrossScriptBridge =
        !bilingual &&
        !CJK_CHAR_RE.test(effectiveQuery) &&
        (directSummary.topDirectRel < 70 ||
          directSummary.isDirectSubtitleOrCoverCandidate ||
          isShortDirectOnly ||
          (directSummary.topDirectRel < 90 && directSummary.bestRowHasUnmatchedCjkArtist));

      if (wantsCrossScriptBridge) {
        didBridge = true;
        const bridgeOut = await runCrossScriptBridgePass({
          gd,
          kw,
          kg,
          kwPromise,
          kgPromise,
          fastCutoffUsed,
          initialRanked,
          directSummary,
          effectiveQuery,
          title,
          artist,
          preferFastCd,
          searchCacheKey,
          emptyCacheKey,
          rankAll,
          ctx,
          env,
          edgeCacheEnabled,
        });
        initialRanked = bridgeOut.ranked;
        kw = bridgeOut.kw;
        kg = bridgeOut.kg;
        fastCutoffUsed = bridgeOut.fastCutoffUsed;
        skipSearchCache = bridgeOut.skipSearchCache;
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

      if (ctx?._searchFailed || getSearchFailureSeq() > failSeqBefore) {
        hadTransientSearchFailure = true;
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
    if (!anySourceDegraded && !hadTransientSearchFailure && !skipSearchCache && !didFastCutoff) {
      setL1(emptyCacheKey, true, TTL_EMPTY_SEARCH_MS);
    }
  } else {
    const prewarmMax = didBridge ? (edgeCacheEnabled ? 0 : 1) : 2;
    prewarmTopTracks(tracks, ctx, preferFastCd, env, edgeCacheEnabled, { maxTracks: prewarmMax });
  }
  const topTrack = tracks[0] || null;
  const topRef = topTrack?.id ? decodeId(topTrack.id) : null;
  logEvent(env, {
    event: "search",
    q: effectiveQuery,
    hasTitle: Boolean(title),
    hasArtist: Boolean(artist),
    bridged: didBridge,
    count: tracks.length,
    topSource: topRef?.s || null,
    subrequests: ctx?.subrequests?.used ?? 0,
    ms: Date.now() - startedAt,
  });
  const responseCacheable =
    tracks.length > 0 &&
    !skipSearchCache &&
    !didFastCutoff &&
    !anySourceDegraded &&
    !hadTransientSearchFailure;
  return json({ tracks }, 200, responseCacheable ? "private, max-age=600" : "no-store");
}
