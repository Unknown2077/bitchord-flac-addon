import {
  BROWSER_UA,
  DIRECT_PROBE_VERSION,
  HIRES_KBPS_THRESHOLD,
  MAX_VERIFIED_DURATION_DRIFT_SEC,
  MIN_HQ_LOSSY_KBPS,
  MIN_LOSSLESS_M4A_KBPS,
  SAFE_AUDIO_CT_RE,
  TTL_GD_URL_MS,
  consumeSubrequest,
  json,
} from "./config.js";
import { cached, deleteEdgeCache, deleteL1, directDocCacheKey } from "./cache.js";
import { recordSourceLatency } from "./metrics.js";
import { readCappedBytes, safeFetch } from "./net.js";
import { estimateKbps, isSafeUpstreamUrl, probeUrlFingerprint } from "./utils.js";

function qualityLabel(info, fallback = "Lossless · FLAC") {
  const codec = String(info.codec || "").toLowerCase();
  if (codec === "eac3-joc" || info.audioMode === "DOLBY_ATMOS") {
    return "Dolby Atmos";
  }
  if (codec === "aac" || codec === "mp3" || codec === "opus" || codec === "ogg") {
    const label = codec.toUpperCase();
    return info.bitrate ? `High · ${info.bitrate} kbps ${label}` : `High · ${label}`;
  }
  const codecName =
    codec === "alac" ? "ALAC" : codec === "wav" ? "WAV" : codec === "aiff" ? "AIFF" : "FLAC";
  if (info.sampleRate && info.bitDepth) {
    const tier = info.bitDepth >= 24 || info.sampleRate > 48000 ? "Hi-Res Lossless" : "Lossless";
    const khz = Number((info.sampleRate / 1000).toFixed(1));
    return `${tier} · ${info.bitDepth}-bit / ${khz} kHz ${codecName}`;
  }
  if (info.isHiRes || (info.bitrate && info.bitrate >= HIRES_KBPS_THRESHOLD)) {
    return `Hi-Res Lossless · ${codecName}`;
  }
  return fallback;
}

function getId3v2Offset(bytes) {
  if (!bytes || bytes.length < 10) return 0;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const tagSize =
    ((bytes[6] & 0x7f) << 21) |
    ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) |
    (bytes[9] & 0x7f);
  const footer = bytes[5] & 0x10 ? 10 : 0;
  return 10 + tagSize + footer;
}

export function parseFlacHeader(bytes, totalBytes = 0, fallbackDurationSec = 0) {
  if (!bytes || bytes.length < 22) return null;
  const offset = getId3v2Offset(bytes);
  if (offset + 22 > bytes.length) return null;
  if (
    bytes[offset] !== 0x66 ||
    bytes[offset + 1] !== 0x4c ||
    bytes[offset + 2] !== 0x61 ||
    bytes[offset + 3] !== 0x43
  ) {
    return null;
  }
  if ((bytes[offset + 4] & 0x7f) !== 0) return null;

  const sampleRate = (bytes[offset + 18] << 12) | (bytes[offset + 19] << 4) | (bytes[offset + 20] >> 4);
  const channels = ((bytes[offset + 20] >> 1) & 0x07) + 1;
  const bitDepth = (((bytes[offset + 20] & 0x01) << 4) | (bytes[offset + 21] >> 4)) + 1;

  if (!sampleRate || sampleRate > 655350 || bitDepth < 4 || bitDepth > 32) {
    return null;
  }

  let durationSec = fallbackDurationSec;
  let actualDurationSec;
  if (bytes.length >= offset + 26) {
    const totalSamples =
      (bytes[offset + 21] & 0x0f) * 4294967296 +
      (((bytes[offset + 22] << 24) >>> 0) +
        (bytes[offset + 23] << 16) +
        (bytes[offset + 24] << 8) +
        bytes[offset + 25]);
    if (totalSamples > 0) {
      durationSec = totalSamples / sampleRate;
      actualDurationSec = Math.round(durationSec);
    }
  }

  const bitrate = estimateKbps(totalBytes, durationSec) || undefined;
  return {
    codec: "flac",
    container: "flac",
    mimeType: "audio/flac",
    sampleRate,
    bitDepth,
    channels,
    bitrate,
    ...(actualDurationSec ? { durationSec: actualDurationSec } : {}),
    isHiRes: bitDepth >= 24 || sampleRate > 48000,
    isLossless: true,
  };
}

