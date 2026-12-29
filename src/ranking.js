import {
  EDITION_SUFFIX_RE,
  HARD_PENALTY_TAG_REGEXES,
  HIRES_KBPS_THRESHOLD,
  MAX_EMBEDDED_FALLBACKS,
  MAX_FALLBACK_DURATION_DRIFT_SEC,
  MAX_SEARCH_RESULTS,
  MAX_TRACK_ID_LENGTH,
  PENALTY_TAG_REGEXES,
  SOFT_PENALTY_TAG_REGEXES,
  TITLE_SEPARATOR_RE,
} from "./config.js";
import { getSourceScore } from "./metrics.js";
import {
  decodeId,
  encodeId,
  extractLeakedPackagingAsides,
  isValidSourceRef,
  normalizeText,
  primaryArtist,
  stripPackagingAsides,
  tokenize,
} from "./utils.js";

const ARTIST_PART_SPLIT_RE = /\s*(?:,|&|\/|、|\b(?:and|feat\.?|ft\.?|featuring|with|x)\b)\s*/i;
const DOTTED_INITIALS_RE = /(?:^|[^\p{L}\p{N}])[\p{L}\p{N}](?:\.[\p{L}\p{N}])+\.?(?=$|[^\p{L}\p{N}])/u;

function trackHiResRank(track) {
  if (Number.isFinite(track?._hiresRank)) return track._hiresRank;
  if (track?.audioQuality === "HI_RES_LOSSLESS" || (Number(track?._kbps) || 0) >= HIRES_KBPS_THRESHOLD) {
    return 1;
  }
  return 0;
}

function trackCdKbps(track) {
  return Number(track?._cdKbps) || Number(track?._kbps) || Infinity;
}

function splitArtistParts(raw) {
  const parts = [];
  for (const part of String(raw || "").split(ARTIST_PART_SPLIT_RE)) {
    const norm = normalizeText(part);
    if (norm) parts.push(norm);
  }
  return parts;
}

function scoreArtistMatch(trackArtist, primTrackArtist, candidateArtist, rawTrackArtist = "") {
  const normArtist = normalizeText(candidateArtist);
  if (!normArtist || !trackArtist) return 0;
  const normCompact = normArtist.replace(/\s+/g, "");
  const trackCompact = trackArtist.replace(/\s+/g, "");
  const primCompact = primTrackArtist.replace(/\s+/g, "");
  if (
    trackArtist === normArtist ||
    primTrackArtist === normArtist ||
    (normCompact.length >= 4 && (trackCompact === normCompact || primCompact === normCompact))
  ) {
    return 40;
  }
  const candParts = splitArtistParts(candidateArtist);
  const trackParts = splitArtistParts(rawTrackArtist || trackArtist);
  if (candParts.length > 0 && trackParts.length > 0) {
    const trackSet = new Set(trackParts);
    const trackCompactSet = new Set(trackParts.map((p) => p.replace(/\s+/g, "")).filter((p) => p.length >= 4));
    const matched = candParts.filter((p) => {
      const pc = p.replace(/\s+/g, "");
      return trackSet.has(p) || (pc.length >= 4 && trackCompactSet.has(pc));
    }).length;
    if (matched === candParts.length && candParts.length === trackParts.length) {
      return 40;
    }
    if (matched === candParts.length) {
      return 36;
    }
    if (matched > 0) {
      return 28;
    }
  }
  if (
    trackArtist.includes(normArtist) ||
    normArtist.includes(trackArtist) ||
    (normCompact.length >= 4 && trackCompact.includes(normCompact))
  ) {
    return 28;
  }
  const aTokens = tokenize(normArtist);
  const hits = aTokens.filter((t) => trackArtist.includes(t) || (t.length >= 4 && trackCompact.includes(t))).length;
  return aTokens.length ? Math.round((hits / aTokens.length) * 20) : 0;
}

const CLEAN_ASIDE_RE = /\bclean\b/i;
const EXPLICIT_ASIDE_RE = /\bexplicit\b/i;
const RADIO_EDIT_ASIDE_RE = /\bradio\s+edit\b/i;

function hasAsideTag(rawTitle, baseTitle, re) {
  return re.test(String(rawTitle || "")) && !re.test(String(baseTitle || ""));
}

