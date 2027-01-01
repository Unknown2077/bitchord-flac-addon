import {
  BILINGUAL_NON_TITLE_RE,
  BRIDGE_FORBIDDEN_PUNCT_RE,
  BROWSER_UA,
  CJK_CHAR_RE,
  DEFAULT_DEEZER_BASE,
  DEFAULT_ITUNES_BASE,
  EAST_ASIAN_ISRC_RE,
  HARD_PENALTY_TAG_REGEXES,
  LATIN_CHAR_RE,
  MAX_VERIFIED_DURATION_DRIFT_SEC,
  PENALTY_TAG_REGEXES,
  TTL_SEARCH_FRESH_MS,
  consumeSubrequest,
} from "./config.js";
import { cached } from "./cache.js";
import { fetchJsonWithStatus } from "./net.js";
import {
  artistMatchesTargetSet,
  collectArtistVariants,
  getEnvUrl,
  normalizeCjkCore,
  normalizeText,
  primaryArtist,
  stripLeadingThe,
  tokenize,
} from "./utils.js";

const FEAT_PAREN_RE = /[(\[（【]\s*(?:feat\.?|ft\.?|featuring)\b[^()\[\]（）【】]*[)\]）】]/gi;
const FEAT_BARE_SUFFIX_RE = /(?<=\S)\s+(?:feat\.|ft\.|featuring\b|(?:feat|ft)\s+)[^()\[\]（）【】\-–—|]*$/i;

export function stripFeatSuffix(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const stripped = raw
    .replace(FEAT_PAREN_RE, " ")
    .replace(FEAT_BARE_SUFFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || raw;
}

export function extractBilingualTitle(rawTitle, rawArtist = "") {
  const cleaned = String(rawTitle || "").trim();
  if (!cleaned || !CJK_CHAR_RE.test(cleaned) || !LATIN_CHAR_RE.test(cleaned)) return null;
  const normArtist = normalizeText(rawArtist);
  const primTargetArtist = primaryArtist(rawArtist);
  const isValidPair = (cjk, latin) => {
    const c = cjk.trim();
    const l = latin.trim();
    if (!c || !l) return null;
    if (!CJK_CHAR_RE.test(c) || LATIN_CHAR_RE.test(c)) return null;
    if (!LATIN_CHAR_RE.test(l) || CJK_CHAR_RE.test(l)) return null;
    const normLatin = normalizeText(l);
    if (!normLatin) return null;
    if (normArtist && (normLatin === normArtist || primaryArtist(l) === primTargetArtist)) return null;
    if (BILINGUAL_NON_TITLE_RE.test(l) || BILINGUAL_NON_TITLE_RE.test(normLatin)) return null;
    if (PENALTY_TAG_REGEXES.some((re) => re.test(l) || re.test(c))) return null;
    const cjkCore = normalizeCjkCore(c);
    if (!cjkCore) return null;
    return { cjk: c, latin: l, cjkCore };
  };

  const dashParts = cleaned.split(/\s+[-–—|]+\s+/);
  if (dashParts.length === 2) {
    return isValidPair(dashParts[0], dashParts[1]) || isValidPair(dashParts[1], dashParts[0]);
  }
  const bracketMatch = /^([^()\[\]]+?)\s*[(\[（【「『]([^()\[\]（）【】「」『』]+)[)\]）】」』]\s*$/.exec(cleaned);
  if (bracketMatch) {
    return isValidPair(bracketMatch[2], bracketMatch[1]);
  }
  return null;
}

export function applyBilingualTitleBridge(tracks, bilingual, targetArtist = "") {
  if (!bilingual || !Array.isArray(tracks) || tracks.length === 0) return tracks;
  const targetSet = { variants: new Set(), compact: new Set() };
  for (const candidateArtist of [targetArtist, bilingual.artist, bilingual.bridgeArtist]) {
    if (!candidateArtist) continue;
    const sub = collectArtistVariants(candidateArtist);
    for (const v of sub.variants) targetSet.variants.add(v);
    for (const c of sub.compact) targetSet.compact.add(c);
  }
  return tracks.map((track) => {
    const raw = String(track.title || "").trim();
    if (
      !raw ||
      PENALTY_TAG_REGEXES.some((re) => re.test(raw)) ||
      HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(track.album || "")))
    ) {
      return track;
    }
    const cleanTitle = stripFeatSuffix(raw);
    if (
      !cleanTitle ||
      !CJK_CHAR_RE.test(cleanTitle) ||
      LATIN_CHAR_RE.test(cleanTitle) ||
      BRIDGE_FORBIDDEN_PUNCT_RE.test(cleanTitle)
    ) {
      return track;
    }
    if (normalizeCjkCore(cleanTitle) !== bilingual.cjkCore) return track;
    const rawTrackArtist = String(track.artist || "");
    const isPureCjkTrackArtist = CJK_CHAR_RE.test(rawTrackArtist) && !LATIN_CHAR_RE.test(rawTrackArtist);
    const seedDur = Number(bilingual.seedDuration) || 0;
    const trackDur = Number(track.duration) || 0;
    const durationVerifiedCjkArtist =
      isPureCjkTrackArtist &&
      Boolean(bilingual.bridgeArtist && !CJK_CHAR_RE.test(bilingual.bridgeArtist)) &&
      seedDur > 0 &&
      trackDur > 0 &&
      Math.abs(trackDur - seedDur) <= MAX_VERIFIED_DURATION_DRIFT_SEC;
    if (!artistMatchesTargetSet(rawTrackArtist, targetSet) && !durationVerifiedCjkArtist) return track;
    const bridgedArtist =
      bilingual.bridgeArtist && isPureCjkTrackArtist
        ? bilingual.bridgeArtist
        : track.artist;
    return { ...track, title: `${cleanTitle} - ${bilingual.latin}`, artist: bridgedArtist };
  });
}