function readU32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

function findFourCCIndex(bytes, fourcc, start = 0) {
  const c0 = fourcc.charCodeAt(0);
  const c1 = fourcc.charCodeAt(1);
  const c2 = fourcc.charCodeAt(2);
  const c3 = fourcc.charCodeAt(3);
  for (let i = Math.max(0, start); i <= bytes.length - 4; i += 1) {
    if (
      bytes[i] === c0 &&
      bytes[i + 1] === c1 &&
      bytes[i + 2] === c2 &&
      bytes[i + 3] === c3
    ) {
      return i;
    }
  }
  return -1;
}

function hasFourCC(bytes, fourcc) {
  return findFourCCIndex(bytes, fourcc) !== -1;
}

export function isMp4Header(bytes) {
  return Boolean(
    bytes &&
      bytes.length >= 12 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70,
  );
}

export function detectMp4Codec(bytes) {
  if (!bytes || bytes.length < 8) return null;
  if (hasFourCC(bytes, "av3a")) return "audio-vivid";
  if (hasFourCC(bytes, "ec-3") || hasFourCC(bytes, "dec3") || hasFourCC(bytes, "ac-4")) {
    return "eac3-joc";
  }
  if (hasFourCC(bytes, "alac")) return "alac";
  if (hasFourCC(bytes, "fLaC")) return "flac";
  if (hasFourCC(bytes, "mp4a") || hasFourCC(bytes, "Opus")) return "lossy";
  return null;
}

function parseMp4MvhdDuration(bytes) {
  let idx = findFourCCIndex(bytes, "mvhd", 4);
  while (idx !== -1) {
    const boxStart = idx - 4;
    const boxSize = readU32BE(bytes, boxStart);
    if (
      boxSize >= 28 &&
      boxStart + boxSize <= bytes.length &&
      bytes[boxStart + 9] === 0 &&
      bytes[boxStart + 10] === 0 &&
      bytes[boxStart + 11] === 0
    ) {
      const version = bytes[boxStart + 8];
      if (version === 0) {
        const timescale = readU32BE(bytes, boxStart + 20);
        const duration = readU32BE(bytes, boxStart + 24);
        if (timescale > 0 && duration > 0 && duration !== 0xffffffff) {
          const sec = Math.round(duration / timescale);
          if (sec > 0 && sec <= 86400) return sec;
        }
      } else if (version === 1 && boxSize >= 40) {
        const timescale = readU32BE(bytes, boxStart + 28);
        const durHi = readU32BE(bytes, boxStart + 32);
        const durLo = readU32BE(bytes, boxStart + 36);
        const isUnknown = durHi === 0xffffffff && durLo === 0xffffffff;
        const duration = durHi * 4294967296 + durLo;
        if (!isUnknown && timescale > 0 && duration > 0) {
          const sec = Math.round(duration / timescale);
          if (sec > 0 && sec <= 86400) return sec;
        }
      }
    }
    idx = findFourCCIndex(bytes, "mvhd", idx + 4);
  }
  return 0;
}

