export const MANIFEST = {
  id: "dev.unknown2077.flac",
  name: "UNK77 Hi-Fi",
  version: "1.2.4",
  resources: ["search", "stream"],
  allowDownloads: 1,
  settings: [
    {
      key: "quality",
      default: "auto",
      options: [
        { value: "auto", label: "Auto (Recommended)" },
        { value: "lossless", label: "Lossless" },
        { value: "hires", label: "Hi-Res" },
        { value: "strict", label: "Strict (No Lossy)" },
      ],
    },
  ],
};
export const MANIFEST_ETAG = `"v${MANIFEST.version}"`;

export const DEFAULT_NETEASE_SEARCH_URL = "https://music.163.com/api/cloudsearch/pc";
export const DEFAULT_NETEASE_KXWA_BASE = "https://yy.kxwa.top/lx/api";
export const DEFAULT_NETEASE_BILEIZHEN_BASE = "https://api.bileizhen.top/api/netease";
export const DEFAULT_NETEASE_JFJT_BASE = "https://dm.jfjt.cc/Song_V1";
export const DEFAULT_NETEASE_QIJIEYA_BASE = "https://api.qijieya.cn/meting";
export const DEFAULT_GD_BASE = "https://music-api.gdstudio.xyz/api.php";
export const DEFAULT_KUWO_SEARCH_URL = "https://search.kuwo.cn/r.s";
export const DEFAULT_KUWO_HAITANGW_BASE = "https://musicapi.haitangw.net/music/kw.php";
export const DEFAULT_KUWO_HAITANGW_CC_BASE = "https://music.haitangw.cc/music/kw.php";
export const DEFAULT_KUWO_NXINXZ_BASE = "https://music.nxinxz.com/kw.php";
export const DEFAULT_KUGOU_SEARCH_URL = "https://mobiles.kugou.com/api/v3/search/song";
export const DEFAULT_ZDDYR_LX_BASE = "https://yy1.zddyr.top/lx/api";
export const DEFAULT_DEEZER_BASE = "https://api.deezer.com";
export const DEFAULT_ITUNES_BASE = "https://itunes.apple.com";
export const DEFAULT_BITCHORD_AUTH_ISSUER = "https://bitchord-auth.kushagrasingh.in";
export const DEFAULT_BITCHORD_AUTH_JWKS_URL = `${DEFAULT_BITCHORD_AUTH_ISSUER}/.well-known/jwks.json`;

export const DUMMY_AUDIO_HOST_RE = /(?:^|\.)(?:gitcode\.com|github\.com|githubusercontent\.com)$/i;
export const LX_MUSIC_UA = "lx-music";
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const GD_HEADERS = {
  "user-agent": BROWSER_UA,
  referer: "https://music.gdstudio.xyz/",
};
export const NETEASE_HEADERS = {
  "user-agent": BROWSER_UA,
  referer: "https://music.163.com/",
};

export const TTL_GD_URL_MS = 8 * 60 * 1000;
export const TTL_SEARCH_FRESH_MS = 10 * 60 * 1000;
export const TTL_SEARCH_STALE_MS = 60 * 60 * 1000;
export const TTL_EMPTY_SEARCH_MS = 60 * 1000;
export const TTL_BENCHMARK_EDGE_MS = 15 * 60 * 1000;
export const TTL_ACTIVE_BENCHMARK_MS = 30 * 1000;
export const CIRCUIT_OPEN_MS = 60 * 1000;
export const RATE_LIMIT_CIRCUIT_MS = 20 * 1000;
export const CIRCUIT_FAIL_THRESHOLD = 3;
export const MIRROR_FAIL_THRESHOLD = 2;
export const MIRROR_COOLDOWN_MS = 90 * 1000;
export const MIRROR_BROKEN_COOLDOWN_MS = 3 * 60 * 1000;
export const MIRROR_RATE_LIMIT_MS = 30 * 1000;
export const MIRROR_HEDGE_DELAY_MS = 450;
export const METRICS_PERSIST_THROTTLE_MS = 15 * 1000;

export const ENDPOINT_BROKEN_MSG_RE =
  /接口不存在|(?:endpoint|route|path|api|page)\s+not\s*found|^\s*(?:404\s+)?not\s*found\s*$|invalid\s*(?:endpoint|route|path)|deprecated|no\s*route|unauthorized|forbidden/i;

