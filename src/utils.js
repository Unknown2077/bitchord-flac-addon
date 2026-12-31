import {
  CJK_CHAR_RE,
  CJK_CORE_STRIP_RE,
  DEFAULT_GD_BASE,
  DEFAULT_KUGOU_SEARCH_URL,
  DEFAULT_KUWO_HAITANGW_BASE,
  DEFAULT_KUWO_HAITANGW_CC_BASE,
  DEFAULT_KUWO_NXINXZ_BASE,
  DEFAULT_KUWO_SEARCH_URL,
  DEFAULT_NETEASE_BILEIZHEN_BASE,
  DEFAULT_NETEASE_JFJT_BASE,
  DEFAULT_NETEASE_KXWA_BASE,
  DEFAULT_NETEASE_QIJIEYA_BASE,
  DEFAULT_NETEASE_SEARCH_URL,
  DEFAULT_ZDDYR_LX_BASE,
  DUMMY_AUDIO_HOST_RE,
  MAX_TRACK_ID_LENGTH,
  PENALTY_TAG_REGEXES,
} from "./config.js";

function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(b64 + "===".slice((b64.length + 3) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodeId(payload) {
  return toBase64Url(JSON.stringify(payload));
}

export function decodeId(id) {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_TRACK_ID_LENGTH) return null;
  try {
    const value = JSON.parse(fromBase64Url(id));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function isSafeUpstreamUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        a >= 224 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
      ) {
        return false;
      }
    }
    if (host.includes(":")) {
      if (
        host === "::1" ||
        host === "::" ||
        host.startsWith("fc") ||
        host.startsWith("fd") ||
        /^fe[89ab]/i.test(host) ||
        /^fe[c-f]/i.test(host) ||
        host.startsWith("ff") ||
        host.startsWith("64:ff9b:") ||
        host.startsWith("2002:") ||
        host.startsWith("100::") ||
        host.startsWith("::ffff:") ||
        /^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(host)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

export function isSafeSegmentId(id, maxLen = 256) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= maxLen &&
    id !== "." &&
    id !== ".." &&
    !id.includes("/") &&
    !id.includes("\\")
  );
}

export function isValidSourceRef(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return false;
  if (!isSafeSegmentId(ref.i, 256)) return false;
  if (ref.d !== undefined) {
    if (typeof ref.d !== "number" || !Number.isInteger(ref.d) || ref.d < 1 || ref.d > 86400) {
      return false;
    }
  }
  return ref.s === "gd" || ref.s === "kw" || ref.s === "kg";
}

export function parseQualityMode(param, tier = "") {
  const v = String(param || "").trim().toLowerCase();
  if (v === "strict") return { preferFastCd: false, strictOnly: true };
  if (v === "hires") return { preferFastCd: false, strictOnly: false };
  if (v === "lossless") return { preferFastCd: true, strictOnly: false };
  const t = String(tier || "").trim().toLowerCase();
  if (/hi[-_ ]?res/.test(t)) return { preferFastCd: false, strictOnly: false };
  return { preferFastCd: true, strictOnly: false };
}

export function parseAtmosMode(param) {
  const v = String(param || "").trim().toLowerCase();
  return v === "auto" || v === "1" || v === "true" || v === "dolby" || v === "atmos";
}

export function durationSeconds(value, { isMs = null } = {}) {
  const n = Number(value) || 0;
  if (n <= 0) return 0;
  if (isMs === true) return Math.round(n / 1000);
  if (isMs === false) return Math.round(n);
  return n > 10000 ? Math.round(n / 1000) : Math.round(n);
}

export function estimateKbps(sizeBytes, durationSec) {
  const size = Number(sizeBytes) || 0;
  const dur = Number(durationSec) || 0;
  if (size <= 0 || dur <= 0) return 0;
  return Math.round((size * 8) / dur / 1000);
}

export function parseBitrateKbps(rawBr) {
  const brMatch = /^\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(String(rawBr ?? ""));
  const rawNum = brMatch ? Number(brMatch[1]) : 0;
  if (!Number.isFinite(rawNum) || rawNum <= 0) return 0;
  return rawNum > 10000 ? Math.round(rawNum / 1000) : Math.round(rawNum);
}

const PACKAGING_ASIDE_RE =
  /\b(?:ncs|official|video|audio|lyric(?:s|al)?|hd|hq|4k|release|visualizer|mv|soundtrack|motion\s+picture|original\s+score|ost|explicit|clean|remaster(?:ed)?|deluxe|expanded|anniversary|bonus|(?:album|single|original|radio|studio|standard|full|movie|film)\s+version|radio\s+edit)\b|^\s*(?:from|feat\.?|ft\.?|featuring|with)\b/i;

const ASIDE_KEEP_VARIANT_RE = /\b(?:cover|tribute|demo|mix|edit|extended|dub|nightcore|reverb|lofi|orchestral|symphonic)\b/i;

const CLIENT_VERSION_LEAK_RE = /\b(?:version|edit|part|pt)\b/gi;

const CLIENT_NEUTRAL_SEGMENTS = new Set([
  "albumversion",
  "originalversion",
  "originalmix",
  "singleversion",
  "radioversion",
  "radioedit",
  "stereoversion",
  "monoversion",
  "studioversion",
  "fullversion",
  "standardversion",
  "explicitversion",
  "deluxeversion",
  "originaltrack",
]);

function isStrippablePackagingAside(content) {
  if (!content) return true;
  if (PENALTY_TAG_REGEXES.some((re) => re.test(content))) return false;
  if (CJK_CHAR_RE.test(content) && !PACKAGING_ASIDE_RE.test(content)) return false;
  if (!PACKAGING_ASIDE_RE.test(content)) return false;
  if (/\bradio\s+edit\b/i.test(content)) return true;
  if (ASIDE_KEEP_VARIANT_RE.test(content) && !/^\s*(?:from|feat\.?|ft\.?|featuring|with)\b/i.test(content)) {
    return false;
  }
  return true;
}

export function stripPackagingAsides(raw) {
  const str = String(raw || "");
  if (!str) return "";
  const stripped = str
    .replace(/[(\[（【]([^()\[\]（）【】]+)[)\]）】]/g, (match, inner) =>
      isStrippablePackagingAside(inner.trim()) ? " " : match,
    )
    .replace(/\s+(?:[-–—]\s*)?explicit(?:\s+version)?(?=\s|$)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || str.trim();
}

export function extractLeakedPackagingAsides(rawTitle) {
  const str = String(rawTitle || "");
  if (!str) return { asides: [], leakedWords: [] };
  const asides = [];
  const leakedWords = new Set();
  const re = /[(\[（【]([^()\[\]（）【】]+)[)\]）】]/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    const content = match[1].trim();
    if (!content || !isStrippablePackagingAside(content)) continue;
    const compact = content.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (CLIENT_NEUTRAL_SEGMENTS.has(compact)) continue;
    const leaks = content.match(CLIENT_VERSION_LEAK_RE);
    if (!leaks || leaks.length === 0) continue;
    asides.push(match[0].trim());
    for (const word of leaks) leakedWords.add(word.toLowerCase());
  }
  return { asides, leakedWords: Array.from(leakedWords) };
}

export function stripLeakedPackagingWords(query, title, artist = "") {
  const baseQuery = String(query || "").trim();
  if (!baseQuery || !title) return baseQuery;
  const { leakedWords } = extractLeakedPackagingAsides(title);
  if (leakedWords.length === 0) return baseQuery;
  const keepText = `${stripPackagingAsides(title)} ${artist}`.toLowerCase();
  const toStrip = leakedWords.filter((word) => !new RegExp(`\\b${word}\\b`, "i").test(keepText));
  if (toStrip.length === 0) return baseQuery;
  const cleaned = baseQuery
    .replace(new RegExp(`\\b(?:${toStrip.join("|")})\\b`, "gi"), " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || baseQuery;
}

export function foldLatinDiacritics(raw) {
  return String(raw || "")
    .replace(/[\u00C0-\u024F\u1E00-\u1EFF]/g, (ch) =>
      ch.normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
    )
    .replace(/(?<=[A-Za-z])[\u0300-\u036f]+/g, "");
}

export function cleanSearchQuery(raw) {
  const cleaned = stripPackagingAsides(raw)
    .replace(/\s+[-–—|]\s+/g, " ")
    .replace(/\s+&\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || String(raw || "").trim();
}

export function cleanTrackTitle(raw) {
  const cleaned = String(raw || "")
    .replace(/\.(flac|m4a|wav|aiff|alac|mp3)$/i, "")
    .replace(/^\s*\d{1,3}\s*[-.)]\s*/, "")
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || String(raw || "").trim();
}

export function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/\\+u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number(dec);
      return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
    })
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\((?:feat\.?|ft\.?|with)\b[^)]*\)/gi, " ")
    .replace(/\[(?:feat\.?|ft\.?|with)\b[^\]]*\]/gi, " ")
    .replace(/\b(feat\.?|ft\.?|official|audio|video|remaster(?:ed)?|deluxe|version)\b/g, " ")
    .replace(
      /(^|[^\p{L}\p{N}])([\p{L}\p{N}](?:\.[\p{L}\p{N}])+\.?)(?=$|[^\p{L}\p{N}])/gu,
      (_, pre, abbr) => `${pre}${abbr.replace(/\./g, "")}`,
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function primaryArtist(artist) {
  return normalizeText(
    String(artist || "").split(/,|&|\b(?:feat\.?|ft\.?|and|x)\b/i)[0] || artist,
  );
}

export function tokenize(text) {
  const norm = normalizeText(text);
  return norm ? norm.split(" ").filter((w) => w.length > 1) : [];
}

export function normalizeCjkCore(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(CJK_CORE_STRIP_RE, "")
    .trim();
}

export function stripLeadingThe(text) {
  return String(text || "")
    .replace(/^the\s+/i, "")
    .trim();
}

export function collectArtistVariants(rawArtist) {
  const variants = new Set();
  const compact = new Set();
  const add = (val) => {
    const n = normalizeText(val);
    if (!n) return;
    variants.add(n);
    const noThe = stripLeadingThe(n);
    if (noThe) variants.add(noThe);
    const comp = n.replace(/\s+/g, "");
    if (comp.length >= 4) compact.add(comp);
    const compNoThe = noThe.replace(/\s+/g, "");
    if (compNoThe.length >= 4) compact.add(compNoThe);
  };
  const str = String(rawArtist || "");
  add(str);
  add(primaryArtist(str));
  for (const part of str.split(/,|&|\b(?:feat\.?|ft\.?|and|x)\b/i)) {
    add(part);
  }
  return { variants, compact };
}

export function artistMatchesTargetSet(trackArtist, targetSet) {
  if (!targetSet.variants.size) return true;
  const tv = collectArtistVariants(trackArtist);
  for (const v of tv.variants) {
    if (targetSet.variants.has(v)) return true;
  }
  for (const c of tv.compact) {
    if (targetSet.compact.has(c)) return true;
  }
  const trackNorm = normalizeText(trackArtist);
  if (trackNorm && trackNorm.length >= 3) {
    for (const targetNorm of targetSet.variants) {
      if (targetNorm.length >= 3 && (trackNorm.includes(targetNorm) || targetNorm.includes(trackNorm))) {
        return true;
      }
    }
  }
  return false;
}

export function getEnvUrl(env, key, fallback = "") {
  const raw = env && typeof env[key] === "string" ? env[key].trim().replace(/\/+$/, "") : "";
  if (raw && isSafeUpstreamUrl(raw)) return raw;
  return fallback;
}

export function getGdBase(env) {
  return getEnvUrl(env, "GD_BASE", DEFAULT_GD_BASE);
}

export function getNeteaseSearchUrl(env) {
  return getEnvUrl(env, "NETEASE_SEARCH_URL", DEFAULT_NETEASE_SEARCH_URL);
}

export function getNeteaseKxwaBase(env) {
  return getEnvUrl(env, "NETEASE_KXWA_BASE", DEFAULT_NETEASE_KXWA_BASE);
}

export function getNeteaseZddyrBase(env) {
  return getEnvUrl(env, "NETEASE_ZDDYR_BASE", DEFAULT_ZDDYR_LX_BASE);
}

export function getNeteaseBileizhenBase(env) {
  return getEnvUrl(env, "NETEASE_BILEIZHEN_BASE", DEFAULT_NETEASE_BILEIZHEN_BASE);
}

export function getNeteaseJfjtBase(env) {
  return getEnvUrl(env, "NETEASE_JFJT_BASE", DEFAULT_NETEASE_JFJT_BASE);
}

export function getNeteaseQijieyaBase(env) {
  return getEnvUrl(env, "NETEASE_QIJIEYA_BASE", DEFAULT_NETEASE_QIJIEYA_BASE);
}

export function getKuwoSearchUrl(env) {
  return getEnvUrl(env, "KUWO_SEARCH_URL", DEFAULT_KUWO_SEARCH_URL);
}

export function getKuwoHaitangwBase(env) {
  return getEnvUrl(env, "KUWO_HAITANGW_BASE", DEFAULT_KUWO_HAITANGW_BASE);
}

export function getKuwoHaitangwCcBase(env) {
  return getEnvUrl(env, "KUWO_HAITANGW_CC_BASE", DEFAULT_KUWO_HAITANGW_CC_BASE);
}

export function getKuwoZddyrBase(env) {
  return getEnvUrl(env, "KUWO_ZDDYR_BASE", DEFAULT_ZDDYR_LX_BASE);
}

export function getKuwoNxinxzBase(env) {
  return getEnvUrl(env, "KUWO_NXINXZ_BASE", DEFAULT_KUWO_NXINXZ_BASE);
}

export function getKugouSearchUrl(env) {
  return getEnvUrl(env, "KUGOU_SEARCH_URL", DEFAULT_KUGOU_SEARCH_URL);
}

export function getKugouKxwaBase(env) {
  return getEnvUrl(env, "KUGOU_KXWA_BASE", getNeteaseKxwaBase(env));
}

export function getKugouBackupBase(env) {
  return getEnvUrl(env, "KUGOU_BACKUP_KXWA_BASE", DEFAULT_ZDDYR_LX_BASE);
}

export function normalizeAudioHref(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const upgraded = trimmed.replace(/^http:\/\//i, "https://");
  if (!isSafeUpstreamUrl(upgraded)) return "";
  try {
    const host = new URL(upgraded).hostname.replace(/\.+$/, "");
    if (DUMMY_AUDIO_HOST_RE.test(host)) return "";
  } catch {
    return "";
  }
  return upgraded;
}

export function isCleanUnencryptedAudio(data, href) {
  if (!href) return false;
  const encFlag = String(data?.encrypted ?? "").trim().toLowerCase();
  if (data?.encrypted === true || data?.encrypted === 1 || encFlag === "1" || encFlag === "true") return false;
  if (String(data?.ekey || "").trim().length > 0) return false;
  if (/^(?:mflac\w*|kwm|ncm|qmc\w*|mgg\w*|kgm\w*|vpr)$/i.test(String(data?.format || "").trim())) return false;
  if (/\.(?:kwm|mflac\w*|ncm|qmc\w*|mgg\w*|kgm\w*|vpr)(\?|$)/i.test(href)) return false;
  if (/\/kwdec\.php(?:\?|$)/i.test(href)) return false;
  return true;
}

export function isLosslessAudioUrl(href) {
  return /\.(flac|alac|wav|aiff)(\?|$)/i.test(String(href || ""));
}

export function isExplicitLossyUrl(href) {
  return /\.(mp3|m4a|aac|ogg|opus)(\?|$)/i.test(String(href || ""));
}

export function probeUrlFingerprint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`.slice(0, 180);
  } catch {
    return String(rawUrl || "").slice(0, 120);
  }
}

export async function safeList(load) {
  try {
    return await load();
  } catch {
    return [];
  }
}