// Parse ISO MP4 EC3SpecificBox ('dec3', ETSI TS 102 366 Annex F) and require the Dolby Atmos JOC extension flag.
export function parseMp4DolbyAtmos(
  bytes,
  totalBytes = 0,
  fallbackDurationSec = 0,
  { requireFtyp = true, headDurationSec = 0 } = {},
) {
  if (!bytes || bytes.length < 18) return null;
  if (requireFtyp && !isMp4Header(bytes)) return null;
  if (hasFourCC(bytes, "av3a") || !hasFourCC(bytes, "ec-3")) return null;

  let idx = findFourCCIndex(bytes, "dec3", 4);
  while (idx !== -1) {
    const boxStart = idx - 4;
    const boxSize = readU32BE(bytes, boxStart);
    const boxEnd = boxStart + boxSize;
    if (boxSize >= 15 && boxEnd <= bytes.length) {
      let pos = boxStart + 8;
      const dataRateKbps = ((bytes[pos] << 8) | bytes[pos + 1]) >>> 3;
      const numIndSub = (bytes[pos + 1] & 0x07) + 1;
      pos += 2;

      let sampleRate = 48000;
      let validSubs = true;
      for (let s = 0; s < numIndSub; s += 1) {
        if (pos + 3 > boxEnd) {
          validSubs = false;
          break;
        }
        if (s === 0) {
          const fscod = (bytes[pos] >> 6) & 0x03;
          const bsid = (bytes[pos] >> 1) & 0x1f;
          if (bsid !== 16) {
            validSubs = false;
            break;
          }
          sampleRate = fscod === 0 ? 48000 : fscod === 1 ? 44100 : fscod === 2 ? 32000 : 48000;
        }
        const numDepSub = (bytes[pos + 2] >> 1) & 0x0f;
        pos += 3;
        if (numDepSub > 0) {
          if (pos + 1 > boxEnd) {
            validSubs = false;
            break;
          }
          pos += 1;
        }
      }

      // Extension bytes (reserved 7 bits = 0, bit 0 flag_ec3_extension_type_a = 1, complexity_index_type_a > 0) confirm JOC Atmos.
      if (validSubs && pos + 2 <= boxEnd && (bytes[pos] & 0xfe) === 0 && (bytes[pos] & 0x01) === 1 && bytes[pos + 1] > 0) {
        const actualDurationSec = parseMp4MvhdDuration(bytes) || headDurationSec;
        const durationSec = actualDurationSec || fallbackDurationSec;
        const bitrate = dataRateKbps || estimateKbps(totalBytes, durationSec) || 768;
        return {
          codec: "eac3-joc",
          container: "mp4",
          mimeType: "audio/mp4",
          audioMode: "DOLBY_ATMOS",
          audioModes: ["DOLBY_ATMOS"],
          sampleRate,
          channels: 6,
          bitrate,
          ...(actualDurationSec ? { durationSec: actualDurationSec } : {}),
          isHiRes: false,
          isLossless: false,
        };
      }
    }
    idx = findFourCCIndex(bytes, "dec3", idx + 4);
  }
  return null;
}

function parseContentRangeHeader(header) {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? 0 : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, total: Number.isFinite(total) ? total : 0 };
}

function parseTotalLength(contentRange, contentLength) {
  const parsed = parseContentRangeHeader(contentRange);
  if (parsed && parsed.total > 0) return parsed.total;
  const len = Number(contentLength);
  return Number.isFinite(len) && len > 0 ? len : 0;
}

function combinedSignal(timeoutMs, parentSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, parentSignal]);
  }
  return parentSignal.aborted ? parentSignal : timeoutSignal;
}