export function matchesExactCjkArtist(rawArtist, targetCjkArtist) {
  const trackNorm = normalizeText(rawArtist);
  const targetNorm = normalizeText(targetCjkArtist);
  if (!trackNorm || !targetNorm || !CJK_CHAR_RE.test(rawArtist)) return false;
  if (trackNorm === targetNorm) return true;
  const trackCompact = trackNorm.replace(/\s+/g, "");
  const targetCompact = targetNorm.replace(/\s+/g, "");
  return Boolean(trackCompact && trackCompact === targetCompact);
}

export function matchesBridgedLatinTitle(rawTitle, titleNorm) {
  const nt = normalizeText(rawTitle);
  if (!nt || !titleNorm) return false;
  if (nt === titleNorm) return true;
  const targetTokens = tokenize(titleNorm);
  const trackTokens = tokenize(nt);
  if (!targetTokens.length || !trackTokens.length) return false;
  const trackSet = new Set(trackTokens);
  const hits = targetTokens.filter((t) => trackSet.has(t)).length;
  return hits === targetTokens.length;
}

export function applyCjkArtistBridge(tracks, bridge) {
  if (
    !bridge ||
    bridge.kind !== "artist" ||
    !bridge.artist ||
    !bridge.bridgeArtist ||
    !Array.isArray(tracks) ||
    tracks.length === 0
  ) {
    return tracks;
  }
  return tracks.map((track) => {
    const rawArtist = String(track.artist || "").trim();
    if (!matchesExactCjkArtist(rawArtist, bridge.artist)) return track;
    const rawTitle = String(track.title || "");
    const rawAlbum = String(track.album || "");
    if (HARD_PENALTY_TAG_REGEXES.some((re) => re.test(rawTitle) || re.test(rawAlbum))) {
      return track;
    }
    return { ...track, artist: bridge.bridgeArtist };
  });
}