export function relevanceScore(track, targetTitle, targetArtist, rawQuery, altArtist = "") {
  const trackTitle = normalizeText(stripPackagingAsides(track.title));
  const trackArtist = normalizeText(track.artist);
  const trackAll = `${trackTitle} ${trackArtist}`.trim();
  const trackAllCompact = trackAll.replace(/\s+/g, "");

  let score = 0;

  if (targetTitle) {
    const normTitle = normalizeText(stripPackagingAsides(targetTitle));
    if (normTitle && trackTitle) {
      if (trackTitle === normTitle) score += 60;
      else if (trackTitle.includes(normTitle) || normTitle.includes(trackTitle)) score += 40;
      else {
        const qTokens = tokenize(normTitle);
        const hits = qTokens.filter((t) => trackTitle.includes(t)).length;
        if (qTokens.length) score += Math.round((hits / qTokens.length) * 30);
      }
    }
  }

  if (targetArtist || altArtist) {
    const primTrackArtist = primaryArtist(track.artist);
    const primaryScore = targetArtist ? scoreArtistMatch(trackArtist, primTrackArtist, targetArtist, track.artist) : 0;
    const altScore = altArtist ? scoreArtistMatch(trackArtist, primTrackArtist, altArtist, track.artist) : 0;
    score += Math.max(primaryScore, altScore);
  }

  if (!targetTitle && !targetArtist && rawQuery) {
    const normQuery = normalizeText(rawQuery);
    const normQueryCompact = normQuery.replace(/\s+/g, "");
    const qTokens = tokenize(rawQuery);
    if (qTokens.length && trackAll) {
      const hits = qTokens.filter((t) => trackAll.includes(t) || (t.length >= 4 && trackAllCompact.includes(t))).length;
      score += Math.round((hits / qTokens.length) * 70);
      const primTrackArtist = primaryArtist(track.artist);
      const exactArtistTitle =
        Boolean(trackTitle && primTrackArtist) &&
        (`${primTrackArtist} ${trackTitle}` === normQuery ||
          `${trackTitle} ${primTrackArtist}` === normQuery ||
          `${trackArtist} ${trackTitle}` === normQuery ||
          `${trackTitle} ${trackArtist}` === normQuery ||
          (normQueryCompact.length >= 6 &&
            (`${primTrackArtist}${trackTitle}`.replace(/\s+/g, "") === normQueryCompact ||
              `${trackTitle}${primTrackArtist}`.replace(/\s+/g, "") === normQueryCompact ||
              `${trackArtist}${trackTitle}`.replace(/\s+/g, "") === normQueryCompact ||
              `${trackTitle}${trackArtist}`.replace(/\s+/g, "") === normQueryCompact)));
      const titleSepParts = String(track.title || "").split(TITLE_SEPARATOR_RE);
      const hasExplicitArtistInTitle =
        titleSepParts.length >= 2 &&
        Boolean(primTrackArtist) &&
        trackTitle !== primTrackArtist &&
        titleSepParts.some((part, idx) => {
          const np = normalizeText(part);
          if (np !== primTrackArtist && (!trackArtist || np !== trackArtist)) return false;
          return titleSepParts.some((other, otherIdx) => {
            if (otherIdx === idx) return false;
            const no = normalizeText(other);
            return Boolean(no) && !EDITION_SUFFIX_RE.test(no);
          });
        });
      if (exactArtistTitle && !hasExplicitArtistInTitle) {
        score += 20;
      } else if (trackTitle && trackTitle === normQuery && !hasExplicitArtistInTitle) {
        score += 20;
      } else if (hasExplicitArtistInTitle) {
        score -= 10;
      }
    }
  }

  const qLower = `${rawQuery} | ${targetTitle}`.toLowerCase();
  const qArtistLower = `${qLower} | ${targetArtist || ""} | ${altArtist || ""}`.toLowerCase();
  const tLower = `${track.title || ""} | ${track.album || ""}`.toLowerCase();
  for (const re of HARD_PENALTY_TAG_REGEXES) {
    if (re.test(tLower) && !re.test(qLower)) {
      score -= 45;
    }
  }
  for (const re of SOFT_PENALTY_TAG_REGEXES) {
    if (re.test(tLower) && !re.test(qLower)) {
      score -= 22;
    }
  }
  if (/\bpiano\b/i.test(String(track.artist || "")) && !/\bpiano\b/i.test(qArtistLower)) {
    score -= 22;
  }
  if (/\blo[-–—\s]?fi\b/i.test(String(track.artist || "")) && !/\blo[-–—\s]?fi\b/i.test(qArtistLower)) {
    score -= 22;
  }
  if (hasAsideTag(track.title, trackTitle, CLEAN_ASIDE_RE) && !CLEAN_ASIDE_RE.test(qLower)) {
    score -= 4;
  }
  if (hasAsideTag(track.title, trackTitle, RADIO_EDIT_ASIDE_RE) && !RADIO_EDIT_ASIDE_RE.test(qLower)) {
    score -= 4;
  }

  return score;
}