export async function probeMedia(
  mediaUrl,
  { timeoutMs = 3500, durationSec = 0, rangeBytes = 4095, allowDolbyAtmos = false, signal = null, ctx = null } = {},
) {
  const t0 = Date.now();
  if (signal?.aborted) return { status: "aborted", ms: 0 };
  if (!isSafeUpstreamUrl(mediaUrl)) {
    return { status: "error", ms: 0 };
  }
  try {
    const res = await safeFetch(mediaUrl, {
      headers: { range: `bytes=0-${rangeBytes}`, "user-agent": BROWSER_UA },
      signal: combinedSignal(timeoutMs, signal),
    });

    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { status: "rate_limited", ms: Date.now() - t0 };
    }
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      return { status: "not_found", ms: Date.now() - t0 };
    }
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return { status: "error", ms: Date.now() - t0 };
    }

    const totalBytes = parseTotalLength(
      res.headers.get("content-range"),
      res.headers.get("content-length"),
    );
    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    const cap = rangeBytes + 1;
    const bytes = await readCappedBytes(res, cap);

    let ms = Date.now() - t0;
    if (!allowDolbyAtmos) {
      let flac = parseFlacHeader(bytes, totalBytes, durationSec);
      if (flac) return { status: "ok", info: flac, totalBytes, ms };

      const id3Offset = getId3v2Offset(bytes);
      if (id3Offset > 0 && id3Offset + 26 > bytes.length && (totalBytes === 0 || id3Offset + 22 <= totalBytes)) {
        try {
          consumeSubrequest(ctx);
          const flacRes = await safeFetch(mediaUrl, {
            headers: { range: `bytes=${id3Offset}-${id3Offset + 25}`, "user-agent": BROWSER_UA },
            signal: combinedSignal(Math.min(timeoutMs, 2200), signal),
          });
          if (flacRes.status === 429) {
            await flacRes.body?.cancel().catch(() => {});
            return { status: "rate_limited", ms: Date.now() - t0 };
          }
          if (flacRes.status === 206) {
            const flacBytes = await readCappedBytes(flacRes, 26);
            ms = Date.now() - t0;
            flac = parseFlacHeader(flacBytes, totalBytes, durationSec);
            if (flac) return { status: "ok", info: flac, totalBytes, ms };
          } else {
            await flacRes.body?.cancel().catch(() => {});
            return { status: "error", ms: Date.now() - t0 };
          }
        } catch {
          return { status: signal?.aborted ? "aborted" : "error", ms: Date.now() - t0 };
        }
      }
    }

    const kbps = estimateKbps(totalBytes, durationSec);

    if (isMp4Header(bytes) || contentType.includes("mp4") || contentType.includes("m4a")) {
      if (allowDolbyAtmos) {
        const atmosInfo = parseMp4DolbyAtmos(bytes, totalBytes, durationSec);
        if (atmosInfo) {
          return { status: "ok", info: atmosInfo, totalBytes, ms };
        }
        if (!hasFourCC(bytes, "av3a") && !hasFourCC(bytes, "dec3") && isMp4Header(bytes) && totalBytes > cap) {
          try {
            const tailCap = 32768;
            const tailStart = Math.max(0, totalBytes - tailCap);
            const headDurationSec = parseMp4MvhdDuration(bytes);
            consumeSubrequest(ctx);
            const tailRes = await safeFetch(mediaUrl, {
              headers: { range: `bytes=${tailStart}-${totalBytes - 1}`, "user-agent": BROWSER_UA },
              signal: combinedSignal(Math.min(timeoutMs, 2200), signal),
            });
            if (tailRes.status === 429) {
              await tailRes.body?.cancel().catch(() => {});
              return { status: "rate_limited", ms: Date.now() - t0 };
            }
            if (tailRes.status === 206 || tailRes.status === 200) {
              const tailBytes = await readCappedBytes(tailRes, tailCap);
              const tailAtmos = parseMp4DolbyAtmos(tailBytes, totalBytes, durationSec, {
                requireFtyp: false,
                headDurationSec,
              });
              if (tailAtmos) {
                return { status: "ok", info: tailAtmos, totalBytes, ms: Date.now() - t0 };
              }
            } else {
              await tailRes.body?.cancel().catch(() => {});
              return { status: "error", ms: Date.now() - t0 };
            }
          } catch {
            return { status: signal?.aborted ? "aborted" : "error", ms: Date.now() - t0 };
          }
        }
        return { status: "mp4_lossy", totalBytes, ms };
      }
      const classifyMp4 = (codec) => {
        if (codec === "alac" || codec === "flac") {
          return {
            status: "ok",
            totalBytes,
            ms,
            info: {
              codec,
              container: "mp4",
              mimeType: "audio/mp4",
              bitrate: kbps || undefined,
              isHiRes: Boolean(kbps && kbps >= HIRES_KBPS_THRESHOLD),
              isLossless: true,
            },
          };
        }
        if (codec === "lossy" || codec === "eac3-joc" || codec === "audio-vivid") {
          if (codec === "lossy" && kbps >= MIN_HQ_LOSSY_KBPS) {
            return {
              status: "hq_lossy",
              totalBytes,
              ms,
              info: {
                codec: "aac",
                container: "mp4",
                mimeType: "audio/mp4",
                bitrate: kbps,
                isLossless: false,
              },
            };
          }
          return { status: "mp4_lossy", totalBytes, ms };
        }
        return null;
      };

      const headVerdict = classifyMp4(detectMp4Codec(bytes));
      if (headVerdict) return headVerdict;

      if (totalBytes > cap) {
        try {
          const tailCap = 32768;
          const tailStart = Math.max(0, totalBytes - tailCap);
          consumeSubrequest(ctx);
          const tailRes = await safeFetch(mediaUrl, {
            headers: { range: `bytes=${tailStart}-${totalBytes - 1}`, "user-agent": BROWSER_UA },
            signal: combinedSignal(Math.min(timeoutMs, 2200), signal),
          });
          if (tailRes.status === 429) {
            await tailRes.body?.cancel().catch(() => {});
            return { status: "rate_limited", ms: Date.now() - t0 };
          }
          if (tailRes.status === 206 || tailRes.status === 200) {
            const tailBytes = await readCappedBytes(tailRes, tailCap);
            const tailVerdict = classifyMp4(detectMp4Codec(tailBytes));
            if (tailVerdict) return tailVerdict;
          } else {
            await tailRes.body?.cancel().catch(() => {});
            return { status: "error", ms: Date.now() - t0 };
          }
        } catch {
          return { status: signal?.aborted ? "aborted" : "error", ms: Date.now() - t0 };
        }
      }

      if (kbps >= MIN_HQ_LOSSY_KBPS && kbps < MIN_LOSSLESS_M4A_KBPS) {
        return {
          status: "hq_lossy",
          totalBytes,
          ms,
          info: {
            codec: "aac",
            container: "mp4",
            mimeType: "audio/mp4",
            bitrate: kbps,
            isLossless: false,
          },
        };
      }

      return { status: "mp4_lossy", totalBytes, ms };
    }

    return { status: "lossy", totalBytes, ms };
  } catch {
    return { status: signal?.aborted ? "aborted" : "error", ms: Date.now() - t0 };
  }
}