function stripSingleArtistNorm(qNorm, qTokens, aNorm) {
  if (!qNorm || !aNorm || qNorm === aNorm) return "";
  if (qNorm.endsWith(` ${aNorm}`)) return qNorm.slice(0, -(aNorm.length + 1)).trim();
  if (qNorm.startsWith(`${aNorm} `)) return qNorm.slice(aNorm.length + 1).trim();
  const aTokens = aNorm.split(" ").filter(Boolean);
  if (aTokens.length && aTokens.every((t) => qTokens.includes(t))) {
    const aSet = new Set(aTokens);
    const rem = qTokens.filter((t) => !aSet.has(t)).join(" ").trim();
    if (rem) return rem;
  }
  const aCompact = aNorm.replace(/\s+/g, "");
  if (aCompact.length >= 4) {
    if (qTokens.includes(aCompact)) {
      const rem = qTokens.filter((t) => t !== aCompact).join(" ").trim();
      if (rem) return rem;
    }
    for (let i = 0; i < qTokens.length; i += 1) {
      let acc = "";
      for (let j = i; j < qTokens.length && acc.length < aCompact.length; j += 1) {
        acc += qTokens[j];
        if (acc === aCompact) {
          const rem = [...qTokens.slice(0, i), ...qTokens.slice(j + 1)].join(" ").trim();
          if (rem) return rem;
        }
      }
    }
  }
  return "";
}

function stripArtistFromQuery(query, artist) {
  const qNorm = normalizeText(query);
  const aNorm = normalizeText(artist);
  if (!qNorm || !aNorm || qNorm === aNorm) return "";
  const qTokens = qNorm.split(" ").filter(Boolean);
  const primArtist = primaryArtist(artist);
  const candidates = new Set([aNorm, stripLeadingThe(aNorm), primArtist, stripLeadingThe(primArtist)]);
  for (const candidate of candidates) {
    if (!candidate) continue;
    const stripped = stripSingleArtistNorm(qNorm, qTokens, candidate);
    if (stripped) return stripped;
  }
  return "";
}

function tokenListMatches(needleTokens, haystackTokens, haystackCompact) {
  const haySet = new Set(haystackTokens);
  let hits = 0;
  for (const t of needleTokens) {
    if (haySet.has(t) || (t.length >= 4 && haystackCompact.includes(t))) hits += 1;
  }
  return hits;
}

function foldRomajiLongVowels(compact) {
  return String(compact || "")
    .replace(/ou/g, "o")
    .replace(/oo/g, "o")
    .replace(/uu/g, "u");
}

function matchesLatinTitleTokens(latinTitle, normQuery, qTokens, queryArtist) {
  const titleNorm = normalizeText(latinTitle);
  if (!titleNorm) return false;
  const qTitleOnly = queryArtist ? stripArtistFromQuery(normQuery, queryArtist) : "";
  const targetTitleNorm = qTitleOnly || normQuery;
  const targetCompact = targetTitleNorm.replace(/\s+/g, "");
  const titleCompact = titleNorm.replace(/\s+/g, "");
  const foldedTarget = foldRomajiLongVowels(targetCompact);
  if (foldedTarget.length >= 5 && foldedTarget === foldRomajiLongVowels(titleCompact)) {
    return true;
  }

  const allNorm = normalizeText(`${latinTitle} ${queryArtist || ""}`);
  const allTokens = tokenize(allNorm);
  const allCompact = allNorm.replace(/\s+/g, "");
  const qHits = tokenListMatches(qTokens, allTokens, allCompact);
  if (qHits / qTokens.length < 0.75) return false;

  const targetTitleTokens = tokenize(targetTitleNorm);
  const titleTokens = tokenize(latinTitle);

  if (titleTokens.length === 0) {
    return targetTitleNorm.split(" ").includes(titleNorm);
  }
  if (targetTitleTokens.length === 0) {
    return titleNorm.split(" ").includes(targetTitleNorm);
  }
  const titleHits = tokenListMatches(titleTokens, targetTitleTokens, targetCompact);
  const queryTitleHits = tokenListMatches(targetTitleTokens, titleTokens, titleCompact);
  return titleHits / titleTokens.length >= 0.75 && queryTitleHits / targetTitleTokens.length >= 0.75;
}