export const MAX_CACHE_ENTRIES = 500;
export const MAX_SUBREQUESTS_PER_INVOCATION = 44;
export const MAX_SEARCH_RESULTS = 12;
export const MAX_QUERY_LENGTH = 200;
export const MAX_TRACK_ID_LENGTH = 2048;
export const MAX_EMBEDDED_FALLBACKS = 4;
export const MAX_FALLBACK_DURATION_DRIFT_SEC = 3;
export const MAX_VERIFIED_DURATION_DRIFT_SEC = 5;
export const STREAM_TOTAL_BUDGET_MS = 22000;
export const STREAM_SOURCE_HEDGE_DELAY_MS = 1400;
export const DOLBY_ATMOS_WAIT_CAP_MS = 1400;
export const AUDIO_VIVID_PATH_RE = /\/jd-audio-vivid\//i;
export const MAX_KUWO_SEARCH_BYTES = 512 * 1024;
export const SLOW_SOURCE_GRACE_MS = 500;
export const HIRES_KBPS_THRESHOLD = 1600;
export const NETEASE_SQ_HIRES_KBPS = 1450;
export const KUWO_FF_HIRES_KBPS = 1500;
export const KUGOU_ATTR1_HIRES_24_MASK = 0x00030000;
export const KUGOU_ATTR1_HIRES_96_MASK = 0x10000000;
export const MIN_LOSSLESS_FLAC_KBPS = 550;
export const MIN_LOSSLESS_M4A_KBPS = 650;
export const MIN_HQ_LOSSY_KBPS = 256;

export const HQ_LOSSY_FORMAT_RE = /^(mp3|aac|m4a|mp4|opus|ogg)$/i;
export const SAFE_AUDIO_CT_RE = /^(?:audio\/|application\/octet-stream(?:\s*;|$))/i;

export const HARD_PENALTY_TAG_REGEXES = [
  ...[
    "instrumental",
    "off vocal",
    "off-vocal",
    "vocal off",
    "less vocal",
    "without vocal",
    "backing track",
    "minus one",
    "karaoke",
    "originally performed by",
    "in the style of",
    "made famous by",
    "tribute to",
  ].map((tag) => new RegExp(`\\b${tag.replace(/\s+/g, "\\s+")}\\b`, "i")),
  /(?:^|[^\p{L}\p{N}])inst\.?(?=$|[^\p{L}\p{N}])/iu,
  /(?:伴奏|纯音乐|无人声|消音|カラオケ|インスト(?:ゥ?ル?メンタル|(?=$|[^\p{Script=Katakana}ー]))|オフ[・\s]?[ボヴ]ーカル|ボーカルオフ|歌なし|ボーカルなし|翻自)/u,
];

export const SOFT_PENALTY_TAG_REGEXES = [
  ...[
    "acoustic",
    "unplugged",
    "remix",
    "rmix",
    "funkymix",
    "ultimix",
    "megamix",
    "drumless",
    "acapella",
    "a capella",
    "sped up",
    "slowed",
    "live",
    "in concert",
    "bootleg",
    "tv size",
    "tv-size",
    "anime size",
    "anime-size",
    "game size",
    "game-size",
  ].map((tag) => new RegExp(`\\b${tag.replace(/\s+/g, "\\s+")}\\b`, "i")),
  /\bx[-–—\s]?mix\b/i,
  /\b(?:select|mega|dj|club|extended)[-–—\s]+mix\b/i,
  /\bthe\s+first\s+take\b/i,
  /\b(?:a\s*capp?ella|[a-z]{2,}pella)\b/i,
  /\blo[-–—\s]?fi\b/i,
  /\bpiano\s+(?:cover|version|ver\.?)\b/i,
  /\bshort\s+ver(?:sion)?\b/i,
  /(?:アコースティック|リミックス|テレビサイズ|アニメサイズ|ゲームサイズ|ショート\s*(?:サイズ|バージョン|ver\.?)|TV版|动画版|DJ版|串烧|电音版)/iu,
];

export const PENALTY_TAG_REGEXES = [...HARD_PENALTY_TAG_REGEXES, ...SOFT_PENALTY_TAG_REGEXES];