function normalizeAudioMime(rawMime, codec = "flac") {
  const m = typeof rawMime === "string" ? rawMime.trim().toLowerCase() : "";
  if (m === "audio/x-flac") return "audio/flac";
  if (m && SAFE_AUDIO_CT_RE.test(m)) return rawMime.trim();
  const c = String(codec || "").toLowerCase();
  if (c === "alac" || c === "aac" || c === "m4a" || c === "mp4" || c === "eac3-joc") return "audio/mp4";
  if (c === "mp3") return "audio/mpeg";
  if (c === "ogg") return "audio/ogg";
  if (c === "opus") return "audio/opus";
  if (c === "wav") return "audio/wav";
  if (c === "aiff") return "audio/aiff";
  return "audio/flac";
}

export function streamResponse(url, info) {
  const codec = info.codec || "flac";
  const isLossless = Boolean(info.isLossless) || /^(flac|alac|wav|aiff)$/i.test(codec);
  const rawBr = Number(info.bitrate) || 0;
  // BitChord normalizes bitrate > 3000 as bps (/1000). Always emit bps so Hi-Res (>3000 kbps) is never misread.
  const bitrateBps = rawBr > 0 ? (rawBr > 100000 ? Math.round(rawBr) : Math.round(rawBr * 1000)) : undefined;
  const audioMode = info.audioMode || "STEREO";
  const audioModes = Array.isArray(info.audioModes) && info.audioModes.length > 0 ? info.audioModes : [audioMode];
  return json({
    url,
    codec,
    container: info.container || "flac",
    manifest: "none",
    mimeType: normalizeAudioMime(info.mimeType, codec),
    audioMode,
    audioModes,
    isLossless,
    encrypted: false,
    quality: qualityLabel(info),
    sampleRate: info.sampleRate,
    bitDepth: info.bitDepth,
    channels: info.channels,
    bitrate: bitrateBps,
  });
}

function recordProbeTelemetry(source, probed, ctx) {
  if (!probed?.ms) return;
  if (probed.status === "ok" || probed.status === "hq_lossy") {
    recordSourceLatency(source, probed.ms, true, 200, ctx, "stream");
  } else if (probed.status === "error" || probed.status === "rate_limited") {
    recordSourceLatency(source, probed.ms, false, probed.status === "rate_limited" ? 429 : 0, ctx, "stream");
  }
}