function findCorroboratedLatinTitle(jaRows, enById, cjkCore, normQ, qTokens, matchArtist) {
  if (!Array.isArray(jaRows) || !cjkCore) return "";
  for (const sibJa of jaRows) {
    const sibJaBase = stripFeatSuffix(String(sibJa?.title || "").split(BRIDGE_FORBIDDEN_PUNCT_RE)[0]);
    if (!sibJaBase || normalizeCjkCore(sibJaBase) !== cjkCore) continue;
    const sibEn = enById.get(String(sibJa?.id));
    const sibEnRaw = String(sibEn?.title || "").trim();
    if (!sibEnRaw || !LATIN_CHAR_RE.test(sibEnRaw)) continue;
    const sibEnBase = stripFeatSuffix(sibEnRaw.split(BRIDGE_FORBIDDEN_PUNCT_RE)[0]);
    if (!sibEnBase || CJK_CHAR_RE.test(sibEnBase)) continue;
    if (matchesLatinTitleTokens(sibEnBase, normQ, qTokens, matchArtist)) {
      return sibEnBase;
    }
  }
  return "";
}

function hasCleanLatinMatchForArtist(rows, getTitle, getArtist, artist, strippedTokens, wantsVariant, sourceFilter = "") {
  if (!Array.isArray(rows) || !rows.length || !strippedTokens.length) return false;
  const targetSet = collectArtistVariants(artist);
  return rows.some((other) => {
    if (sourceFilter && other?._source && other._source !== sourceFilter) return false;
    const oTitle = String(getTitle(other) || "").trim();
    if (!oTitle || !LATIN_CHAR_RE.test(oTitle) || CJK_CHAR_RE.test(oTitle)) return false;
    if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(oTitle))) return false;
    if (!artistMatchesTargetSet(getArtist(other), targetSet)) return false;
    const oTokens = tokenize(oTitle);
    const oCompact = normalizeText(oTitle).replace(/\s+/g, "");
    return tokenListMatches(strippedTokens, oTokens, oCompact) === strippedTokens.length;
  });
}

function isArtistDiscographyDump(rows, targetRow, targetIdx, cjkCore, getTitle, getArtist, sourceFilter = "") {
  if (!Array.isArray(rows) || !rows.length || !targetRow || !cjkCore) return false;
  const targetArtistSet = collectArtistVariants(getArtist(targetRow));
  let sameSongHits = 0;
  const otherCjkCores = new Set();
  const otherLatinCores = new Set();
  const limit = Math.min(rows.length, 5);
  for (let idx = 0; idx < limit; idx += 1) {
    const other = rows[idx];
    if (sourceFilter && other?._source && other._source !== sourceFilter) continue;
    if (!artistMatchesTargetSet(getArtist(other), targetArtistSet)) continue;
    const otherBase = stripFeatSuffix(String(getTitle(other) || "").split(BRIDGE_FORBIDDEN_PUNCT_RE)[0]);
    const otherCore = normalizeCjkCore(otherBase);
    if (!otherBase) continue;
    if (idx < targetIdx && otherCore !== cjkCore) return true;
    if (otherCore === cjkCore) {
      sameSongHits += 1;
    } else if (CJK_CHAR_RE.test(otherBase) && otherCore) {
      otherCjkCores.add(otherCore);
    } else if (LATIN_CHAR_RE.test(otherBase) && otherCore) {
      otherLatinCores.add(otherCore);
    }
  }
  const otherTotal = otherCjkCores.size + otherLatinCores.size;
  return (
    (sameSongHits === 1 && (otherCjkCores.size >= 1 || otherLatinCores.size >= 2)) ||
    otherCjkCores.size > sameSongHits ||
    (otherLatinCores.size >= 2 && otherTotal > sameSongHits)
  );
}