export const TITLE_SEPARATOR_RE =
  /\s+[-–—|]\s+|(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[-–—|](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/u;
export const EDITION_SUFFIX_RE =
  /^(?:live|remaster(?:ed)?|deluxe|acoustic|demo|mono|stereo|instrumental|karaoke|radio\s+edit|edit|version|remix|mix|explicit|clean|\d{4})$/i;
export const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const LATIN_CHAR_RE = /[a-z]/i;
export const CJK_CORE_STRIP_RE = /[\s\p{P}・～〜ー\-]+/gu;
export const BRIDGE_FORBIDDEN_PUNCT_RE = /[(\[（【「『［《〈〔\-–—|]/;
export const EAST_ASIAN_ISRC_RE = /^(?:JP|CN|HK|TW|KR|TCJP)/i;
export const ARTIST_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "feat",
  "into",
  "over",
  "your",
  "this",
  "that",
  "you",
  "our",
]);
export const BILINGUAL_NON_TITLE_RE =
  /^(?:(?:off\s*-?\s*vocal|vocal\s*off|less\s*vocal|without\s*vocal|tv\s*-?\s*size|anime\s*-?\s*size|game\s*-?\s*size|short|full|inst\.?|instrumental|karaoke|live|remix|remaster(?:ed)?|acoustic|demo|cover|edit|radio\s*edit|version|mix|explicit|clean|official\s*(?:audio|video|mv)|mv|pv)(?:\s+(?:ver\.?|version|edit|mix|remaster(?:ed)?|\d{4}))*|\d{4}\s+remaster(?:ed)?)$/i;

export const KNOWN_SOURCES = ["gd", "kw", "kg"];

export const SEED_LATENCY_MS = {
  gd: 500,
  kw: 1100,
  kg: 1150,
};

export const STREAM_TIER_BIAS_MS = {
  gd: 200,
  kw: 700,
  kg: 780,
};

export const FAILURE_PENALTY_MS = 4500;
export const STREAM_FAILURE_PENALTY_MS = 6000;
export const MAX_PENALTY_MS = 24000;
export const BENCHMARK_SOURCES_EDGE_KEY = "metrics:sources:v3";
export const BENCHMARK_MIRRORS_EDGE_KEY = "metrics:mirrors:v3";
export const BENCHMARK_EDGE_KEY = BENCHMARK_SOURCES_EDGE_KEY;

export const MIRROR_CATALOG = {
  gd: [
    { name: "kxwa", seedMs: 420, biasMs: 0 },
    { name: "bileizhen", seedMs: 420, biasMs: 20 },
    { name: "gdstudio", seedMs: 520, biasMs: 260 },
    { name: "zddyr", seedMs: 660, biasMs: 140 },
    { name: "jfjt", seedMs: 800, biasMs: 220 },
    { name: "qijieya", seedMs: 1100, biasMs: 320 },
  ],
  kw: [
    { name: "kxwa", seedMs: 550, biasMs: 0 },
    { name: "haitangw", seedMs: 620, biasMs: 40 },
    { name: "zddyr", seedMs: 760, biasMs: 80 },
    { name: "haitangw-cc", seedMs: 840, biasMs: 110 },
    { name: "nxinxz", seedMs: 1150, biasMs: 160 },
  ],
  kg: [
    { name: "kxwa", seedMs: 550, biasMs: 0 },
    { name: "kxwa-backup", seedMs: 680, biasMs: 50 },
  ],
};

export const DIRECT_PROBE_VERSION = { gd: "v2", kw: "v2", kg: "v1" };

const CORS_BASE = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "content-length, content-range, accept-ranges, etag, www-authenticate",
};

export function withCors(extra = {}) {
  return { ...CORS_BASE, ...extra };
}

export function json(value, status = 200, cacheControl = "no-store", extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: withCors({
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      ...extraHeaders,
    }),
  });
}

export function emptyResponse(status, extraHeaders = {}) {
  return new Response(null, { status, headers: withCors(extraHeaders) });
}

export function consumeSubrequest(ctx, count = 1) {
  if (!ctx?.subrequests) return true;
  ctx.subrequests.used += count;
  return ctx.subrequests.used <= ctx.subrequests.limit;
}

export function remainingSubrequests(ctx) {
  if (!ctx?.subrequests) return MAX_SUBREQUESTS_PER_INVOCATION;
  return Math.max(0, ctx.subrequests.limit - ctx.subrequests.used);
}

export function logEvent(env, payload) {
  if (env?.ENABLE_LOGS === "0") return;
  if (typeof process !== "undefined" && env?.ENABLE_LOGS !== "1") return;
  try {
    console.log(JSON.stringify(payload));
  } catch {
    // ignore serialization failures
  }
}

export function raceWithTimeout(promise, ms, fallbackValue) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeout,
  ]);
}