export function evictDirectDocCache(source, rawId, preferFastCd, edgeCacheEnabled, ctx) {
  const streamKey = directDocCacheKey(source, rawId, preferFastCd);
  deleteL1(streamKey);
  if (edgeCacheEnabled) deleteEdgeCache(streamKey, ctx);
}

export async function probeDolbyTrack(
  rawId,
  mediaHref,
  { timeoutMs = 2000, durationSec = 0, ctx, edgeCacheEnabled = true, signal = null },
) {
  if (signal?.aborted) return { status: "aborted", ms: 0 };
  const fp = encodeURIComponent(probeUrlFingerprint(mediaHref));
  return cached(
    `probe:gd:dolby:v1:${encodeURIComponent(rawId)}:${fp}`,
    TTL_GD_URL_MS,
    async () => {
      consumeSubrequest(ctx);
      return probeMedia(mediaHref, { timeoutMs, durationSec, rangeBytes: 4095, allowDolbyAtmos: true, signal, ctx });
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (r) => r?.status === "ok" || r?.status === "mp4_lossy" || r?.status === "lossy",
    },
  );
}

export async function probeDirectTrack(
  source,
  rawId,
  mediaHref,
  { preferFastCd, timeoutMs, ctx, edgeCacheEnabled = true, signal = null },
) {
  if (signal?.aborted) return { status: "aborted", ms: 0 };
  const version = DIRECT_PROBE_VERSION[source] || "v1";
  const fp = encodeURIComponent(probeUrlFingerprint(mediaHref));
  const mode = preferFastCd ? "cd" : "hr";
  const probed = await cached(
    `probe:${source}:${version}:${mode}:${encodeURIComponent(rawId)}:${fp}`,
    TTL_GD_URL_MS,
    async () => {
      consumeSubrequest(ctx);
      const res = await probeMedia(mediaHref, { timeoutMs, rangeBytes: 1023, signal, ctx });
      recordProbeTelemetry(source, res, ctx);
      return res;
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (r) =>
        r?.status === "ok" || r?.status === "lossy" || r?.status === "mp4_lossy" || r?.status === "hq_lossy",
    },
  );
  if (
    probed?.status === "not_found" ||
    probed?.status === "lossy" ||
    probed?.status === "mp4_lossy" ||
    probed?.status === "hq_lossy"
  ) {
    evictDirectDocCache(source, rawId, preferFastCd, edgeCacheEnabled, ctx);
  }
  return probed;
}

export function isProbedDurationMismatch(expectedSec, info) {
  const actualSec = Number(info?.durationSec) || 0;
  if (!expectedSec || expectedSec < 15 || !actualSec) return false;
  return Math.abs(actualSec - expectedSec) > MAX_VERIFIED_DURATION_DRIFT_SEC;
}

export function buildProbedFlacResult(
  probed,
  mediaHref,
  { checkDur, strictOnly, fallbackBitrate = 0, allowUnverifiedFlac = false, unverifiedHiRes = false } = {},
) {
  if (probed?.status === "ok") {
    if (isProbedDurationMismatch(checkDur, probed.info)) return null;
    const isStrictFlac = probed.info.codec === "flac" && probed.info.container === "flac";
    if (strictOnly && !isStrictFlac) return null;
    return {
      rank: isStrictFlac ? 1 : 2,
      isHiRes: Boolean(probed.info.isHiRes),
      response: streamResponse(mediaHref, {
        ...probed.info,
        bitrate: probed.info.bitrate || fallbackBitrate || undefined,
      }),
    };
  }
  if (
    probed?.status === "lossy" ||
    probed?.status === "mp4_lossy" ||
    probed?.status === "hq_lossy" ||
    probed?.status === "not_found" ||
    strictOnly ||
    !allowUnverifiedFlac
  ) {
    return null;
  }
  return {
    rank: 3,
    isHiRes: Boolean(unverifiedHiRes),
    response: streamResponse(mediaHref, {
      codec: "flac",
      container: "flac",
      mimeType: "audio/flac",
      ...(fallbackBitrate ? { bitrate: fallbackBitrate } : {}),
      isLossless: true,
      ...(unverifiedHiRes ? { isHiRes: true } : {}),
    }),
  };
}