export function extractCatalogCjkBridge(catalogRows, query) {
  const qTokens = tokenize(query);
  if (!Array.isArray(catalogRows) || !catalogRows.length || qTokens.length < 2 || CJK_CHAR_RE.test(query)) {
    return null;
  }
  const qLower = query.toLowerCase();
  const wantsVariant = PENALTY_TAG_REGEXES.some((re) => re.test(qLower));
  const row = catalogRows[0];
  const rawTitle = String(row?.title || "").trim();
  const rawArtist = String(row?.artist || "").trim();
  if (!rawTitle || !rawArtist) return null;
  if (!CJK_CHAR_RE.test(rawTitle) || LATIN_CHAR_RE.test(rawTitle) || BRIDGE_FORBIDDEN_PUNCT_RE.test(rawTitle)) {
    return null;
  }
  if (CJK_CHAR_RE.test(rawArtist)) return null;
  if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(rawTitle))) {
    return null;
  }
  const stripped = stripArtistFromQuery(query, rawArtist);
  if (!stripped || !LATIN_CHAR_RE.test(stripped) || CJK_CHAR_RE.test(stripped)) return null;
  if (
    hasCleanLatinMatchForArtist(
      catalogRows,
      (r) => r?.title,
      (r) => r?.artist,
      rawArtist,
      tokenize(stripped),
      wantsVariant,
      row?._source || "",
    )
  ) {
    return null;
  }
  const cjkCore = normalizeCjkCore(rawTitle);
  if (!cjkCore) return null;
  if (
    isArtistDiscographyDump(
      catalogRows,
      row,
      0,
      cjkCore,
      (r) => r?.title,
      (r) => r?.artist,
      row?._source || "",
    )
  ) {
    return null;
  }
  return {
    cjk: rawTitle,
    latin: stripped,
    cjkCore,
    artist: rawArtist,
    bridgeArtist: rawArtist,
    ...(Number(row?.duration) > 0 ? { seedDuration: Number(row.duration) } : {}),
  };
}