export function rankAndFilterTracks(
  candidates,
  {
    q = "",
    title = "",
    artist = "",
    altArtist = "",
    preferFastCd = true,
    speedOf = getSourceScore,
  } = {},
) {
  const qLower = `${q} | ${title}`.toLowerCase();
  const qArtistLower = `${qLower} | ${artist} | ${altArtist}`.toLowerCase();
  const prepared = candidates.map((track) => {
    const normTitle = normalizeText(track.title);
    const baseTitle = normalizeText(stripPackagingAsides(track.title)) || normTitle;
    const primArtist = primaryArtist(track.artist);
    const tLower = `${track.title || ""} | ${track.album || ""}`.toLowerCase();
    const hasPenalty =
      PENALTY_TAG_REGEXES.some((re) => re.test(tLower) && !re.test(qLower)) ||
      (/\bpiano\b/i.test(String(track.artist || "")) && !/\bpiano\b/i.test(qArtistLower)) ||
      (/\blo[-–—\s]?fi\b/i.test(String(track.artist || "")) && !/\blo[-–—\s]?fi\b/i.test(qArtistLower));
    const isCleanAside = hasAsideTag(track.title, baseTitle, CLEAN_ASIDE_RE);
    const isExplicitAside = hasAsideTag(track.title, baseTitle, EXPLICIT_ASIDE_RE);
    return { track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside };
  });

  const artByKey = new Map();
  const durByKey = new Map();
  const rawDurationsByBase = new Map();
  const seenRawDurationRef = new Set();
  for (const pass of [false, true]) {
    for (const { track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside } of prepared) {
      if (!normTitle || hasPenalty !== pass) continue;
      const key = `${normTitle}|${primArtist}`;
      if (track.artworkURL && !artByKey.has(key)) artByKey.set(key, track.artworkURL);
      if (track.duration && !durByKey.has(key)) durByKey.set(key, track.duration);
      if (!hasPenalty && track.duration > 0) {
        const refKey = track.id ? `${track._source || ""}:${track.id}` : "";
        if (!refKey || !seenRawDurationRef.has(refKey)) {
          if (refKey) seenRawDurationRef.add(refKey);
          const baseKey = `${baseTitle}|${primArtist}`;
          const list = rawDurationsByBase.get(baseKey) ?? [];
          list.push({ duration: track.duration, clean: isCleanAside, explicit: isExplicitAside });
          rawDurationsByBase.set(baseKey, list);
        }
      }
    }
  }

  const deduped = new Map();
  let emptyTitleIdx = 0;
  for (const item of prepared) {
    const { track, normTitle, primArtist } = item;
    const keyBase = normTitle
      ? `${normTitle}|${primArtist}`
      : `__raw_${emptyTitleIdx++}|${track.id || ""}`;
    const effectiveDur = track.duration || (normTitle ? durByKey.get(keyBase) : 0) || 0;
    const durBucket = effectiveDur ? Math.round(effectiveDur / 2) : 0;
    const modeBucket = track._tier >= 6 ? "hq" : track.format === "flac" ? "flac" : "lossless";
    const key = `${track._source || ""}|${modeBucket}|${keyBase}|${durBucket}`;
    const existing = deduped.get(key);
    const trackHiRes = trackHiResRank(track);
    const existingHiRes = existing ? trackHiResRank(existing.track) : -1;
    const betterQuality =
      preferFastCd && track._tier < 6
        ? trackCdKbps(track) < trackCdKbps(existing?.track)
        : trackHiRes !== existingHiRes
          ? trackHiRes > existingHiRes
          : (track._kbps || 0) > (existing?.track._kbps || 0);
    if (
      !existing ||
      track._tier < existing.track._tier ||
      (track._tier === existing.track._tier && betterQuality)
    ) {
      deduped.set(key, item);
    }
  }

  const dedupedList = Array.from(deduped.values());
  const canonicalCombined = new Map();
  const sourcesBySong = new Map();
  const registerCombined = (combinedKey, artistKey) => {
    let set = canonicalCombined.get(combinedKey);
    if (!set) {
      set = new Set();
      canonicalCombined.set(combinedKey, set);
    }
    set.add(artistKey);
  };
  for (const { track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside } of dedupedList) {
    if (!normTitle) continue;
    const baseKey = `${baseTitle}|${primArtist}`;
    if (!hasPenalty && track._source) {
      const list = sourcesBySong.get(baseKey) ?? [];
      list.push({
        source: track._source,
        duration: track.duration || 0,
        clean: isCleanAside,
        explicit: isExplicitAside,
      });
      sourcesBySong.set(baseKey, list);
    }

    if (primArtist && normTitle !== primArtist) {
      registerCombined(`${primArtist} ${normTitle}`, primArtist);
      registerCombined(`${normTitle} ${primArtist}`, primArtist);
      const fullArtist = normalizeText(track.artist);
      if (fullArtist && fullArtist !== primArtist && fullArtist !== normTitle) {
        registerCombined(`${fullArtist} ${normTitle}`, primArtist);
        registerCombined(`${fullArtist} ${normTitle}`, fullArtist);
        registerCombined(`${normTitle} ${fullArtist}`, primArtist);
        registerCombined(`${normTitle} ${fullArtist}`, fullArtist);
      }
    }
  }

  const hasQueryFilter = Boolean(title || artist || tokenize(q).length);
  const scored = dedupedList
    .map(({ track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside }) => {
      const keyBase = normTitle ? `${normTitle}|${primArtist}` : "";
      const corrobKey = baseTitle ? `${baseTitle}|${primArtist}` : "";
      const artworkURL = track.artworkURL || (keyBase ? artByKey.get(keyBase) : undefined);
      const duration = track.duration || (keyBase ? durByKey.get(keyBase) : undefined);
      const rawDuration = track.duration || 0;
      let corroboratedSources = 1;
      let corroboratedDrift = Infinity;
      let corroboratedEntries = 1;
      const versionCompatible = (entry) =>
        !(isCleanAside && entry.explicit) && !(isExplicitAside && entry.clean);
      if (corrobKey && !hasPenalty) {
        const matchedSources = new Set(track._source ? [track._source] : []);
        for (const entry of sourcesBySong.get(corrobKey) ?? []) {
          if (!versionCompatible(entry)) continue;
          if (rawDuration > 0) {
            if (entry.duration > 0) {
              const drift = Math.abs(rawDuration - entry.duration);
              if (drift <= MAX_FALLBACK_DURATION_DRIFT_SEC) {
                matchedSources.add(entry.source);
                if (entry.source !== track._source && drift < corroboratedDrift) {
                  corroboratedDrift = drift;
                }
              }
            }
          } else {
            matchedSources.add(entry.source);
          }
        }
        corroboratedSources = Math.max(1, matchedSources.size);
        if (rawDuration > 0) {
          let entryHits = 0;
          for (const entry of rawDurationsByBase.get(corrobKey) ?? []) {
            if (!versionCompatible(entry)) continue;
            if (Math.abs(rawDuration - entry.duration) <= MAX_FALLBACK_DURATION_DRIFT_SEC) {
              entryHits += 1;
            }
          }
          corroboratedEntries = Math.max(1, entryHits);
        }
      }
      const siblingArtists = normTitle ? canonicalCombined.get(normTitle) : null;
      let isConcatenatedTitle = false;
      if (siblingArtists) {
        if (
          (primArtist && siblingArtists.has(primArtist)) ||
          (primArtist && normTitle === primArtist && corroboratedSources <= 1)
        ) {
          isConcatenatedTitle = true;
        } else {
          const sepParts = String(track.title || "").split(TITLE_SEPARATOR_RE);
          if (
            sepParts.length >= 2 &&
            sepParts.some((part) => siblingArtists.has(normalizeText(part)) || siblingArtists.has(primaryArtist(part)))
          ) {
            isConcatenatedTitle = true;
          }
        }
      }
      const rawRel = relevanceScore(track, title, artist, q, altArtist);
      const rel = isConcatenatedTitle && rawRel > 0 ? Math.max(1, rawRel - 25) : rawRel;
      const relBand = Math.floor(rel / 20);
      const speedMs = speedOf(track._source || "");
      const isNonFlac = track.format === "flac" ? 0 : 1;
      const isLossyFallback = track._tier >= 6 ? 1 : 0;
      const missingDuration = duration > 0 ? 0 : 1;
      const hiresRank = trackHiResRank(track);
      const enriched = {
        ...track,
        ...(artworkURL ? { artworkURL } : {}),
        ...(duration ? { duration } : {}),
      };
      return {
        track: enriched,
        normTitle,
        baseTitle,
        primArtist,
        hasPenalty,
        isCleanAside,
        isExplicitAside,
        rel,
        relBand,
        speedMs,
        corroboratedSources,
        corroboratedEntries,
        corroboratedDrift,
        isNonFlac,
        isLossyFallback,
        missingDuration,
        hiresRank,
      };
    })
    .filter(({ rel }) => {
      if (!hasQueryFilter) return true;
      return rel > 0;
    });

  scored.sort((a, b) => {
    if (a.relBand !== b.relBand) return b.relBand - a.relBand;
    if (a.isLossyFallback !== b.isLossyFallback) return a.isLossyFallback - b.isLossyFallback;
    if (a.isNonFlac !== b.isNonFlac) return a.isNonFlac - b.isNonFlac;
    if (a.missingDuration !== b.missingDuration) return a.missingDuration - b.missingDuration;
    if (!preferFastCd) {
      const aFineRel = Math.floor(a.rel / 10);
      const bFineRel = Math.floor(b.rel / 10);
      if (aFineRel !== bFineRel) return bFineRel - aFineRel;
      const aCorrob = a.corroboratedSources > 1 ? 1 : 0;
      const bCorrob = b.corroboratedSources > 1 ? 1 : 0;
      if (aCorrob !== bCorrob) return bCorrob - aCorrob;
      if (a.hiresRank !== b.hiresRank) return b.hiresRank - a.hiresRank;
    }
    if (a.speedMs !== b.speedMs) return a.speedMs - b.speedMs;
    if (a.corroboratedSources !== b.corroboratedSources) return b.corroboratedSources - a.corroboratedSources;
    if (a.track._tier !== b.track._tier) return a.track._tier - b.track._tier;
    if (b.rel !== a.rel) return b.rel - a.rel;
    if (a.corroboratedEntries !== b.corroboratedEntries) return b.corroboratedEntries - a.corroboratedEntries;
    if (preferFastCd && !a.isLossyFallback) {
      const aCd = trackCdKbps(a.track);
      const bCd = trackCdKbps(b.track);
      if (aCd !== bCd) return aCd - bCd;
    } else if ((b.track._kbps || 0) !== (a.track._kbps || 0)) {
      return (b.track._kbps || 0) - (a.track._kbps || 0);
    }
    if (a.corroboratedDrift !== b.corroboratedDrift) return a.corroboratedDrift - b.corroboratedDrift;
    return 0;
  });

  const fallbacksBySong = new Map();
  for (const { track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside } of scored) {
    if (!track.id || !baseTitle) continue;
    const dec = decodeId(track.id);
    if (!isValidSourceRef(dec)) continue;
    const songKey = `${baseTitle}|${primArtist}`;
    const list = fallbacksBySong.get(songKey) ?? [];
    list.push({
      ref: {
        s: dec.s,
        i: dec.i,
        ...(dec.d ? { d: dec.d } : {}),
      },
      duration: track.duration || dec.d || 0,
      normTitle,
      hasPenalty,
      clean: isCleanAside,
      explicit: isExplicitAside,
    });
    fallbacksBySong.set(songKey, list);
  }

  const plainRequestedArtist =
    artist && !artist.includes(".") ? { raw: artist.trim(), norm: normalizeText(artist) } : null;
  const strippedTargetTitle = title ? stripPackagingAsides(title) : "";
  const strippedTargetNorm = strippedTargetTitle ? normalizeText(strippedTargetTitle) : "";
  const { asides: leakedPackagingAsides, leakedWords: leakedPackagingWords } = title
    ? extractLeakedPackagingAsides(title)
    : { asides: [], leakedWords: [] };

  return scored
    .slice(0, MAX_SEARCH_RESULTS)
    .map(({ track, normTitle, baseTitle, primArtist, hasPenalty, isCleanAside, isExplicitAside }) => {
      const { _source, _tier, _kbps, _cdKbps, _hiresRank, ...wireTrack } = track;
      if (
        plainRequestedArtist &&
        wireTrack.artist &&
        DOTTED_INITIALS_RE.test(wireTrack.artist) &&
        normalizeText(wireTrack.artist) === plainRequestedArtist.norm
      ) {
        wireTrack.artist = plainRequestedArtist.raw;
      }
      if (
        leakedPackagingAsides.length > 0 &&
        !hasPenalty &&
        strippedTargetNorm &&
        normTitle === strippedTargetNorm &&
        wireTrack.title
      ) {
        const artistOk =
          !artist ||
          scoreArtistMatch(
            normalizeText(wireTrack.artist),
            primaryArtist(wireTrack.artist),
            artist,
            wireTrack.artist,
          ) >= 28;
        const trackHasLeakedAside =
          /[(\[（【][^()\[\]（）【】]*[)\]）】]/.test(wireTrack.title) &&
          leakedPackagingWords.every((word) => new RegExp(`\\b${word}\\b`, "i").test(wireTrack.title));
        const trackHasBareLeakedWord = leakedPackagingWords.some((word) =>
          new RegExp(`\\b${word}\\b`, "i").test(stripPackagingAsides(wireTrack.title)),
        );
        if (artistOk && !trackHasLeakedAside && !trackHasBareLeakedWord) {
          wireTrack.title = `${wireTrack.title} ${leakedPackagingAsides.join(" ")}`;
        }
      }
      if (wireTrack.id && baseTitle) {
        const dec = decodeId(wireTrack.id);
        if (isValidSourceRef(dec)) {
          const src = dec.s;
          const songKey = `${baseTitle}|${primArtist}`;
          const trackDur = wireTrack.duration || dec.d || 0;
          const seenSrc = new Set([src]);
          const seenRef = new Set([`${src}:${dec.i}`]);
          const alts = [];
          const rawCands = fallbacksBySong.get(songKey) ?? [];
          const cands = [...rawCands].sort((a, b) => {
            const aPen = a.hasPenalty ? 1 : 0;
            const bPen = b.hasPenalty ? 1 : 0;
            if (aPen !== bPen) return aPen - bPen;
            const aExact = a.normTitle === normTitle ? 0 : 1;
            const bExact = b.normTitle === normTitle ? 0 : 1;
            if (aExact !== bExact) return aExact - bExact;
            if (trackDur > 0) {
              const aHasDur = a.duration > 0 ? 0 : 1;
              const bHasDur = b.duration > 0 ? 0 : 1;
              return aHasDur - bHasDur;
            }
            return 0;
          });
          const tryAdd = (cand, requireNewSource) => {
            const candSrc = cand.ref.s;
            const refKey = `${candSrc}:${cand.ref.i}`;
            if (seenRef.has(refKey)) return;
            if (requireNewSource && seenSrc.has(candSrc)) return;
            if (!hasPenalty && cand.hasPenalty) return;
            if ((isCleanAside && cand.explicit) || (isExplicitAside && cand.clean)) return;
            if (trackDur > 0 && cand.duration > 0 && Math.abs(trackDur - cand.duration) > MAX_FALLBACK_DURATION_DRIFT_SEC) {
              return;
            }
          const candidateAlts = [...alts, cand.ref];
          if (encodeId({ ...dec, fb: candidateAlts }).length > MAX_TRACK_ID_LENGTH) {
            return;
          }
          seenSrc.add(candSrc);
          seenRef.add(refKey);
          alts.push(cand.ref);
        };
        for (const cand of cands) {
          tryAdd(cand, true);
          if (alts.length >= MAX_EMBEDDED_FALLBACKS) break;
        }
        if (alts.length < MAX_EMBEDDED_FALLBACKS) {
          for (const cand of cands) {
            tryAdd(cand, false);
            if (alts.length >= MAX_EMBEDDED_FALLBACKS) break;
          }
        }
        if (alts.length > 0) {
          wireTrack.id = encodeId({ ...dec, fb: alts });
        }
      }
    }
    return wireTrack;
  });
}