async function lookupDeezerCjkBridge(query, { ctx = null, env = null, edgeCacheEnabled = true } = {}) {
  const normQ = normalizeText(query);
  const qTokens = tokenize(query);
  if (!normQ || qTokens.length < 2 || CJK_CHAR_RE.test(query)) return { bridge: null, failed: false };

  let failed = false;
  const cacheKey = `deezer-cjk-bridge:v3:${encodeURIComponent(normQ)}`;
  const bridge = await cached(
    cacheKey,
    TTL_SEARCH_FRESH_MS,
    async () => {
      const base = getEnvUrl(env, "DEEZER_BASE", DEFAULT_DEEZER_BASE);
      const searchUrl = `${base}/search?q=${encodeURIComponent(query)}&limit=5`;
      consumeSubrequest(ctx, 2);
      const [jaRes, enRes] = await Promise.all([
        fetchJsonWithStatus(searchUrl, 1800, { "accept-language": "ja-JP,ja;q=0.9", "user-agent": BROWSER_UA }),
        fetchJsonWithStatus(searchUrl, 1800, { "accept-language": "en-US,en;q=0.9", "user-agent": BROWSER_UA }),
      ]);
      if (
        !jaRes.ok ||
        !enRes.ok ||
        jaRes.data?.error ||
        enRes.data?.error ||
        !Array.isArray(jaRes.data?.data) ||
        !Array.isArray(enRes.data?.data)
      ) {
        failed = true;
        return null;
      }
      const jaRows = jaRes.data.data;
      const enRows = enRes.data.data;
      if (!jaRows.length) return null;

      const enById = new Map();
      for (const row of enRows) {
        if (row?.id != null) enById.set(String(row.id), row);
      }

      const qLower = query.toLowerCase();
      const wantsVariant = PENALTY_TAG_REGEXES.some((re) => re.test(qLower));
      let artistBridgeFallback = null;

      for (let idx = 0; idx < jaRows.length; idx += 1) {
        const ja = jaRows[idx];
        const jaTitle = String(ja?.title || "").trim();
        const jaArtist = String(ja?.artist?.name || "").trim();
        const isrc = String(ja?.isrc || "").trim();
        if (!jaTitle || !jaArtist) continue;
        if (isrc && !EAST_ASIAN_ISRC_RE.test(isrc)) continue;
        if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(jaTitle))) continue;
        const cleanJaTitle = stripFeatSuffix(jaTitle);
        if (!cleanJaTitle || BRIDGE_FORBIDDEN_PUNCT_RE.test(cleanJaTitle)) continue;

        const en = enById.get(String(ja.id));
        const enTitle = String(en?.title || "").trim();
        const enArtist = String(en?.artist?.name || "").trim();

        if (enTitle && !wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(enTitle))) {
          continue;
        }

        if (CJK_CHAR_RE.test(cleanJaTitle) && !LATIN_CHAR_RE.test(cleanJaTitle)) {
          const cjkCore = normalizeCjkCore(cleanJaTitle);
          if (!cjkCore) continue;

          if (enTitle && LATIN_CHAR_RE.test(enTitle)) {
            const matchArtist = enArtist || jaArtist;
            const candidateLatin = CJK_CHAR_RE.test(enTitle)
              ? extractBilingualTitle(enTitle, matchArtist)?.latin || ""
              : stripFeatSuffix(enTitle);
            if (candidateLatin && matchesLatinTitleTokens(candidateLatin, normQ, qTokens, matchArtist)) {
              const qTitleOnly = !CJK_CHAR_RE.test(matchArtist) ? stripArtistFromQuery(query, matchArtist) : "";
              const candNorm = normalizeText(candidateLatin);
              const resolvedLatin =
                qTitleOnly &&
                candNorm !== qTitleOnly &&
                foldRomajiLongVowels(candNorm.replace(/\s+/g, "")) ===
                  foldRomajiLongVowels(qTitleOnly.replace(/\s+/g, ""))
                  ? qTitleOnly
                  : candidateLatin;
              return {
                cjk: cleanJaTitle,
                latin: resolvedLatin,
                cjkCore,
                artist: jaArtist,
                bridgeArtist: !CJK_CHAR_RE.test(jaArtist) ? jaArtist : enArtist || jaArtist,
              };
            }
            if (idx === 0 && !CJK_CHAR_RE.test(matchArtist)) {
              const stripped = stripArtistFromQuery(query, matchArtist);
              if (
                stripped &&
                LATIN_CHAR_RE.test(stripped) &&
                !CJK_CHAR_RE.test(stripped) &&
                !hasCleanLatinMatchForArtist(enRows, (r) => r?.title, (r) => r?.artist?.name, matchArtist, tokenize(stripped), wantsVariant) &&
                !hasCleanLatinMatchForArtist(jaRows, (r) => r?.title, (r) => r?.artist?.name, matchArtist, tokenize(stripped), wantsVariant) &&
                !isArtistDiscographyDump(jaRows, ja, idx, cjkCore, (r) => r?.title, (r) => r?.artist?.name)
              ) {
                const corroborated = findCorroboratedLatinTitle(jaRows, enById, cjkCore, normQ, qTokens, matchArtist);
                if (corroborated) {
                  return { cjk: cleanJaTitle, latin: corroborated, cjkCore, artist: jaArtist, bridgeArtist: matchArtist };
                }
              }
            }
            continue;
          }

          if (idx === 0 && !CJK_CHAR_RE.test(jaArtist)) {
            const stripped = stripArtistFromQuery(query, jaArtist);
            if (
              stripped &&
              LATIN_CHAR_RE.test(stripped) &&
              !CJK_CHAR_RE.test(stripped) &&
              !hasCleanLatinMatchForArtist(enRows, (r) => r?.title, (r) => r?.artist?.name, jaArtist, tokenize(stripped), wantsVariant) &&
              !hasCleanLatinMatchForArtist(jaRows, (r) => r?.title, (r) => r?.artist?.name, jaArtist, tokenize(stripped), wantsVariant) &&
              !isArtistDiscographyDump(jaRows, ja, idx, cjkCore, (r) => r?.title, (r) => r?.artist?.name)
            ) {
              return { cjk: cleanJaTitle, latin: stripped, cjkCore, artist: jaArtist, bridgeArtist: jaArtist };
            }
          }
          continue;
        }

        if (
          !artistBridgeFallback &&
          LATIN_CHAR_RE.test(jaTitle) &&
          !CJK_CHAR_RE.test(jaTitle) &&
          CJK_CHAR_RE.test(jaArtist) &&
          enArtist &&
          LATIN_CHAR_RE.test(enArtist) &&
          !CJK_CHAR_RE.test(enArtist)
        ) {
          const cleanLatinTitle =
            enTitle && LATIN_CHAR_RE.test(enTitle) && !CJK_CHAR_RE.test(enTitle) && !BRIDGE_FORBIDDEN_PUNCT_RE.test(enTitle)
              ? enTitle
              : jaTitle;
          if (
            stripArtistFromQuery(query, enArtist) &&
            matchesLatinTitleTokens(cleanLatinTitle, normQ, qTokens, enArtist)
          ) {
            artistBridgeFallback = {
              kind: "artist",
              cjk: cleanLatinTitle,
              latin: cleanLatinTitle,
              titleNorm: normalizeText(cleanLatinTitle),
              artist: jaArtist,
              bridgeArtist: enArtist,
            };
          }
        }
      }
      return artistBridgeFallback;
    },
    { ctx, edgeCacheEnabled, shouldCache: (v) => Boolean(v) },
  );
  return { bridge, failed };
}

async function lookupJapaneseBilingualBridge(query, { ctx = null, env = null, edgeCacheEnabled = true } = {}) {
  const normQ = normalizeText(query);
  const qTokens = tokenize(query);
  if (!normQ || qTokens.length < 2 || CJK_CHAR_RE.test(query)) return { bridge: null, failed: false };

  let failed = false;
  const cacheKey = `itunes-jp-bridge:v4:${encodeURIComponent(normQ)}`;
  const bridge = await cached(
    cacheKey,
    TTL_SEARCH_FRESH_MS,
    async () => {
      const base = getEnvUrl(env, "ITUNES_BASE", DEFAULT_ITUNES_BASE);
      const searchUrl = `${base}/search?term=${encodeURIComponent(query)}&entity=song&country=JP&lang=ja_jp&limit=5`;
      consumeSubrequest(ctx);
      const res = await fetchJsonWithStatus(searchUrl, 1800, { "user-agent": BROWSER_UA });
      if (!res.ok) {
        failed = true;
        return null;
      }
      const rows = Array.isArray(res.data?.results) ? res.data.results : [];
      if (!rows.length) return null;

      const qLower = query.toLowerCase();
      const wantsVariant = PENALTY_TAG_REGEXES.some((re) => re.test(qLower));
      const qCompact = normQ.replace(/\s+/g, "");
      let picked = null;
      let pickedIdx = -1;
      const artistCandidates = [];
      for (let idx = 0; idx < rows.length; idx += 1) {
        const row = rows[idx];
        const rawName = String(row?.trackName || "").trim();
        const rawArtist = String(row?.artistName || "").trim();
        if (!rawName || !rawArtist) {
          continue;
        }
        if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(rawName))) {
          continue;
        }
        const cleanName = stripFeatSuffix(rawName);
        if (!cleanName || BRIDGE_FORBIDDEN_PUNCT_RE.test(cleanName)) {
          continue;
        }
        if (!picked && CJK_CHAR_RE.test(cleanName) && !LATIN_CHAR_RE.test(cleanName)) {
          picked = row;
          pickedIdx = idx;
          continue;
        }
        if (
          artistCandidates.length < 2 &&
          LATIN_CHAR_RE.test(rawName) &&
          !CJK_CHAR_RE.test(rawName) &&
          CJK_CHAR_RE.test(rawArtist) &&
          row.trackId
        ) {
          const titleTokens = tokenize(rawName);
          const titleNorm = normalizeText(rawName);
          const overlapsQuery = titleTokens.length
            ? tokenListMatches(titleTokens, qTokens, qCompact) / titleTokens.length >= 0.75
            : Boolean(titleNorm) && normQ.split(" ").includes(titleNorm);
          if (overlapsQuery) {
            artistCandidates.push(row);
          }
        }
      }

      if (picked) {
        const jpTitle = stripFeatSuffix(picked.trackName);
        const jpArtist = String(picked.artistName).trim();
        const cjkCore = normalizeCjkCore(jpTitle);
        if (cjkCore) {
          const stripped = !CJK_CHAR_RE.test(jpArtist) ? stripArtistFromQuery(query, jpArtist) : "";
          if (stripped && LATIN_CHAR_RE.test(stripped) && !CJK_CHAR_RE.test(stripped)) {
            if (
              !hasCleanLatinMatchForArtist(rows, (r) => r?.trackName, (r) => r?.artistName, jpArtist, tokenize(stripped), wantsVariant) &&
              !isArtistDiscographyDump(rows, picked, pickedIdx, cjkCore, (r) => r?.trackName, (r) => r?.artistName)
            ) {
              return { cjk: jpTitle, latin: stripped, cjkCore, artist: jpArtist, bridgeArtist: jpArtist };
            }
          } else if (picked.trackId) {
            const usUrl = `${base}/lookup?id=${encodeURIComponent(String(picked.trackId))}&country=US`;
            consumeSubrequest(ctx);
            const usRes = await fetchJsonWithStatus(usUrl, 1500, { "user-agent": BROWSER_UA });
            if (!usRes.ok) {
              failed = true;
              return null;
            }
            const usRow = Array.isArray(usRes.data?.results) ? usRes.data.results[0] : null;
            const usTitle = String(usRow?.trackName || "").trim();
            const cleanUsTitle = stripFeatSuffix(usTitle);
            const usArtist = String(usRow?.artistName || "").trim();
            if (
              cleanUsTitle &&
              usArtist &&
              LATIN_CHAR_RE.test(cleanUsTitle) &&
              !CJK_CHAR_RE.test(cleanUsTitle) &&
              (wantsVariant || !PENALTY_TAG_REGEXES.some((re) => re.test(usTitle))) &&
              matchesLatinTitleTokens(cleanUsTitle, normQ, qTokens, usArtist)
            ) {
              return {
                cjk: jpTitle,
                latin: cleanUsTitle,
                cjkCore,
                artist: jpArtist,
                bridgeArtist: !CJK_CHAR_RE.test(jpArtist) ? jpArtist : usArtist,
              };
            }
          }
        }
      }

      for (const candidate of artistCandidates) {
        const jpTitle = String(candidate.trackName).trim();
        const jpArtist = String(candidate.artistName).trim();
        const usUrl = `${base}/lookup?id=${encodeURIComponent(String(candidate.trackId))}&country=US`;
        consumeSubrequest(ctx);
        const usRes = await fetchJsonWithStatus(usUrl, 1500, { "user-agent": BROWSER_UA });
        if (!usRes.ok) {
          failed = true;
          return null;
        }
        const usRow = Array.isArray(usRes.data?.results) ? usRes.data.results[0] : null;
        const usTitle = String(usRow?.trackName || "").trim();
        const usArtist = String(usRow?.artistName || "").trim();
        const cleanLatinTitle =
          usTitle && LATIN_CHAR_RE.test(usTitle) && !CJK_CHAR_RE.test(usTitle) && !BRIDGE_FORBIDDEN_PUNCT_RE.test(usTitle)
            ? usTitle
            : jpTitle;
        if (
          usArtist &&
          LATIN_CHAR_RE.test(usArtist) &&
          !CJK_CHAR_RE.test(usArtist) &&
          (wantsVariant || !PENALTY_TAG_REGEXES.some((re) => re.test(usTitle))) &&
          stripArtistFromQuery(query, usArtist) &&
          matchesLatinTitleTokens(cleanLatinTitle, normQ, qTokens, usArtist)
        ) {
          return {
            kind: "artist",
            cjk: cleanLatinTitle,
            latin: cleanLatinTitle,
            titleNorm: normalizeText(cleanLatinTitle),
            artist: jpArtist,
            bridgeArtist: usArtist,
          };
        }
      }
      return null;
    },
    { ctx, edgeCacheEnabled, shouldCache: (v) => Boolean(v) },
  );
  return { bridge, failed };
}

export async function lookupCrossScriptBridge(query, opts) {
  const deezerP = lookupDeezerCjkBridge(query, opts);
  const itunesP = lookupJapaneseBilingualBridge(query, opts);
  if (opts?.ctx && typeof opts.ctx.waitUntil === "function") {
    opts.ctx.waitUntil(Promise.allSettled([deezerP, itunesP]));
  }
  return new Promise((resolve) => {
    let pending = 2;
    let anyFailed = false;
    let settled = false;
    const onResult = (res) => {
      if (settled) return;
      if (res?.bridge) {
        settled = true;
        resolve({ bridge: res.bridge, failed: false });
        return;
      }
      if (res?.failed) anyFailed = true;
      pending -= 1;
      if (pending <= 0) {
        settled = true;
        resolve({ bridge: null, failed: anyFailed });
      }
    };
    deezerP.then(onResult, () => onResult({ bridge: null, failed: true }));
    itunesP.then(onResult, () => onResult({ bridge: null, failed: true }));
  });
}
