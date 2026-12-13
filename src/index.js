// BitChord addon: Speed-Benchmarked Lossless FLAC Aggregator (v1.1.5)
// - Pure Lossless FLAC priority (strict mode guarantees verified .flac container)
// - Best-playable multi-source failover across 6 sources (gd -> kw -> kg -> ia -> optional mono -> optional pm)
// - Half-open circuit breakers + strict Cloudflare Workers IoContext isolation
// - Chunk-by-chunk backpressure /play/pm/{id} proxy with single-stream workers.dev fast path,
//   FixedLengthStream, Content-Range reconciliation, and windowed 1.28 Mbps watchdog
// Protocol: https://bitchord.kushagrasingh.in/docs

const MANIFEST = {
  id: "dev.unknown2077.flac",
  name: "Lossless FLAC",
  version: "1.1.5",
  resources: ["search", "stream"],
  allowDownloads: 1,
  settings: [
    {
      key: "quality",
      default: "auto",
      options: [
        { value: "auto", label: "Auto (Follow BitChord Quality)" },
        { value: "lossless", label: "Fast 16-bit FLAC (HQ Fallback)" },
        { value: "hires", label: "Hi-Res 24-bit FLAC (HQ Fallback)" },
        { value: "strict", label: "Strict FLAC Only" },
      ],
    },
  ],
};
const MANIFEST_ETAG = `"v${MANIFEST.version}"`;

const DEFAULT_NETEASE_SEARCH_URL = "https://music.163.com/api/cloudsearch/pc";
const DEFAULT_NETEASE_KXWA_BASE = "https://yy.kxwa.top/lx/api";
const DEFAULT_NETEASE_BILEIZHEN_BASE = "https://api.bileizhen.top/api/netease";
const DEFAULT_NETEASE_JFJT_BASE = "https://dm.jfjt.cc/Song_V1";
const DEFAULT_NETEASE_QIJIEYA_BASE = "https://api.qijieya.cn/meting";
const DEFAULT_GD_BASE = "https://music-api.gdstudio.xyz/api.php";
const DEFAULT_KUWO_SEARCH_URL = "https://search.kuwo.cn/r.s";
const DEFAULT_KUWO_HAITANGW_BASE = "https://musicapi.haitangw.net/music/kw.php";
const DEFAULT_KUWO_NXINXZ_BASE = "https://music.nxinxz.com/kw.php";
const DEFAULT_KUGOU_SEARCH_URL = "https://mobiles.kugou.com/api/v3/search/song";
const DEFAULT_ARCHIVE_BASE = "https://archive.org";
const DEFAULT_DEEZER_BASE = "https://api.deezer.com";
const DEFAULT_ITUNES_BASE = "https://itunes.apple.com";
const DUMMY_AUDIO_HOST_RE = /(?:^|\.)(?:gitcode\.com|github\.com|githubusercontent\.com)$/i;
const LX_MUSIC_UA = "lx-music";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GD_HEADERS = {
  "user-agent": BROWSER_UA,
  referer: "https://music.gdstudio.xyz/",
};
const NETEASE_HEADERS = {
  "user-agent": BROWSER_UA,
  referer: "https://music.163.com/",
};

const TTL_STREAM_URL_MS = 3 * 60 * 1000;
const TTL_GD_URL_MS = 8 * 60 * 1000;
const TTL_SEARCH_FRESH_MS = 10 * 60 * 1000;
const TTL_SEARCH_STALE_MS = 60 * 60 * 1000;
const TTL_EMPTY_SEARCH_MS = 60 * 1000;
const TTL_MEDIA_PROBE_MS = 6 * 60 * 60 * 1000;
const TTL_AUDIO_CHUNK_SEC = 6 * 60 * 60;
const TTL_BENCHMARK_EDGE_MS = 5 * 60 * 1000;
const TTL_ACTIVE_BENCHMARK_MS = 30 * 1000;
const BAD_HOST_COOLDOWN_MS = 90 * 1000;
const CIRCUIT_OPEN_MS = 60 * 1000;
const RATE_LIMIT_CIRCUIT_MS = 20 * 1000;
const CIRCUIT_FAIL_THRESHOLD = 3;
const MIRROR_FAIL_THRESHOLD = 2;
const MIRROR_COOLDOWN_MS = 90 * 1000;
const MIRROR_BROKEN_COOLDOWN_MS = 3 * 60 * 1000;
const MIRROR_RATE_LIMIT_MS = 30 * 1000;
const MIRROR_HEDGE_DELAY_MS = 450;
const METRICS_PERSIST_THROTTLE_MS = 15 * 1000;
const ENDPOINT_BROKEN_MSG_RE =
  /接口不存在|(?:endpoint|route|path|api|page)\s+not\s*found|^\s*(?:404\s+)?not\s*found\s*$|invalid\s*(?:endpoint|route|path)|deprecated|no\s*route|unauthorized|forbidden/i;

const MAX_CACHE_ENTRIES = 500;
const MAX_SEARCH_RESULTS = 12;
const MAX_QUERY_LENGTH = 200;
const MAX_TRACK_ID_LENGTH = 2048;
const MAX_EMBEDDED_FALLBACKS = 4;
const MAX_FALLBACK_DURATION_DRIFT_SEC = 3;
const MAX_VERIFIED_DURATION_DRIFT_SEC = 5;
const STREAM_TOTAL_BUDGET_MS = 22000;
const MAX_KUWO_SEARCH_BYTES = 512 * 1024;
const SLOW_SOURCE_GRACE_MS = 500;
const MAX_SHORT_RANGE_CONTINUATIONS = 10;
const MAX_SHORT_RANGE_CONTINUATIONS_TAIL = 16;
const MAX_ARCHIVE_TRACK_SEC = 1200;
const HIRES_KBPS_THRESHOLD = 1600;
const MIN_LOSSLESS_FLAC_KBPS = 550;
const MIN_LOSSLESS_M4A_KBPS = 650;
const MIN_HQ_LOSSY_KBPS = 256;

// Cache first 4 aligned blocks (~12.5 MiB: 512 KiB Block 0 + 3 x 4 MiB blocks) on custom domains
// to stay strictly under Workers Free Plan's 50-subrequest cap; on *.workers.dev, maxCachedBlocks = 0
// streams the full Range in a single pass-through fetch.
const FIRST_BLOCK_BYTES = 512 * 1024;
const ALIGNED_BLOCK_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_BLOCKS = 4;
const INITIAL_ATTEMPT_BUDGET_MS = 4500;
const RETRY_ATTEMPT_BUDGET_MS = 3500;
const REFRESH_DOC_TIMEOUT_MS = 4500;
const CHUNK_FETCH_TIMEOUT_MS = 5500;
const CHUNK_READ_STALL_MS = 6000;
const MIN_STREAM_BYTES_PER_SEC = 160 * 1024; // 1.28 Mbps minimum for uninterrupted FLAC
const THROUGHPUT_GRACE_MS = 2200;
const THROUGHPUT_WINDOW_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;

const PLACEHOLDER_ART_RE = /tg-placeholder\/document-bl\.png/i;
const ATMOS_SKIP_RE = /eac3[_-]?joc|ec-?3|ac-?4|dolby[_ -]?atmos/i;
const LOSSLESS_FORMAT_RE = /^(flac|alac|wav|aiff)$/i;
const HQ_LOSSY_FORMAT_RE = /^(mp3|aac|m4a|mp4|opus|ogg)$/i;
const SAFE_AUDIO_CT_RE = /^(?:audio\/|application\/octet-stream(?:\s*;|$))/i;
const HARD_PENALTY_TAG_REGEXES = [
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
const SOFT_PENALTY_TAG_REGEXES = [
  ...[
    "drumless",
    "acapella",
    "a capella",
    "sped up",
    "slowed",
    "live",
    "bootleg",
    "tv size",
    "tv-size",
    "anime size",
    "anime-size",
    "game size",
    "game-size",
  ].map((tag) => new RegExp(`\\b${tag.replace(/\s+/g, "\\s+")}\\b`, "i")),
  /\bshort\s+ver(?:sion)?\b/i,
  /(?:テレビサイズ|アニメサイズ|ゲームサイズ|ショート\s*(?:サイズ|バージョン|ver\.?)|TV版|动画版)/iu,
];
const PENALTY_TAG_REGEXES = [...HARD_PENALTY_TAG_REGEXES, ...SOFT_PENALTY_TAG_REGEXES];

const KNOWN_SOURCES = ["gd", "kw", "kg", "ia", "mono", "pm"];

const CORS_BASE = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "content-length, content-range, accept-ranges, etag",
};

function withCors(extra = {}) {
  return { ...CORS_BASE, ...extra };
}

// Race a promise against a timeout and always clear the timer when settled.
function raceWithTimeout(promise, ms, fallbackValue) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeout,
  ]);
}

// ── Live Speed Benchmarker + Circuit Breaker ────────────────────────────────
// Prioritize unthrottled direct FLAC CDNs (`gd` NetEase pool, `kw` Kuwo CDN, `kg` Kugou CDN, `ia` 17 Mbps)
// ahead of optional self-hosted `mono` and Heroku-proxied `pm`.

const SEED_LATENCY_MS = {
  gd: 500,
  kw: 1100,
  kg: 1150,
  ia: 1200,
  mono: 1200,
  pm: 5000,
};

const STREAM_TIER_BIAS_MS = {
  gd: 200,
  kw: 700,
  kg: 780,
  ia: 900,
  mono: 1400,
  pm: 3500,
};

const FAILURE_PENALTY_MS = 4500;
const STREAM_FAILURE_PENALTY_MS = 6000;
const MAX_PENALTY_MS = 24000;
const BENCHMARK_EDGE_KEY = "metrics:v1";

const MIRROR_CATALOG = {
  gd: [
    { name: "kxwa", seedMs: 320, biasMs: 0 },
    { name: "bileizhen", seedMs: 380, biasMs: 60 },
    { name: "jfjt", seedMs: 650, biasMs: 220 },
    { name: "qijieya", seedMs: 1100, biasMs: 500 },
    { name: "gdstudio", seedMs: 1400, biasMs: 750 },
  ],
  kw: [
    { name: "kxwa", seedMs: 550, biasMs: 0 },
    { name: "haitangw", seedMs: 750, biasMs: 150 },
    { name: "nxinxz", seedMs: 1400, biasMs: 500 },
  ],
  kg: [
    { name: "kxwa", seedMs: 550, biasMs: 0 },
  ],
};

const sourceStats = new Map();
const mirrorStats = new Map();
let metricsHydrated = false;
let lastStatsPersistMs = 0;

function initSourceStat(source) {
  const seed = SEED_LATENCY_MS[source] ?? 3000;
  const stat = {
    ewmaMs: seed,
    failures: 0,
    streamFailures: 0,
    samples: 0,
    lastStatus: 0,
    circuitUntil: 0,
    lastUpdated: 0,
  };
  sourceStats.set(source, stat);
  return stat;
}

function mirrorKey(source, name) {
  return `${source}:${name}`;
}

function findMirrorMeta(source, name) {
  return MIRROR_CATALOG[source]?.find((m) => m.name === name) ?? { name, seedMs: 1000, biasMs: 0 };
}

function initMirrorStat(source, name) {
  const meta = findMirrorMeta(source, name);
  const stat = {
    source,
    mirror: name,
    ewmaMs: meta.seedMs,
    failures: 0,
    samples: 0,
    lastStatus: 0,
    endpointBroken: false,
    cooldownUntil: 0,
    lastUpdated: 0,
  };
  mirrorStats.set(mirrorKey(source, name), stat);
  return stat;
}

export function resetMirrorMetrics() {
  mirrorStats.clear();
}

export function resetSourceMetrics() {
  sourceStats.clear();
  mirrorStats.clear();
  metricsHydrated = false;
  lastStatsPersistMs = 0;
}

export function isMirrorCoolingDown(source, name, now = Date.now()) {
  const stat = mirrorStats.get(mirrorKey(source, name));
  if (!stat || !stat.cooldownUntil) return false;
  if (stat.cooldownUntil <= now) {
    stat.cooldownUntil = 0;
    stat.endpointBroken = false;
    stat.failures = Math.min(stat.failures, 1);
    return false;
  }
  return true;
}

export function recordMirrorResult(
  source,
  name,
  ms,
  ok = true,
  status = 0,
  { endpointBroken = false, now = Date.now() } = {},
) {
  const key = mirrorKey(source, name);
  const stat = mirrorStats.get(key) ?? initMirrorStat(source, name);
  const clampedMs = Math.max(20, Math.min(12000, Math.round(ms || 0)));
  if (status) stat.lastStatus = status;
  if (ok) {
    stat.ewmaMs =
      stat.samples === 0
        ? Math.round(stat.ewmaMs * 0.35 + clampedMs * 0.65)
        : Math.round(stat.ewmaMs * 0.65 + clampedMs * 0.35);
    stat.failures = 0;
    stat.endpointBroken = false;
    stat.cooldownUntil = 0;
    stat.samples += 1;
  } else {
    stat.failures = Math.min(5, stat.failures + 1);
    stat.ewmaMs = Math.min(12000, Math.round(stat.ewmaMs * 0.7 + Math.max(clampedMs, 3500) * 0.3));
    if (endpointBroken) {
      stat.endpointBroken = true;
      stat.cooldownUntil = Math.max(stat.cooldownUntil || 0, now + MIRROR_BROKEN_COOLDOWN_MS);
    } else if (stat.failures >= MIRROR_FAIL_THRESHOLD) {
      const openMs = status === 429 ? MIRROR_RATE_LIMIT_MS : MIRROR_COOLDOWN_MS;
      stat.cooldownUntil = Math.max(stat.cooldownUntil || 0, now + openMs);
    }
  }
  stat.lastUpdated = now;
}

export function getMirrorScore(source, name, now = Date.now()) {
  isMirrorCoolingDown(source, name, now);
  const stat = mirrorStats.get(mirrorKey(source, name)) ?? initMirrorStat(source, name);
  const meta = findMirrorMeta(source, name);
  return stat.ewmaMs + meta.biasMs + stat.failures * 1200 + (stat.endpointBroken ? 6000 : 0);
}

export function getMirrorSnapshot(now = Date.now()) {
  const out = {};
  for (const [source, list] of Object.entries(MIRROR_CATALOG)) {
    out[source] = list
      .map(({ name }) => {
        const coolingDown = isMirrorCoolingDown(source, name, now);
        const stat = mirrorStats.get(mirrorKey(source, name)) ?? initMirrorStat(source, name);
        return {
          mirror: name,
          ewmaMs: stat.ewmaMs,
          failures: stat.failures,
          samples: stat.samples,
          lastStatus: stat.lastStatus,
          endpointBroken: Boolean(stat.endpointBroken && coolingDown),
          coolingDown,
          effectiveScoreMs: getMirrorScore(source, name, now),
        };
      })
      .sort((a, b) => {
        if (a.coolingDown !== b.coolingDown) return a.coolingDown ? 1 : -1;
        return a.effectiveScoreMs - b.effectiveScoreMs;
      });
  }
  return out;
}

// Per-request IoContext safe: never share a live async Promise across requests.
async function hydrateSourceMetrics(edgeCacheEnabled = true) {
  for (const s of KNOWN_SOURCES) {
    if (!sourceStats.has(s)) initSourceStat(s);
  }
  if (metricsHydrated || !edgeCacheEnabled) return;
  const saved = await getEdgeCache(BENCHMARK_EDGE_KEY);
  metricsHydrated = true;
  if (!saved || typeof saved !== "object") return;
  for (const [source, entry] of Object.entries(saved)) {
    if (!entry || typeof entry.ewmaMs !== "number") continue;
    const current = sourceStats.get(source);
    if (!current || current.lastUpdated < (entry.lastUpdated || 0)) {
      sourceStats.set(source, { ...initSourceStat(source), ...entry });
    }
  }
}

function persistSourceMetrics(ctx, { force = false } = {}) {
  if (!ctx || ctx.edgeCacheEnabled === false) return;
  const now = Date.now();
  if (!force && lastStatsPersistMs && now - lastStatsPersistMs < METRICS_PERSIST_THROTTLE_MS) return;
  lastStatsPersistMs = now;
  for (const s of KNOWN_SOURCES) {
    if (!sourceStats.has(s)) initSourceStat(s);
  }
  putEdgeCache(
    BENCHMARK_EDGE_KEY,
    Object.fromEntries(sourceStats.entries()),
    TTL_BENCHMARK_EDGE_MS,
    ctx,
  );
}

// Half-open circuit recovery: when cooldown expires, decay failure counts to 1 so a single search
// blip cannot immediately re-trip the circuit and stale penalties do not starve a recovered source.
export function isCircuitOpen(source, now = Date.now()) {
  const stat = sourceStats.get(source);
  if (!stat || !stat.circuitUntil) return false;
  if (stat.circuitUntil <= now) {
    stat.circuitUntil = 0;
    stat.streamFailures = Math.min(stat.streamFailures, 1);
    stat.failures = Math.min(stat.failures, 1);
    return false;
  }
  return true;
}

// Track search vs audio-stream health separately: a fast /search response NEVER clears
// a circuit opened by audio streamFailures >= 2; a stream success cleanly resets streamFailures.
export function recordSourceLatency(source, ms, ok = true, status = 0, ctx = null, kind = "search") {
  const stat = sourceStats.get(source) ?? initSourceStat(source);
  const clampedMs = Math.max(20, Math.min(15000, Math.round(ms || 0)));
  const now = Date.now();
  let newlyOpenedCircuit = false;
  if (status) stat.lastStatus = status;
  if (ok) {
    stat.ewmaMs =
      stat.samples === 0
        ? Math.round(stat.ewmaMs * 0.4 + clampedMs * 0.6)
        : Math.round(stat.ewmaMs * 0.65 + clampedMs * 0.35);
    if (kind === "stream") {
      stat.failures = 0;
      stat.streamFailures = 0;
      stat.circuitUntil = 0;
    } else if (stat.streamFailures < 2) {
      stat.failures = Math.max(0, stat.failures - 1);
      stat.circuitUntil = 0;
    } else {
      stat.failures = Math.max(0, stat.failures - 1);
    }
    stat.samples += 1;
  } else {
    stat.failures = Math.min(5, stat.failures + 1);
    if (kind === "stream") {
      stat.streamFailures = Math.min(5, stat.streamFailures + 1);
    }
    stat.ewmaMs = Math.min(15000, Math.round(stat.ewmaMs * 0.7 + Math.max(clampedMs, 4000) * 0.3));
    if (stat.failures >= CIRCUIT_FAIL_THRESHOLD || stat.streamFailures >= 2) {
      if (!stat.circuitUntil || stat.circuitUntil <= now) newlyOpenedCircuit = true;
      const openMs = status === 429 ? RATE_LIMIT_CIRCUIT_MS : CIRCUIT_OPEN_MS;
      stat.circuitUntil = now + openMs;
    }
  }
  stat.lastUpdated = now;
  if (ctx) persistSourceMetrics(ctx, { force: newlyOpenedCircuit });
}

export function getSourceScore(source) {
  const stat = sourceStats.get(source) ?? initSourceStat(source);
  const bias = STREAM_TIER_BIAS_MS[source] ?? 0;
  const penalty = Math.min(
    MAX_PENALTY_MS,
    stat.failures * FAILURE_PENALTY_MS + stat.streamFailures * STREAM_FAILURE_PENALTY_MS,
  );
  return stat.ewmaMs + bias + penalty;
}

export function getBenchmarkSnapshot() {
  const now = Date.now();
  return KNOWN_SOURCES.map((source) => {
    const stat = sourceStats.get(source) ?? initSourceStat(source);
    return {
      source,
      ewmaMs: stat.ewmaMs,
      failures: stat.failures,
      streamFailures: stat.streamFailures,
      samples: stat.samples,
      lastStatus: stat.lastStatus,
      circuitOpen: Boolean(stat.circuitUntil && stat.circuitUntil > now),
      effectiveScoreMs: getSourceScore(source),
    };
  }).sort((a, b) => a.effectiveScoreMs - b.effectiveScoreMs);
}

// ── Two-tier Cache (L1 LRU + L2 Edge Cache) + SWR (IoContext-safe) ──────────

const memoryCache = new Map();
const badHosts = new Map();

export function isEdgeCacheAvailable(hostname = "") {
  if (typeof caches === "undefined" || !caches.default) return false;
  // Cloudflare's Cache API is a silent no-op on *.workers.dev; skip it to save subrequests & RAM.
  if (hostname && hostname.toLowerCase().endsWith(".workers.dev")) return false;
  return true;
}

export function resetBadHosts() {
  badHosts.clear();
}

function markBadHost(rawUrl) {
  try {
    const now = Date.now();
    if (badHosts.size > 100) {
      for (const [h, until] of badHosts.entries()) {
        if (until <= now) badHosts.delete(h);
      }
    }
    badHosts.set(new URL(rawUrl).host, now + BAD_HOST_COOLDOWN_MS);
  } catch {
    // ignore malformed URL
  }
}

export function isBadHost(rawUrl) {
  try {
    const host = new URL(rawUrl).host;
    const until = badHosts.get(host);
    if (!until) return false;
    if (until <= Date.now()) {
      badHosts.delete(host);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getL1(key) {
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  if (entry.until <= Date.now()) {
    memoryCache.delete(key);
    return undefined;
  }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.value;
}

function setL1(key, value, ttlMs) {
  if (memoryCache.has(key)) memoryCache.delete(key);
  while (memoryCache.size >= MAX_CACHE_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  memoryCache.set(key, { until: Date.now() + ttlMs, value });
}

function deleteL1(key) {
  memoryCache.delete(key);
}

function edgeCacheUrl(key) {
  return `https://addon-cache.internal/${encodeURIComponent(key)}`;
}

async function getEdgeCache(key) {
  if (typeof caches === "undefined" || !caches.default) return undefined;
  try {
    const res = await caches.default.match(edgeCacheUrl(key));
    if (!res) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

function putEdgeCache(key, value, ttlMs, ctx) {
  if (typeof caches === "undefined" || !caches.default) return;
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  const req = edgeCacheUrl(key);
  const res = new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json",
      "cache-control": `public, max-age=${maxAge}`,
    },
  });
  const write = caches.default.put(req, res).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(write);
  }
}

function deleteEdgeCache(key, ctx) {
  if (typeof caches === "undefined" || !caches.default) return;
  const del = caches.default.delete(edgeCacheUrl(key)).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(del);
  }
}

// Store absolute expiry (`__exp`) in L2 so L1 never doubles remaining TTL of expiring URLs.
// Strictly IoContext-safe: never share live async Promises across concurrent requests.
async function cached(
  key,
  ttlMs,
  load,
  { ctx, shouldCache = (v) => v != null, edgeCacheEnabled = true } = {},
) {
  const l1 = getL1(key);
  if (l1 !== undefined) return l1;

  if (edgeCacheEnabled) {
    const rawL2 = await getEdgeCache(key);
    if (rawL2 !== undefined) {
      if (rawL2 && typeof rawL2 === "object" && "__v" in rawL2 && typeof rawL2.__exp === "number") {
        const remaining = rawL2.__exp - Date.now();
        if (remaining > 0) {
          setL1(key, rawL2.__v, remaining);
          return rawL2.__v;
        }
      } else {
        setL1(key, rawL2, ttlMs);
        return rawL2;
      }
    }
  }

  const value = await load();
  if (shouldCache(value)) {
    const exp = Date.now() + ttlMs;
    setL1(key, value, ttlMs);
    if (edgeCacheEnabled) {
      putEdgeCache(key, { __v: value, __exp: exp }, ttlMs, ctx);
    }
  }
  return value;
}

export async function cachedSwr(
  key,
  freshMs,
  staleMs,
  load,
  { ctx, shouldCache = (v) => v != null, now = Date.now, edgeCacheEnabled = true } = {},
) {
  const l1Env = getL1(key);
  const envelope = l1Env !== undefined ? l1Env : edgeCacheEnabled ? await getEdgeCache(key) : undefined;
  const t = now();

  const refresh = async () => {
    const startedAt = now();
    const value = await load();
    if (shouldCache(value)) {
      const existing = getL1(key);
      // Do not overwrite a newer background backfill written while load() was settling.
      if (!existing || typeof existing.at !== "number" || existing.at <= startedAt || !existing.backfill) {
        const freshEnv = { v: value, at: now() };
        setL1(key, freshEnv, staleMs);
        if (edgeCacheEnabled) {
          putEdgeCache(key, freshEnv, staleMs, ctx);
        }
      }
    }
    return value;
  };

  if (envelope && typeof envelope === "object" && "v" in envelope && typeof envelope.at === "number") {
    const age = t - envelope.at;
    if (age <= freshMs) {
      setL1(key, envelope, Math.max(1000, staleMs - age));
      return envelope.v;
    }
    if (age <= staleMs) {
      setL1(key, envelope, Math.max(1000, staleMs - age));
      const bg = refresh().catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(bg);
      return envelope.v;
    }
  }

  return refresh();
}

// Versioned fixed-grid aligned edge audio block cache (stores x-total-size for Block 0 reconciliation).
function audioBlockCacheUrl(trackId, blockIndex) {
  return `https://addon-audio-blocks.internal/v2/${encodeURIComponent(trackId)}/b${blockIndex}`;
}

async function getEdgeAudioBlock(trackId, blockIndex) {
  if (typeof caches === "undefined" || !caches.default) return null;
  try {
    const res = await caches.default.match(audioBlockCacheUrl(trackId, blockIndex));
    if (!res) return null;
    const totalSize = Number(res.headers.get("x-total-size")) || 0;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, totalSize };
  } catch {
    return null;
  }
}

function putEdgeAudioBlock(trackId, blockIndex, bytes, ctx, totalSize = 0) {
  if (typeof caches === "undefined" || !caches.default) return;
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > ALIGNED_BLOCK_BYTES) return;
  const headers = {
    "content-type": "application/octet-stream",
    "cache-control": `public, max-age=${TTL_AUDIO_CHUNK_SEC}`,
  };
  if (totalSize > 0) headers["x-total-size"] = String(totalSize);
  const res = new Response(bytes, { headers });
  const write = caches.default.put(audioBlockCacheUrl(trackId, blockIndex), res).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(write);
  }
}

function json(value, status = 200, cacheControl = "no-store", extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: withCors({
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      ...extraHeaders,
    }),
  });
}

function emptyResponse(status, extraHeaders = {}) {
  return new Response(null, { status, headers: withCors(extraHeaders) });
}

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
    // Strip trailing dots so FQDN forms like "localhost." or "metadata.google.internal." cannot bypass checks.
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
    // Block IPv4 loopback, private, link-local, metadata, CGNAT, multicast, broadcast, and reserved ranges.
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
    // Block IPv6 loopback, ULA, link-local, site-local, multicast, NAT64, 6to4, discard, and IPv4-mapped/compat.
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

// Validate every 3xx redirect target against isSafeUpstreamUrl before following.
export async function safeFetch(url, init = {}, fetchFn = fetch, maxRedirects = 5) {
  let currentUrl = String(url);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isSafeUpstreamUrl(currentUrl)) {
      throw new Error("Blocked unsafe upstream URL");
    }
    const res = await fetchFn(currentUrl, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location || hop === maxRedirects) {
        throw new Error("Upstream redirect rejected");
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error("Too many upstream redirects");
}

async function timingSafeEqualStr(a, b) {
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

function isSafeSegmentId(id, maxLen = 256) {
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
  if (ref.s === undefined || ref.s === "ia") {
    return typeof ref.f === "string" && ref.f.length > 0 && ref.f.length <= 512;
  }
  return ref.s === "gd" || ref.s === "kw" || ref.s === "kg" || ref.s === "mono" || ref.s === "pm";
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

export function cleanSearchQuery(raw) {
  const cleaned = String(raw || "")
    .replace(/\[[^\]]*(?:ncs|official|video|audio|lyric|hd|hq|4k|release|visualizer|mv)[^\]]*\]/gi, " ")
    .replace(/\([^)]*(?:official|video|audio|lyric|hd|hq|4k|visualizer|mv)[^)]*\)/gi, " ")
    .replace(/\((?:feat\.?|ft\.?|with)\b[^)]*\)/gi, " ")
    .replace(/\[(?:feat\.?|ft\.?|with)\b[^\]]*\]/gi, " ")
    .replace(/\s+[-–—|]\s+/g, " ")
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

function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\((?:feat\.?|ft\.?|with)\b[^)]*\)/gi, " ")
    .replace(/\[(?:feat\.?|ft\.?|with)\b[^\]]*\]/gi, " ")
    .replace(/\b(feat\.?|ft\.?|official|audio|video|remaster(?:ed)?|deluxe|version)\b/g, " ")
    // Collapse dotted initialisms (e.g. "A.B.C.", "X.Y.Z.")
    // before punctuation splitting so tokenize() preserves them instead of dropping 1-char letters.
    .replace(
      /(^|[^\p{L}\p{N}])([\p{L}\p{N}](?:\.[\p{L}\p{N}])+\.?)(?=$|[^\p{L}\p{N}])/gu,
      (_, pre, abbr) => `${pre}${abbr.replace(/\./g, "")}`,
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function primaryArtist(artist) {
  return normalizeText(
    String(artist || "").split(/,|&|\b(?:feat\.?|ft\.?|and|x)\b/i)[0] || artist,
  );
}

function tokenize(text) {
  const norm = normalizeText(text);
  return norm ? norm.split(" ").filter((w) => w.length > 1) : [];
}

const TITLE_SEPARATOR_RE =
  /\s+[-–—|]\s+|(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[-–—|](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/u;
const EDITION_SUFFIX_RE =
  /^(?:live|remaster(?:ed)?|deluxe|acoustic|demo|mono|stereo|instrumental|karaoke|radio\s+edit|edit|version|remix|mix|explicit|clean|\d{4})$/i;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_CHAR_RE = /[a-z]/i;
const CJK_CORE_STRIP_RE = /[\s\p{P}・～〜ー\-]+/gu;
const BRIDGE_FORBIDDEN_PUNCT_RE = /[(\[（【「『［《〈〔\-–—|]/;
const EAST_ASIAN_ISRC_RE = /^(?:JP|CN|HK|TW|KR|TCJP)/i;
const ARTIST_STOPWORDS = new Set([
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
const BILINGUAL_NON_TITLE_RE =
  /^(?:(?:off\s*-?\s*vocal|vocal\s*off|less\s*vocal|without\s*vocal|tv\s*-?\s*size|anime\s*-?\s*size|game\s*-?\s*size|short|full|inst\.?|instrumental|karaoke|live|remix|remaster(?:ed)?|acoustic|demo|cover|edit|radio\s*edit|version|mix|explicit|clean|official\s*(?:audio|video|mv)|mv|pv)(?:\s+(?:ver\.?|version|edit|mix|remaster(?:ed)?|\d{4}))*|\d{4}\s+remaster(?:ed)?)$/i;

function normalizeCjkCore(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(CJK_CORE_STRIP_RE, "")
    .trim();
}

function stripLeadingThe(text) {
  return String(text || "")
    .replace(/^the\s+/i, "")
    .trim();
}

function collectArtistVariants(rawArtist) {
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

function artistMatchesTargetSet(trackArtist, targetSet) {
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

function applyBilingualTitleBridge(tracks, bilingual, targetArtist = "") {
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
      !CJK_CHAR_RE.test(raw) ||
      LATIN_CHAR_RE.test(raw) ||
      BRIDGE_FORBIDDEN_PUNCT_RE.test(raw) ||
      PENALTY_TAG_REGEXES.some((re) => re.test(raw)) ||
      HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(track.album || "")))
    ) {
      return track;
    }
    if (normalizeCjkCore(raw) !== bilingual.cjkCore) return track;
    const rawTrackArtist = String(track.artist || "");
    const isPureCjkTrackArtist = CJK_CHAR_RE.test(rawTrackArtist) && !LATIN_CHAR_RE.test(rawTrackArtist);
    const seedDur = Number(bilingual.seedDuration) || 0;
    const trackDur = Number(track.duration) || 0;
    // When a catalog bridge seeded a Latin/romaji artist (e.g. from Monochrome/Kuwo), allow bridging
    // exact-title native CJK-artist studio rows whose runtime matches the seed track within 5s.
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
    return { ...track, title: `${raw} - ${bilingual.latin}`, artist: bridgedArtist };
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

function matchesLatinTitleTokens(latinTitle, normQuery, qTokens, queryArtist) {
  const titleNorm = normalizeText(latinTitle);
  if (!titleNorm) return false;
  const allNorm = normalizeText(`${latinTitle} ${queryArtist || ""}`);
  const allTokens = tokenize(allNorm);
  const allCompact = allNorm.replace(/\s+/g, "");
  const qHits = tokenListMatches(qTokens, allTokens, allCompact);
  if (qHits / qTokens.length < 0.75) return false;

  const qTitleOnly = queryArtist ? stripArtistFromQuery(normQuery, queryArtist) : "";
  const targetTitleNorm = qTitleOnly || normQuery;
  const targetTitleTokens = tokenize(targetTitleNorm);
  const titleTokens = tokenize(latinTitle);
  const targetCompact = targetTitleNorm.replace(/\s+/g, "");
  const titleCompact = titleNorm.replace(/\s+/g, "");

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

function extractCatalogCjkBridge(catalogRows, query) {
  const qTokens = tokenize(query);
  if (!Array.isArray(catalogRows) || !catalogRows.length || qTokens.length < 2 || CJK_CHAR_RE.test(query)) {
    return null;
  }
  const qLower = query.toLowerCase();
  const wantsVariant = PENALTY_TAG_REGEXES.some((re) => re.test(qLower));
  for (const row of catalogRows) {
    const rawTitle = String(row?.title || "").trim();
    const rawArtist = String(row?.artist || "").trim();
    if (!rawTitle || !rawArtist) continue;
    if (!CJK_CHAR_RE.test(rawTitle) || LATIN_CHAR_RE.test(rawTitle) || BRIDGE_FORBIDDEN_PUNCT_RE.test(rawTitle)) {
      continue;
    }
    if (CJK_CHAR_RE.test(rawArtist)) continue;
    if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(rawTitle))) {
      continue;
    }
    const stripped = stripArtistFromQuery(query, rawArtist);
    if (!stripped || !LATIN_CHAR_RE.test(stripped) || CJK_CHAR_RE.test(stripped)) continue;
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
      continue;
    }
    const cjkCore = normalizeCjkCore(rawTitle);
    if (!cjkCore) continue;
    return {
      cjk: rawTitle,
      latin: stripped,
      cjkCore,
      artist: rawArtist,
      bridgeArtist: rawArtist,
      ...(Number(row?.duration) > 0 ? { seedDuration: Number(row.duration) } : {}),
    };
  }
  return null;
}

async function lookupDeezerCjkBridge(query, { ctx = null, env = null, edgeCacheEnabled = true } = {}) {
  const normQ = normalizeText(query);
  const qTokens = tokenize(query);
  if (!normQ || qTokens.length < 2 || CJK_CHAR_RE.test(query)) return { bridge: null, failed: false };

  let failed = false;
  const cacheKey = `deezer-cjk-bridge:v2:${encodeURIComponent(normQ)}`;
  const bridge = await cached(
    cacheKey,
    TTL_SEARCH_FRESH_MS,
    async () => {
      const base = getEnvUrl(env, "DEEZER_BASE", DEFAULT_DEEZER_BASE);
      const searchUrl = `${base}/search?q=${encodeURIComponent(query)}&limit=5`;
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

      for (let idx = 0; idx < jaRows.length; idx += 1) {
        const ja = jaRows[idx];
        const jaTitle = String(ja?.title || "").trim();
        const jaArtist = String(ja?.artist?.name || "").trim();
        const isrc = String(ja?.isrc || "").trim();
        if (!jaTitle || !jaArtist) continue;
        if (isrc && !EAST_ASIAN_ISRC_RE.test(isrc)) continue;
        if (!CJK_CHAR_RE.test(jaTitle) || LATIN_CHAR_RE.test(jaTitle) || BRIDGE_FORBIDDEN_PUNCT_RE.test(jaTitle)) {
          continue;
        }
        if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(jaTitle))) continue;
        const cjkCore = normalizeCjkCore(jaTitle);
        if (!cjkCore) continue;

        const en = enById.get(String(ja.id));
        const enTitle = String(en?.title || "").trim();
        const enArtist = String(en?.artist?.name || "").trim();

        if (enTitle && !wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(enTitle))) {
          continue;
        }

        if (enTitle && LATIN_CHAR_RE.test(enTitle)) {
          const candidateLatin = CJK_CHAR_RE.test(enTitle) ? extractBilingualTitle(enTitle, enArtist || jaArtist)?.latin || "" : enTitle;
          if (candidateLatin && matchesLatinTitleTokens(candidateLatin, normQ, qTokens, enArtist || jaArtist)) {
            return {
              cjk: jaTitle,
              latin: candidateLatin,
              cjkCore,
              artist: jaArtist,
              bridgeArtist: !CJK_CHAR_RE.test(jaArtist) ? jaArtist : enArtist || jaArtist,
            };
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
            !hasCleanLatinMatchForArtist(jaRows, (r) => r?.title, (r) => r?.artist?.name, jaArtist, tokenize(stripped), wantsVariant)
          ) {
            return { cjk: jaTitle, latin: stripped, cjkCore, artist: jaArtist, bridgeArtist: jaArtist };
          }
        }
      }
      return null;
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
  const cacheKey = `itunes-jp-bridge:v3:${encodeURIComponent(normQ)}`;
  const bridge = await cached(
    cacheKey,
    TTL_SEARCH_FRESH_MS,
    async () => {
      const base = getEnvUrl(env, "ITUNES_BASE", DEFAULT_ITUNES_BASE);
      const searchUrl = `${base}/search?term=${encodeURIComponent(query)}&entity=song&country=JP&lang=ja_jp&limit=5`;
      const res = await fetchJsonWithStatus(searchUrl, 1800, { "user-agent": BROWSER_UA });
      if (!res.ok) {
        failed = true;
        return null;
      }
      const rows = Array.isArray(res.data?.results) ? res.data.results : [];
      if (!rows.length) return null;

      const qLower = query.toLowerCase();
      const wantsVariant = PENALTY_TAG_REGEXES.some((re) => re.test(qLower));
      let picked = null;
      for (const row of rows) {
        const rawName = String(row?.trackName || "").trim();
        const rawArtist = String(row?.artistName || "").trim();
        if (
          !rawName ||
          !rawArtist ||
          !CJK_CHAR_RE.test(rawName) ||
          LATIN_CHAR_RE.test(rawName) ||
          BRIDGE_FORBIDDEN_PUNCT_RE.test(rawName)
        ) {
          continue;
        }
        if (!wantsVariant && PENALTY_TAG_REGEXES.some((re) => re.test(rawName))) {
          continue;
        }
        picked = row;
        break;
      }
      if (!picked) return null;

      const jpTitle = String(picked.trackName).trim();
      const jpArtist = String(picked.artistName).trim();
      const cjkCore = normalizeCjkCore(jpTitle);
      if (!cjkCore) return null;

      const stripped = !CJK_CHAR_RE.test(jpArtist) ? stripArtistFromQuery(query, jpArtist) : "";
      if (stripped && LATIN_CHAR_RE.test(stripped) && !CJK_CHAR_RE.test(stripped)) {
        if (hasCleanLatinMatchForArtist(rows, (r) => r?.trackName, (r) => r?.artistName, jpArtist, tokenize(stripped), wantsVariant)) {
          return null;
        }
        return { cjk: jpTitle, latin: stripped, cjkCore, artist: jpArtist, bridgeArtist: jpArtist };
      }

      if (picked.trackId) {
        const usUrl = `${base}/lookup?id=${encodeURIComponent(String(picked.trackId))}&country=US`;
        const usRes = await fetchJsonWithStatus(usUrl, 1500, { "user-agent": BROWSER_UA });
        if (!usRes.ok) {
          failed = true;
          return null;
        }
        const usRow = Array.isArray(usRes.data?.results) ? usRes.data.results[0] : null;
        const usTitle = String(usRow?.trackName || "").trim();
        const usArtist = String(usRow?.artistName || "").trim();
        if (
          usTitle &&
          usArtist &&
          LATIN_CHAR_RE.test(usTitle) &&
          !CJK_CHAR_RE.test(usTitle) &&
          (wantsVariant || !PENALTY_TAG_REGEXES.some((re) => re.test(usTitle))) &&
          matchesLatinTitleTokens(usTitle, normQ, qTokens, usArtist)
        ) {
          return {
            cjk: jpTitle,
            latin: usTitle,
            cjkCore,
            artist: jpArtist,
            bridgeArtist: !CJK_CHAR_RE.test(jpArtist) ? jpArtist : usArtist,
          };
        }
      }
      return null;
    },
    { ctx, edgeCacheEnabled, shouldCache: (v) => Boolean(v) },
  );
  return { bridge, failed };
}

async function lookupCrossScriptBridge(query, opts) {
  const deezerP = lookupDeezerCjkBridge(query, opts);
  const itunesP = lookupJapaneseBilingualBridge(query, opts);
  if (opts?.ctx && typeof opts.ctx.waitUntil === "function") {
    opts.ctx.waitUntil(Promise.allSettled([deezerP, itunesP]));
  }
  return new Promise((resolve) => {
    let pending = 2;
    let allFailed = true;
    let settled = false;
    const onResult = (res) => {
      if (settled) return;
      if (res?.bridge) {
        settled = true;
        resolve({ bridge: res.bridge, failed: false });
        return;
      }
      if (!res?.failed) allFailed = false;
      pending -= 1;
      if (pending <= 0) {
        settled = true;
        resolve({ bridge: null, failed: allFailed });
      }
    };
    deezerP.then(onResult, () => onResult({ bridge: null, failed: true }));
    itunesP.then(onResult, () => onResult({ bridge: null, failed: true }));
  });
}

function scoreArtistMatch(trackArtist, primTrackArtist, candidateArtist) {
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

export function relevanceScore(track, targetTitle, targetArtist, rawQuery, altArtist = "") {
  const trackTitle = normalizeText(track.title);
  const trackArtist = normalizeText(track.artist);
  const trackAll = `${trackTitle} ${trackArtist}`.trim();
  const trackAllCompact = trackAll.replace(/\s+/g, "");

  let score = 0;

  if (targetTitle) {
    const normTitle = normalizeText(targetTitle);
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
    const primaryScore = targetArtist ? scoreArtistMatch(trackArtist, primTrackArtist, targetArtist) : 0;
    const altScore = altArtist ? scoreArtistMatch(trackArtist, primTrackArtist, altArtist) : 0;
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

  const qLower = `${rawQuery} ${targetTitle}`.toLowerCase();
  const tLower = `${track.title || ""} ${track.album || ""}`.toLowerCase();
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

  return score;
}

function qualityLabel(info, fallback = "Lossless · FLAC") {
  const codec = String(info.codec || "").toLowerCase();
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

function hasFourCC(bytes, fourcc) {
  const c0 = fourcc.charCodeAt(0);
  const c1 = fourcc.charCodeAt(1);
  const c2 = fourcc.charCodeAt(2);
  const c3 = fourcc.charCodeAt(3);
  for (let i = 0; i <= bytes.length - 4; i += 1) {
    if (
      bytes[i] === c0 &&
      bytes[i + 1] === c1 &&
      bytes[i + 2] === c2 &&
      bytes[i + 3] === c3
    ) {
      return true;
    }
  }
  return false;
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
  if (hasFourCC(bytes, "ec-3") || hasFourCC(bytes, "dec3") || hasFourCC(bytes, "ac-4")) {
    return "eac3-joc";
  }
  if (hasFourCC(bytes, "alac")) return "alac";
  if (hasFourCC(bytes, "fLaC")) return "flac";
  if (hasFourCC(bytes, "mp4a") || hasFourCC(bytes, "Opus")) return "lossy";
  return null;
}

export function parseContentRangeHeader(header) {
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

// Per RFC 9110 §14.2: unsupported multi-range falls back to full 200 OK instead of 416.
export function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return { partial: false, openEnded: true, start: 0, end: totalSize - 1 };
  }
  const trimmed = rangeHeader.trim();
  if (trimmed.includes(",")) {
    return { partial: false, openEnded: true, start: 0, end: totalSize - 1 };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { invalid: true };

  let start;
  let end;
  let openEnded = false;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
    openEnded = true;
  } else {
    start = Number(rawStart);
    openEnded = !rawEnd;
    end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return { invalid: true };
  }
  return { partial: true, openEnded, start, end };
}

async function readCappedBytes(res, cap) {
  if (!res.body) {
    const raw = new Uint8Array(await res.arrayBuffer());
    return raw.byteLength > cap ? raw.subarray(0, cap) : raw;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let collected = 0;
  try {
    while (collected < cap) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      collected += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(collected, cap));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, out.length - offset);
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

export async function probeMedia(mediaUrl, { timeoutMs = 3500, durationSec = 0, rangeBytes = 4095 } = {}) {
  const t0 = Date.now();
  if (!isSafeUpstreamUrl(mediaUrl)) {
    return { status: "error", ms: 0 };
  }
  try {
    const res = await safeFetch(mediaUrl, {
      headers: { range: `bytes=0-${rangeBytes}` },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { status: "rate_limited", ms: Date.now() - t0 };
    }
    if (res.status === 404 || res.status === 410) {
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
    let flac = parseFlacHeader(bytes, totalBytes, durationSec);
    if (flac) return { status: "ok", info: flac, totalBytes, ms };

    // If a prepended ID3v2 tag extends beyond our initial read, fetch exact 26 bytes at tag end.
    const id3Offset = getId3v2Offset(bytes);
    if (id3Offset > 0 && id3Offset + 26 > bytes.length && (totalBytes === 0 || id3Offset + 22 <= totalBytes)) {
      try {
        const flacRes = await safeFetch(mediaUrl, {
          headers: { range: `bytes=${id3Offset}-${id3Offset + 25}` },
          signal: AbortSignal.timeout(Math.min(timeoutMs, 2200)),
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
        return { status: "error", ms: Date.now() - t0 };
      }
    }

    const kbps = estimateKbps(totalBytes, durationSec);

    if (isMp4Header(bytes) || contentType.includes("mp4") || contentType.includes("m4a")) {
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
        if (codec === "lossy" || codec === "eac3-joc") {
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

      // Probe tail (up to 32 KiB) BEFORE any bitrate-only heuristic; never poison cache on 429/5xx!
      if (totalBytes > cap) {
        try {
          const tailCap = 32768;
          const tailStart = Math.max(0, totalBytes - tailCap);
          const tailRes = await safeFetch(mediaUrl, {
            headers: { range: `bytes=${tailStart}-${totalBytes - 1}` },
            signal: AbortSignal.timeout(Math.min(timeoutMs, 2200)),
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
          return { status: "error", ms: Date.now() - t0 };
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
    return { status: "error", ms: Date.now() - t0 };
  }
}

function createTimedSignal(timeoutMs, parentSignal = null) {
  const controller = new AbortController();
  let timer = null;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const onParentAbort = () => {
    clearTimer();
    try {
      controller.abort();
    } catch {
      // ignore
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  if (timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timer = null;
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimer();
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

function extractBodyStatusCode(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return 0;
  for (const raw of [data.status, data.code]) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0;
}

function isBrokenEndpointResponse(status, data = null, errorText = "") {
  if (status === 401 || status === 403 || status === 410) return true;
  const isObj = Boolean(data && typeof data === "object" && !Array.isArray(data));
  const msg = String((isObj ? data.message || data.msg || data.error : "") || errorText || "");
  if (status === 200) {
    if (isObj) {
      const code = extractBodyStatusCode(data);
      if (code === 401 || code === 403 || code === 410) return true;
      if (code === 404 && ENDPOINT_BROKEN_MSG_RE.test(msg)) return true;
      return false;
    }
    return Boolean(errorText && ENDPOINT_BROKEN_MSG_RE.test(errorText));
  }
  if (status === 404) {
    if (ENDPOINT_BROKEN_MSG_RE.test(msg)) return true;
    if (!isObj) return true;
    return false;
  }
  return false;
}

async function readErrorPreview(res, maxBytes = 2048) {
  try {
    const raw = await readCappedBytes(res, maxBytes);
    const text = new TextDecoder().decode(raw).trim();
    let data = null;
    if (text.startsWith("{")) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { text, data };
  } catch {
    return { text: "", data: null };
  }
}

async function readJsonResponse(res, t0, signal) {
  const ms = Date.now() - t0;
  if (!res.ok) {
    let data = null;
    let errorText = "";
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      const preview = await readErrorPreview(res);
      data = preview.data;
      errorText = preview.text;
    } else {
      await res.body?.cancel().catch(() => {});
    }
    return { ok: false, status: res.status, data, errorText, ms, aborted: Boolean(signal?.aborted) };
  }
  return { ok: true, status: res.status, data: await res.json(), errorText: "", ms, aborted: false };
}

async function fetchJsonWithStatus(url, timeoutMs = 3500, extraHeaders = {}, { signal = null } = {}) {
  const t0 = Date.now();
  const timed = createTimedSignal(timeoutMs, signal);
  try {
    const res = await safeFetch(
      url,
      {
        headers: { accept: "application/json", ...extraHeaders },
        signal: timed.signal,
      },
      fetch,
      3,
    );
    return await readJsonResponse(res, t0, signal);
  } catch {
    return { ok: false, status: 0, data: null, errorText: "", ms: Date.now() - t0, aborted: Boolean(signal?.aborted) };
  } finally {
    timed.cleanup();
  }
}

function getEnvUrl(env, key, fallback = "") {
  const raw = env && typeof env[key] === "string" ? env[key].trim().replace(/\/+$/, "") : "";
  if (raw && isSafeUpstreamUrl(raw)) return raw;
  return fallback;
}

function getPencariBase(env) {
  return getEnvUrl(env, "PENCARI_BASE", "");
}

function getMonoBase(env) {
  return getEnvUrl(env, "MONO_BASE", "");
}

function getGdBase(env) {
  return getEnvUrl(env, "GD_BASE", DEFAULT_GD_BASE);
}

function getNeteaseSearchUrl(env) {
  return getEnvUrl(env, "NETEASE_SEARCH_URL", DEFAULT_NETEASE_SEARCH_URL);
}

function getNeteaseKxwaBase(env) {
  return getEnvUrl(env, "NETEASE_KXWA_BASE", getEnvUrl(env, "NETEASE_ZDDYR_BASE", DEFAULT_NETEASE_KXWA_BASE));
}

function getNeteaseBileizhenBase(env) {
  return getEnvUrl(env, "NETEASE_BILEIZHEN_BASE", DEFAULT_NETEASE_BILEIZHEN_BASE);
}

function getNeteaseJfjtBase(env) {
  return getEnvUrl(env, "NETEASE_JFJT_BASE", DEFAULT_NETEASE_JFJT_BASE);
}

function getNeteaseQijieyaBase(env) {
  return getEnvUrl(env, "NETEASE_QIJIEYA_BASE", DEFAULT_NETEASE_QIJIEYA_BASE);
}

function getKuwoSearchUrl(env) {
  return getEnvUrl(env, "KUWO_SEARCH_URL", DEFAULT_KUWO_SEARCH_URL);
}

function getKuwoHaitangwBase(env) {
  return getEnvUrl(env, "KUWO_HAITANGW_BASE", DEFAULT_KUWO_HAITANGW_BASE);
}

function getKuwoNxinxzBase(env) {
  return getEnvUrl(env, "KUWO_NXINXZ_BASE", DEFAULT_KUWO_NXINXZ_BASE);
}

function getKugouSearchUrl(env) {
  return getEnvUrl(env, "KUGOU_SEARCH_URL", DEFAULT_KUGOU_SEARCH_URL);
}

function getKugouKxwaBase(env) {
  return getEnvUrl(env, "KUGOU_KXWA_BASE", getNeteaseKxwaBase(env));
}

function getArchiveBase(env) {
  return getEnvUrl(env, "ARCHIVE_BASE", DEFAULT_ARCHIVE_BASE);
}

function normalizeAudioHref(rawUrl) {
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

function isCleanUnencryptedAudio(data, href) {
  if (!href) return false;
  const encFlag = String(data?.encrypted ?? "").trim().toLowerCase();
  if (data?.encrypted === true || data?.encrypted === 1 || encFlag === "1" || encFlag === "true") return false;
  if (String(data?.ekey || "").trim().length > 0) return false;
  if (/^(?:mflac\w*|kwm|ncm|qmc\w*|mgg\w*|kgm\w*|vpr)$/i.test(String(data?.format || "").trim())) return false;
  if (/\.(?:kwm|mflac\w*|ncm|qmc\w*|mgg\w*|kgm\w*|vpr)(\?|$)/i.test(href)) return false;
  if (/\/kwdec\.php(?:\?|$)/i.test(href)) return false;
  return true;
}

function isLosslessAudioUrl(href) {
  return /\.(flac|alac|wav|aiff)(\?|$)/i.test(String(href || ""));
}

function isExplicitLossyUrl(href) {
  return /\.(mp3|m4a|aac|ogg|opus)(\?|$)/i.test(String(href || ""));
}

function probeUrlFingerprint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`.slice(0, 180);
  } catch {
    return String(rawUrl || "").slice(0, 120);
  }
}

async function postJsonWithStatus(url, body, timeoutMs = 3000, extraHeaders = {}, { signal = null } = {}) {
  const t0 = Date.now();
  if (!isSafeUpstreamUrl(url)) {
    return { ok: false, status: 0, data: null, errorText: "", ms: 0, aborted: false };
  }
  const timed = createTimedSignal(timeoutMs, signal);
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": BROWSER_UA,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: timed.signal,
    });
    return await readJsonResponse(res, t0, signal);
  } catch {
    return { ok: false, status: 0, data: null, errorText: "", ms: Date.now() - t0, aborted: Boolean(signal?.aborted) };
  } finally {
    timed.cleanup();
  }
}

// ── NetEase Direct Lossless CDN (Non-CF Resolver Pool + GDStudio Fallback) ──

function isRetryableUpstreamStatus(status) {
  return status === 0 || status === 429 || status >= 500;
}

async function searchGdNetease(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q) return [];
  if (!ignoreCircuit && isCircuitOpen("gd")) return [];

  // Primary: NetEase direct cloudsearch API — avoids GDStudio 520s and supplies exact duration + artwork!
  const neUrl = `${getNeteaseSearchUrl(env)}?s=${encodeURIComponent(q)}&type=1&limit=6`;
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
      out.push({
        id: encodeId({ s: "gd", i: String(song.id), ...(duration ? { d: duration } : {}) }),
        title: String(song.name).trim(),
        artist: artist || "NetEase",
        album: String(song.al?.name || ""),
        ...(artworkURL ? { artworkURL } : {}),
        ...(duration ? { duration } : {}),
        format: "flac",
        audioQuality: "LOSSLESS",
        _source: "gd",
        _tier: 2,
        _kbps: 1000,
      });
    }
    if (out.length > 0) return out;
  }

  // Fallback: GDStudio search API
  const url = `${getGdBase(env)}?types=search&source=netease&name=${encodeURIComponent(q)}&count=6&pages=1`;
  let res = await fetchJsonWithStatus(url, 2200, GD_HEADERS);
  if (!res.ok && isRetryableUpstreamStatus(res.status)) {
    await new Promise((r) => setTimeout(r, 250));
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

async function resolveRedirectMirror(
  requestUrl,
  baseUrl,
  { timeoutMs, headers = { "user-agent": BROWSER_UA }, signal = null, maxHops = 1 } = {},
) {
  const t0 = Date.now();
  let currentUrl = String(requestUrl);
  const apiHost = new URL(baseUrl).hostname.replace(/\.+$/, "").toLowerCase();
  const timed = createTimedSignal(timeoutMs, signal);
  try {
    for (let hop = 0; hop < maxHops; hop += 1) {
      if (!isSafeUpstreamUrl(currentUrl)) {
        return { href: "", status: 0, ms: Date.now() - t0, endpointBroken: false, catalogMiss: false, aborted: false };
      }
      const res = await fetch(currentUrl, {
        redirect: "manual",
        headers,
        signal: timed.signal,
      });
      const ms = Date.now() - t0;
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location") || "";
        await res.body?.cancel().catch(() => {});
        if (!loc) {
          return { href: "", status: res.status, ms, endpointBroken: false, catalogMiss: true, aborted: false };
        }
        const resolved = new URL(loc, currentUrl);
        if (!isSafeUpstreamUrl(resolved.toString())) {
          return { href: "", status: 0, ms, endpointBroken: false, catalogMiss: false, aborted: false };
        }
        const currentHost = new URL(currentUrl).hostname.replace(/\.+$/, "").toLowerCase();
        const resolvedHost = resolved.hostname.replace(/\.+$/, "").toLowerCase();
        const hasAudioExt = /\.(flac|alac|wav|aiff|mp3|m4a|aac|ogg|opus)(\?|$)/i.test(resolved.pathname);
        if (/\/kwplay\.php(?:\?|$)/i.test(resolved.pathname)) {
          if (hop + 1 < maxHops) {
            currentUrl = resolved.toString();
            continue;
          }
          return { href: "", status: res.status, ms, endpointBroken: false, catalogMiss: true, aborted: false };
        }
        if ((resolvedHost === apiHost || resolvedHost === currentHost) && !hasAudioExt) {
          return { href: "", status: res.status, ms, endpointBroken: false, catalogMiss: true, aborted: false };
        }
        const href = normalizeAudioHref(resolved.toString());
        return {
          href,
          status: 200,
          ms,
          endpointBroken: false,
          catalogMiss: !href,
          aborted: false,
        };
      }
      let data = null;
      let errorText = "";
      if (res.status === 200 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
        const preview = await readErrorPreview(res);
        data = preview.data;
        errorText = preview.text;
      } else {
        await res.body?.cancel().catch(() => {});
      }
      const endpointBroken = isBrokenEndpointResponse(res.status, data, errorText);
      const isObj = Boolean(data && typeof data === "object" && !Array.isArray(data));
      if (res.status === 200 && isObj && !endpointBroken) {
        const bodyCode = extractBodyStatusCode(data);
        if (bodyCode === 429 || bodyCode >= 500) {
          return {
            href: "",
            status: bodyCode,
            ms,
            endpointBroken: false,
            catalogMiss: false,
            aborted: Boolean(signal?.aborted),
          };
        }
      }
      const catalogMiss = !endpointBroken && (res.status === 200 || (res.status === 404 && isObj));
      return {
        href: "",
        status: res.status,
        ms,
        endpointBroken,
        catalogMiss,
        aborted: Boolean(signal?.aborted),
      };
    }
    return { href: "", status: 0, ms: Date.now() - t0, endpointBroken: false, catalogMiss: false, aborted: false };
  } catch {
    return {
      href: "",
      status: 0,
      ms: Date.now() - t0,
      endpointBroken: false,
      catalogMiss: false,
      aborted: Boolean(signal?.aborted),
    };
  } finally {
    timed.cleanup();
  }
}

function classifyJsonMirrorFailure(res) {
  if (res.aborted) return { aborted: true, status: 0, endpointBroken: false, catalogMiss: false };
  const isObj = Boolean(res.data && typeof res.data === "object" && !Array.isArray(res.data));
  const endpointBroken = isBrokenEndpointResponse(res.status, res.data, res.errorText);
  if (res.status === 200 && isObj && !endpointBroken) {
    const bodyCode = extractBodyStatusCode(res.data);
    if (bodyCode === 429 || bodyCode >= 500) {
      return { aborted: false, status: bodyCode, endpointBroken: false, catalogMiss: false };
    }
  }
  const catalogMiss = !endpointBroken && isObj && (res.status === 200 || res.status === 404);
  return { aborted: false, status: res.status, endpointBroken, catalogMiss };
}

// Per-mirror health-ordered pool with hedged top-2 racing and loser cancellation.
async function runMirrorPool(
  source,
  mirrors,
  { totalBudgetMs, hedgeDelayMs = MIRROR_HEDGE_DELAY_MS, maxMirrors = 0, allowLastResort = true, ctx = null } = {},
) {
  const t0 = Date.now();
  const now = Date.now();
  const healthy = [];
  const cooling = [];
  for (const m of mirrors) {
    if (m.pinned || !isMirrorCoolingDown(source, m.name, now)) {
      healthy.push(m);
    } else {
      cooling.push(m);
    }
  }
  healthy.sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return getMirrorScore(source, a.name, now) - getMirrorScore(source, b.name, now);
  });
  cooling.sort((a, b) => {
    const ca = mirrorStats.get(mirrorKey(source, a.name))?.cooldownUntil || 0;
    const cb = mirrorStats.get(mirrorKey(source, b.name))?.cooldownUntil || 0;
    return ca - cb;
  });

  const baseActive = healthy.length > 0 ? healthy : allowLastResort ? cooling.slice(0, 2) : [];
  const active = maxMirrors > 0 ? baseActive.slice(0, maxMirrors) : baseActive;
  const lastResort = allowLastResort && healthy.length > 0 ? cooling.slice(0, 1) : [];

  let bestLossy = null;
  let hadTransportError = false;
  let hadHealthyCatalogMiss = false;
  let failureStatus = 0;

  const remainingMs = (cap) => {
    const rem = totalBudgetMs - (Date.now() - t0);
    return rem >= 350 ? Math.min(cap, rem) : 0;
  };

  const applyOutcome = (mirror, out) => {
    if (!out || out.skipped || out.aborted) return null;
    const ms = out.ms || 0;
    if (out.doc?.url) {
      recordMirrorResult(source, mirror.name, ms, true, out.status || 200);
      if (out.doc._losslessCandidate) {
        const { _losslessCandidate, ...cleanDoc } = out.doc;
        return cleanDoc;
      }
      if (!bestLossy || (Number(out.doc.br) || 0) > (Number(bestLossy.br) || 0)) {
        const { _losslessCandidate, ...cleanDoc } = out.doc;
        bestLossy = cleanDoc;
      }
      hadHealthyCatalogMiss = true;
      return null;
    }
    if (out.endpointBroken) {
      recordMirrorResult(source, mirror.name, ms, false, out.status, { endpointBroken: true });
      hadTransportError = true;
      if (out.status === 429 || failureStatus !== 429) failureStatus = out.status;
      return null;
    }
    if (isRetryableUpstreamStatus(out.status)) {
      recordMirrorResult(source, mirror.name, ms, false, out.status);
      hadTransportError = true;
      if (out.status === 429 || failureStatus !== 429) failureStatus = out.status;
      return null;
    }
    if (out.catalogMiss) {
      recordMirrorResult(source, mirror.name, ms, true, out.status || 200);
      hadHealthyCatalogMiss = true;
      return null;
    }
    recordMirrorResult(source, mirror.name, ms, false, out.status);
    hadTransportError = true;
    if (out.status && failureStatus !== 429) failureStatus = out.status;
    return null;
  };

  const invokeMirror = (mirror, signal) => {
    const timeout = remainingMs(mirror.timeoutMs || 2200);
    if (!timeout) return Promise.resolve({ doc: null, status: 0, ms: 0, skipped: true });
    return Promise.resolve()
      .then(() => mirror.run(timeout, signal))
      .catch(() => ({ doc: null, status: 0, ms: 0, aborted: Boolean(signal?.aborted) }));
  };

  const trackAborted = (promise) => {
    const settled = promise.catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(settled);
    }
  };

  // Phase A: Hedged race on top 2 healthy mirrors (staggered by hedgeDelayMs).
  let nextIdx = 0;
  if (active.length >= 2 && hedgeDelayMs > 0) {
    const m0 = active[0];
    const m1 = active[1];
    const ctrl0 = new AbortController();
    const p0 = invokeMirror(m0, ctrl0.signal);
    const HEDGE_TICK = Symbol("hedge");
    const first = await raceWithTimeout(p0, hedgeDelayMs, HEDGE_TICK);
    if (first !== HEDGE_TICK) {
      const winner0 = applyOutcome(m0, first);
      if (winner0) {
        recordSourceLatency(source, Date.now() - t0, true, first.status || 200, ctx, "stream");
        return winner0;
      }
      nextIdx = 1;
    } else if (Date.now() - t0 < totalBudgetMs) {
      const ctrl1 = new AbortController();
      const p1 = invokeMirror(m1, ctrl1.signal);
      nextIdx = 2;
      const tagged0 = p0.then((out) => ({ slot: 0, mirror: m0, out }));
      const tagged1 = p1.then((out) => ({ slot: 1, mirror: m1, out }));
      const firstDone = await Promise.race([tagged0, tagged1]);
      const winnerA = applyOutcome(firstDone.mirror, firstDone.out);
      if (winnerA) {
        const loserCtrl = firstDone.slot === 0 ? ctrl1 : ctrl0;
        const loserPromise = firstDone.slot === 0 ? p1 : p0;
        try {
          loserCtrl.abort();
        } catch {
          // ignore
        }
        trackAborted(loserPromise);
        recordSourceLatency(source, Date.now() - t0, true, firstDone.out.status || 200, ctx, "stream");
        return winnerA;
      }
      const secondPromise = firstDone.slot === 0 ? tagged1 : tagged0;
      const waitRem = Math.max(0, totalBudgetMs - (Date.now() - t0));
      const SECOND_TIMEOUT = Symbol("second_timeout");
      const secondDone =
        waitRem >= 100 ? await raceWithTimeout(secondPromise, waitRem, SECOND_TIMEOUT) : SECOND_TIMEOUT;
      if (secondDone === SECOND_TIMEOUT) {
        const slowCtrl = firstDone.slot === 0 ? ctrl1 : ctrl0;
        try {
          slowCtrl.abort();
        } catch {
          // ignore
        }
        trackAborted(secondPromise);
      } else {
        const winnerB = applyOutcome(secondDone.mirror, secondDone.out);
        if (winnerB) {
          recordSourceLatency(source, Date.now() - t0, true, secondDone.out.status || 200, ctx, "stream");
          return winnerB;
        }
      }
    } else {
      try {
        ctrl0.abort();
      } catch {
        // ignore
      }
      trackAborted(p0);
      nextIdx = active.length;
    }
  }

  // Phase B: Sequential fallback across remaining active mirrors.
  for (let i = nextIdx; i < active.length; i += 1) {
    if (Date.now() - t0 >= totalBudgetMs) break;
    const mirror = active[i];
    const out = await invokeMirror(mirror, null);
    if (out.skipped) break;
    const winner = applyOutcome(mirror, out);
    if (winner) {
      recordSourceLatency(source, Date.now() - t0, true, out.status || 200, ctx, "stream");
      return winner;
    }
  }

  // Phase C: Last-resort probe of 1 cooling mirror only if every healthy mirror errored out.
  if (!bestLossy && !hadHealthyCatalogMiss && lastResort.length > 0 && Date.now() - t0 < totalBudgetMs) {
    const mirror = lastResort[0];
    const out = await invokeMirror(mirror, null);
    if (!out.skipped) {
      const winner = applyOutcome(mirror, out);
      if (winner) {
        recordSourceLatency(source, Date.now() - t0, true, out.status || 200, ctx, "stream");
        return winner;
      }
    }
  }

  if (bestLossy) {
    recordSourceLatency(source, Date.now() - t0, true, 200, ctx, "stream");
    return bestLossy;
  }
  if (hadTransportError && !hadHealthyCatalogMiss) {
    recordSourceLatency(source, Date.now() - t0, false, failureStatus, ctx, "stream");
  }
  return null;
}

function parseBitrateKbps(rawBr) {
  const brMatch = /^\s*(\d+)/.exec(String(rawBr ?? ""));
  const rawNum = brMatch ? Number(brMatch[1]) : 0;
  return rawNum > 10000 ? Math.round(rawNum / 1000) : rawNum;
}

function redirectMirrorOutcome(out, buildDoc, { data = null, requireNonLossy = false, elapsedMs = null } = {}) {
  const ms = elapsedMs ?? out.ms;
  if (out.href && isCleanUnencryptedAudio(data, out.href) && (!requireNonLossy || !isExplicitLossyUrl(out.href))) {
    return { doc: buildDoc(out.href), status: 200, ms };
  }
  return {
    doc: null,
    status: out.status,
    ms,
    endpointBroken: out.endpointBroken,
    catalogMiss: Boolean(out.href) || out.catalogMiss,
    aborted: out.aborted,
  };
}

async function resolveGdNetease(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, ctx = null, env = null } = {},
) {
  const encId = encodeURIComponent(id);
  const totalBudgetMs = prewarm ? 3000 : hasFallback ? 4800 : 8000;
  const fallbackBr = preferFastCd ? 950 : 1800;
  const hasCustomGdBase = getGdBase(env) !== DEFAULT_GD_BASE;
  const buildDoc = (href, rawBr = 0, extra = {}) => {
    const parsedBr = parseBitrateKbps(rawBr);
    const isFlac = isLosslessAudioUrl(href);
    const isLossy = isExplicitLossyUrl(href);
    const br = parsedBr > 0 ? parsedBr : isFlac ? fallbackBr : isLossy ? 320 : fallbackBr;
    return { ...extra, url: href, br, _losslessCandidate: isFlac || (!isLossy && br >= MIN_LOSSLESS_FLAC_KBPS) };
  };

  const mirrors = [
    {
      name: "kxwa",
      timeoutMs: 2100,
      run: async (timeout, signal) => {
        const quality = preferFastCd ? "flac" : "hires";
        const url = `${getNeteaseKxwaBase(env)}/?source=wy&songmid=${encId}&quality=${quality}`;
        const res = await fetchJsonWithStatus(url, timeout, { "user-agent": LX_MUSIC_UA }, { signal });
        if (res.ok && res.data?.code === 200) {
          const href = normalizeAudioHref(res.data?.url);
          if (isCleanUnencryptedAudio(res.data, href)) {
            return { doc: buildDoc(href, res.data?.br), status: res.status, ms: res.ms };
          }
        }
        return { doc: null, ms: res.ms, ...classifyJsonMirrorFailure(res) };
      },
    },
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
  ];

  return runMirrorPool("gd", mirrors, {
    totalBudgetMs,
    maxMirrors: prewarm ? 2 : 0,
    allowLastResort: !prewarm,
    ctx,
  });
}

async function getCachedDirectDoc(
  source,
  id,
  ctx,
  resolver,
  { preferFastCd = false, hasFallback = false, prewarm = false, edgeCacheEnabled = true, env = null } = {},
) {
  const key = `${source}-stream:${preferFastCd ? "cd" : "hr"}:${encodeURIComponent(id)}`;
  return cached(key, TTL_GD_URL_MS, () => resolver(id, { preferFastCd, hasFallback, prewarm, ctx, env }), {
    ctx,
    edgeCacheEnabled,
    shouldCache: (v) => Boolean(v?.url),
  });
}

function getGdDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("gd", id, ctx, resolveGdNetease, opts);
}

// ── Kuwo Direct Lossless CDN (Independent Catalog) ──────────────────────────

function decodeHtmlEntities(text) {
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

export function cleanKuwoArtist(raw) {
  // Decode HTML entities and literal \u0026 BEFORE splitting Kuwo's '&' multi-artist delimiter!
  return decodeHtmlEntities(raw)
    .replace(/\s*&\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

const KUWO_VARIANT_PRESERVE_RE =
  /(?:\b(?:off\s*-?\s*vocal|vocal\s*off|less\s*vocal|without\s*vocal|instrumental|karaoke|backing\s*track|minus\s*one|originally\s+performed\s+by|in\s+the\s+style\s+of|made\s+famous\s+by|tribute\s+to|drumless|a\s*capella|acapella|sped\s+up|slowed|live|bootleg|tv\s*-?\s*size|anime\s*-?\s*size|game\s*-?\s*size|short\s+ver(?:sion)?)\b|(?:^|[^\p{L}\p{N}])inst\.?(?=$|[^\p{L}\p{N}])|伴奏|纯音乐|无人声|消音|翻自|カラオケ|インスト(?:ゥ?ル?メンタル|(?=$|[^\p{Script=Katakana}ー]))|オフ[・\s]?[ボヴ]ーカル|ボーカルオフ|歌なし|ボーカルなし|テレビサイズ|アニメサイズ|ゲームサイズ|ショート\s*(?:サイズ|バージョン|ver\.?)|TV版|动画版)/giu;

function hasVariantTagInText(text, tag) {
  if (!text || !tag) return false;
  if (CJK_CHAR_RE.test(tag)) return text.toLowerCase().includes(tag.toLowerCase());
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "iu").test(text);
}

export function cleanKuwoTitle(raw) {
  const full = decodeHtmlEntities(raw);
  const preservedTags = [];
  const stripAndPreserve = (text, re) =>
    text.replace(re, (match) => {
      // Exclude show/movie titles inside 《...》 when scanning for variant tags like "(Live)" or "(Minus One)".
      const scanText = match.replace(/《[^》]*》/gu, " ");
      for (const m of scanText.matchAll(KUWO_VARIANT_PRESERVE_RE)) {
        const cleanedTag = m[0].replace(/^[^\p{L}\p{N}]+/u, "").trim();
        if (cleanedTag) preservedTags.push(cleanedTag);
      }
      return "";
    });
  let stripped = stripAndPreserve(full, /\s*[-–—]\s*《[^》]*》.*$/u);
  stripped = stripAndPreserve(
    stripped,
    /\s*[（(][^）)]*(?:TV动画|片尾曲|片头曲|插曲|主题曲|电影|剧场版)[^）)]*[）)]\s*$/u,
  );
  let decoded = stripped.replace(/\s+/g, " ").trim() || full;
  for (const tag of preservedTags) {
    if (!hasVariantTagInText(decoded, tag)) {
      decoded = `${decoded} (${tag})`;
    }
  }
  return cleanTrackTitle(decoded);
}

// Convert Kuwo's single-quoted JS-style pseudo-JSON to strict JSON without eval.
export function parseKuwoJson(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_KUWO_SEARCH_BYTES) return null;
  if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to single-quote normalization.
  }
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const code = ch.charCodeAt(0);
    if (inSingle) {
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) break;
        if (next.charCodeAt(0) < 0x20) {
          out += " ";
          i += 1;
        } else if (next === "'") {
          out += "'";
          i += 1;
        } else if (next === '"') {
          out += '\\"';
          i += 1;
        } else if (/["\\/bfnrtu]/.test(next)) {
          out += ch + next;
          i += 1;
        } else {
          out += "\\\\" + next;
          i += 1;
        }
      } else if (ch === "'") {
        out += '"';
        inSingle = false;
      } else if (ch === '"') {
        out += '\\"';
      } else if (code < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
    } else if (inDouble) {
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) break;
        if (next.charCodeAt(0) < 0x20) {
          out += " ";
          i += 1;
        } else if (next === "'") {
          out += "'";
          i += 1;
        } else if (/["\\/bfnrtu]/.test(next)) {
          out += ch + next;
          i += 1;
        } else {
          out += "\\\\" + next;
          i += 1;
        }
      } else if (ch === '"') {
        out += '"';
        inDouble = false;
      } else if (code < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
    } else if (ch === "'") {
      out += '"';
      inSingle = true;
    } else if (ch === '"') {
      out += '"';
      inDouble = true;
    } else {
      out += ch;
    }
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function buildKuwoArtworkUrl(rawPic) {
  const pic = String(rawPic || "").trim();
  if (!pic) return undefined;
  if (/^https?:\/\//i.test(pic)) {
    const upgraded = pic.replace(/^http:\/\//i, "https://");
    return isSafeUpstreamUrl(upgraded) ? upgraded : undefined;
  }
  if (pic.includes("..") || pic.includes("\\") || !/^[a-z0-9/._-]+$/i.test(pic)) return undefined;
  const clean = pic.replace(/^\/+/, "").replace(/^120\//, "300/");
  if (!clean || clean === "." || clean.endsWith("/")) return undefined;
  return `https://img4.kuwo.cn/star/albumcover/${clean}`;
}

async function searchKuwo(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q || (!ignoreCircuit && isCircuitOpen("kw"))) return [];
  const base = getKuwoSearchUrl(env);
  const url = new URL(base);
  url.searchParams.set("all", q);
  url.searchParams.set("ft", "music");
  url.searchParams.set("rformat", "json");
  url.searchParams.set("encoding", "utf8");
  url.searchParams.set("pn", "0");
  url.searchParams.set("rn", "6");
  url.searchParams.set("vipver", "1");

  const t0 = Date.now();
  let parsed = null;
  let status = 0;
  try {
    const res = await safeFetch(
      url,
      {
        headers: { "user-agent": BROWSER_UA },
        signal: AbortSignal.timeout(4500),
      },
      fetch,
      3,
    );
    status = res.status;
    if (res.ok) {
      const capped = await readCappedBytes(res, MAX_KUWO_SEARCH_BYTES);
      parsed = parseKuwoJson(new TextDecoder().decode(capped));
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    status = 0;
  }
  const ms = Date.now() - t0;
  const rows = Array.isArray(parsed?.abslist) ? parsed.abslist : null;
  const validResponse = Boolean(rows || (parsed && ("TOTAL" in parsed || "HIT" in parsed)));
  recordSourceLatency("kw", ms, validResponse, status, ctx, "search");
  if (!rows || rows.length === 0) return [];

  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const dcId = String(item.DC_TARGETID || "").trim();
    const rid = String(item.MUSICRID || "").replace(/^MUSIC_/i, "").trim();
    const rawId = dcId && dcId !== "0" ? dcId : rid;
    // Prefer SONGNAME over NAME: Kuwo strips take markers like "(Off Vocal)" / "(Anime Size)" from NAME!
    const rawName = String(item.SONGNAME || item.NAME || "").trim();
    if (!rawId || !rawName) continue;
    const formats = String(item.FORMATS || "");
    const minfo = String(item.MINFO || "");
    const hasFlac = /\b(?:AL|HIR|EX)?FLAC\b/i.test(formats) || /format:flac/i.test(minfo);
    // Kuwo resolver targets lossless FLAC only; skip MP3-only rows so they don't 404 on /stream.
    if (!hasFlac) continue;

    const title = cleanKuwoTitle(rawName);
    if (!title) continue;
    const artist = cleanKuwoArtist(item.ARTIST || "Kuwo");
    const album = decodeHtmlEntities(item.ALBUM || "");
    const duration = durationSeconds(item.DURATION, { isMs: false });
    const artworkURL = buildKuwoArtworkUrl(item.web_albumpic_short) || buildKuwoArtworkUrl(item.hts_MVPIC);

    let kbps = 950;
    const sizeMatch = /format:flac,size:([\d.]+)\s*Mb/i.exec(minfo);
    if (sizeMatch && duration > 0) {
      const est = estimateKbps(Number(sizeMatch[1]) * 1024 * 1024, duration);
      if (est > 0) kbps = est;
    }

    out.push({
      id: encodeId({ s: "kw", i: rawId, ...(duration ? { d: duration } : {}) }),
      title,
      artist: artist || "Kuwo",
      album,
      ...(artworkURL ? { artworkURL } : {}),
      ...(duration ? { duration } : {}),
      format: "flac",
      audioQuality: kbps >= HIRES_KBPS_THRESHOLD ? "HI_RES_LOSSLESS" : "LOSSLESS",
      _source: "kw",
      _tier: 2,
      _kbps: kbps,
    });
  }
  return out;
}

async function resolveKuwo(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, ctx = null, env = null } = {},
) {
  const encId = encodeURIComponent(id);
  const totalBudgetMs = prewarm ? 3200 : hasFallback ? 4200 : 6200;
  const buildKwDoc = (href, rawBr) => ({
    url: href,
    br: parseBitrateKbps(rawBr) || 950,
    _losslessCandidate: true,
  });
  const jsonKuwoMirror = (name, baseUrl, timeoutMs) => ({
    name,
    timeoutMs,
    run: async (timeout, signal) => {
      const url = `${baseUrl}?id=${encId}&level=lossless&type=json`;
      const res = await fetchJsonWithStatus(url, timeout, { "user-agent": BROWSER_UA }, { signal });
      const payload = res.data?.data || res.data;
      const href = res.ok ? normalizeAudioHref(payload?.url) : "";
      if (isCleanUnencryptedAudio(payload, href) && !isExplicitLossyUrl(href)) {
        return { doc: buildKwDoc(href, payload?.br), status: res.status, ms: res.ms };
      }
      return { doc: null, ms: res.ms, ...classifyJsonMirrorFailure(res) };
    },
  });

  const mirrors = [
    {
      name: "kxwa",
      timeoutMs: hasFallback ? 2400 : 3200,
      run: async (timeout, signal) => {
        const t0 = Date.now();
        const base = getNeteaseKxwaBase(env);
        const url = `${base}/?source=kw&songmid=${encId}&quality=flac`;
        const res = await fetchJsonWithStatus(url, Math.min(timeout, 2200), { "user-agent": LX_MUSIC_UA }, { signal });
        if (res.ok && res.data?.code === 200) {
          const href = normalizeAudioHref(res.data?.url);
          if (isCleanUnencryptedAudio(res.data, href) && !isExplicitLossyUrl(href)) {
            if (/\/kwplay\.php(?:\?|$)/i.test(href)) {
              const unwrapRem = timeout - (Date.now() - t0);
              if (unwrapRem < 250) {
                return { doc: null, status: 0, ms: Date.now() - t0, aborted: Boolean(signal?.aborted) };
              }
              const unwrapped = await resolveRedirectMirror(href, base, {
                timeoutMs: unwrapRem,
                headers: { "user-agent": LX_MUSIC_UA },
                signal,
                maxHops: 2,
              });
              return redirectMirrorOutcome(unwrapped, (uHref) => buildKwDoc(uHref, res.data?.br), {
                data: res.data,
                requireNonLossy: true,
                elapsedMs: Date.now() - t0,
              });
            }
            return { doc: buildKwDoc(href, res.data?.br), status: res.status, ms: Date.now() - t0 };
          }
        }
        return { doc: null, ms: Date.now() - t0, ...classifyJsonMirrorFailure(res) };
      },
    },
    jsonKuwoMirror("haitangw", getKuwoHaitangwBase(env), hasFallback ? 2400 : 3400),
    jsonKuwoMirror("nxinxz", getKuwoNxinxzBase(env), hasFallback ? 2400 : 3600),
  ];

  return runMirrorPool("kw", mirrors, {
    totalBudgetMs,
    maxMirrors: prewarm ? 2 : 0,
    allowLastResort: !prewarm,
    ctx,
  });
}

function getKwDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("kw", id, ctx, resolveKuwo, opts);
}

// ── Kugou Direct Lossless CDN (Official Search + LX Mirror Pool) ────────────

export function cleanKugouArtist(raw) {
  return decodeHtmlEntities(raw)
    .replace(/\s*、\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildKugouArtworkUrl(rawCover) {
  const raw = String(rawCover || "").trim();
  if (!raw) return undefined;
  const sized = raw.replace(/\{size\}/gi, "400").replace(/^http:\/\//i, "https://");
  if (!/^https:\/\//i.test(sized) || sized.includes("{") || sized.includes("}")) return undefined;
  return isSafeUpstreamUrl(sized) ? sized : undefined;
}

async function searchKugou(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!q || (!ignoreCircuit && isCircuitOpen("kg"))) return [];
  const base = getKugouSearchUrl(env);
  const sep = base.includes("?") ? "&" : "?";
  // Kugou mobile search requires %20-encoded spaces (URLSearchParams '+' breaks matching).
  const url = `${base}${sep}format=json&keyword=${encodeURIComponent(q)}&page=1&pagesize=6`;
  const res = await fetchJsonWithStatus(url, 3200, { "user-agent": BROWSER_UA });
  const apiOk = res.data?.status === 1 || (res.data?.status === undefined && !Number(res.data?.errcode));
  const rows = res.ok && apiOk && Array.isArray(res.data?.data?.info) ? res.data.data.info : null;
  const validResponse = Boolean(res.ok && apiOk && (rows || res.data?.status === 1));
  recordSourceLatency("kg", res.ms, validResponse, res.status, ctx, "search");
  if (!rows || rows.length === 0) return [];

  const out = [];
  for (const item of rows) {
    if (!item || typeof item !== "object") continue;
    const hash = String(item.hash || "").trim();
    const sqhash = String(item.sqhash || "").trim();
    const rawName = String(item.songname || item.songname_original || "").trim();
    // Gate on sqhash: reliably indicates lossless FLAC availability and avoids MP3-only rows.
    if (!hash || !sqhash || !rawName || !isSafeSegmentId(hash, 256)) continue;

    const title = cleanKuwoTitle(rawName);
    if (!title) continue;
    const artist = cleanKugouArtist(item.singername || "Kugou");
    const album = decodeHtmlEntities(item.album_name || "");
    const duration = durationSeconds(item.duration, { isMs: false });
    const artworkURL =
      buildKugouArtworkUrl(item.trans_param?.union_cover) || buildKugouArtworkUrl(item.album_sizable_cover);

    const sqSize = Number(item.sqfilesize) || 0;
    const kbps = (sqSize > 0 && duration > 0 ? estimateKbps(sqSize, duration) : 0) || 950;

    out.push({
      id: encodeId({ s: "kg", i: hash, ...(duration ? { d: duration } : {}) }),
      title,
      artist: artist || "Kugou",
      album,
      ...(artworkURL ? { artworkURL } : {}),
      ...(duration ? { duration } : {}),
      format: "flac",
      audioQuality: kbps >= HIRES_KBPS_THRESHOLD ? "HI_RES_LOSSLESS" : "LOSSLESS",
      _source: "kg",
      _tier: 2,
      _kbps: kbps,
    });
  }
  return out;
}

async function resolveKugou(
  id,
  { preferFastCd = false, hasFallback = false, prewarm = false, ctx = null, env = null } = {},
) {
  const encId = encodeURIComponent(id);
  const totalBudgetMs = prewarm ? 2800 : hasFallback ? 3600 : 5200;
  const extractCleanFlac = (res) => {
    if (!res.ok || res.data?.code !== 200) return null;
    const href = normalizeAudioHref(res.data?.url);
    const fmt = String(res.data?.format || "").trim().toLowerCase();
    if (
      !href ||
      !isCleanUnencryptedAudio(res.data, href) ||
      isExplicitLossyUrl(href) ||
      HQ_LOSSY_FORMAT_RE.test(fmt)
    ) {
      return null;
    }
    return {
      url: href,
      br: parseBitrateKbps(res.data?.br) || 950,
      _losslessCandidate: true,
    };
  };

  const mirrors = [
    {
      name: "kxwa",
      timeoutMs: hasFallback ? 2600 : 3600,
      run: async (timeout, signal) => {
        const t0 = Date.now();
        const base = getKugouKxwaBase(env);
        const requestedQuality = preferFastCd ? "flac" : "hires";
        const firstUrl = `${base}/?source=kg&songmid=${encId}&quality=${requestedQuality}`;
        const res = await fetchJsonWithStatus(
          firstUrl,
          Math.min(timeout, 2400),
          { "user-agent": LX_MUSIC_UA },
          { signal },
        );
        const doc = extractCleanFlac(res);
        if (doc) {
          return { doc, status: res.status, ms: Date.now() - t0 };
        }
        const fail = classifyJsonMirrorFailure(res);
        // kxwa silently downgrades Kugou quality=hires to 128k MP3 when only 16-bit FLAC exists; retry quality=flac on catalog misses only.
        if (requestedQuality === "hires" && fail.catalogMiss) {
          const rem = timeout - (Date.now() - t0);
          if (rem >= 350) {
            const flacUrl = `${base}/?source=kg&songmid=${encId}&quality=flac`;
            const resFlac = await fetchJsonWithStatus(
              flacUrl,
              Math.min(rem, 2200),
              { "user-agent": LX_MUSIC_UA },
              { signal },
            );
            const flacDoc = extractCleanFlac(resFlac);
            if (flacDoc) {
              return { doc: flacDoc, status: resFlac.status, ms: Date.now() - t0 };
            }
            return { doc: null, ms: Date.now() - t0, ...classifyJsonMirrorFailure(resFlac) };
          }
        }
        return { doc: null, ms: Date.now() - t0, ...fail };
      },
    },
  ];

  return runMirrorPool("kg", mirrors, {
    totalBudgetMs,
    maxMirrors: prewarm ? 1 : 0,
    allowLastResort: !prewarm,
    ctx,
  });
}

function getKgDoc(id, ctx, opts = {}) {
  return getCachedDirectDoc("kg", id, ctx, resolveKugou, opts);
}

// ── PencariMusic (Fast-Fail + Edge-Cached Hybrid Aligned Self-Healing Proxy) ──

// PencariMusic JSON metadata lookup uses kind="search" on 200 success (never clears audio
// streamFailures), and kind="stream" on 503/timeout failure so dead /stream/{pmId} opens the circuit!
async function resolvePencari(
  id,
  { avoidBadHosts = true, ctx = null, env = null, timeoutMs = REFRESH_DOC_TIMEOUT_MS } = {},
) {
  const base = getPencariBase(env);
  if (!base) return null;
  const url = `${base}/stream/${encodeURIComponent(id)}`;
  const first = await fetchJsonWithStatus(url, timeoutMs);
  if (first.ok && first.data?.url) {
    recordSourceLatency("pm", first.ms, true, first.status, ctx, "search");
    if (!avoidBadHosts || !isBadHost(first.data.url)) return first.data;
    const rotated = await fetchJsonWithStatus(url, Math.min(timeoutMs, 3500));
    if (rotated.ok && rotated.data?.url) return rotated.data;
    return first.data;
  }
  if (first.status === 404 || first.status === 400) return null;

  await new Promise((resolve) => setTimeout(resolve, 250));
  const retry = await fetchJsonWithStatus(url, Math.min(timeoutMs, 3500));
  if (retry.ok && retry.data?.url) {
    recordSourceLatency("pm", first.ms + retry.ms, true, retry.status, ctx, "search");
    return retry.data;
  }
  if (!retry.ok && retry.status !== 404 && retry.status !== 400) {
    // PencariMusic /stream/{id} 503/timeout is often per-track ("origin is busy"); record as "search"
    // so two busy sibling IDs on one song don't immediately trip pm's audio circuit for all other tracks.
    recordSourceLatency("pm", first.ms + retry.ms, false, retry.status, ctx, "search");
  }
  return null;
}

async function getPencariDoc(
  id,
  ctx,
  { forceRefresh = false, env = null, timeoutMs = REFRESH_DOC_TIMEOUT_MS, edgeCacheEnabled = true } = {},
) {
  const key = `pm-stream:${encodeURIComponent(id)}`;
  if (forceRefresh) {
    deleteL1(key);
    const fresh = await resolvePencari(id, { avoidBadHosts: true, ctx, env, timeoutMs });
    if (fresh?.url) {
      setL1(key, fresh, TTL_STREAM_URL_MS);
      if (edgeCacheEnabled) {
        putEdgeCache(key, { __v: fresh, __exp: Date.now() + TTL_STREAM_URL_MS }, TTL_STREAM_URL_MS, ctx);
      }
    } else if (edgeCacheEnabled) {
      deleteEdgeCache(key, ctx);
    }
    return fresh;
  }
  return cached(key, TTL_STREAM_URL_MS, () => resolvePencari(id, { ctx, env, timeoutMs }), {
    ctx,
    shouldCache: (v) => Boolean(v?.url),
    edgeCacheEnabled,
  });
}

function updateCachedPencariSize(id, doc, verifiedTotal, ctx, edgeCacheEnabled = true) {
  if (!doc?.url || !verifiedTotal || doc.size === verifiedTotal) return;
  const key = `pm-stream:${encodeURIComponent(id)}`;
  const updated = { ...doc, size: verifiedTotal };
  setL1(key, updated, TTL_STREAM_URL_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(key, { __v: updated, __exp: Date.now() + TTL_STREAM_URL_MS }, TTL_STREAM_URL_MS, ctx);
  }
}

function readWithTimeout(reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Upstream chunk read stalled"));
    }, timeoutMs);
    reader.read().then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// Hybrid fixed-grid bounds:
// - Block 0: [0 .. 512 KiB - 1] (fast start)
// - Blocks 1..(maxCachedBlocks-1): fixed 4 MiB aligned blocks (cached at edge for fast resumes)
// - Tail (offset >= cachedLimit): single pass-through span [offset .. end] so we NEVER breach
//   Cloudflare Workers' 50-subrequest limit even on 300 MiB Hi-Res tracks!
export function getBlockBounds(
  offset,
  totalSize,
  firstBlockBytes = FIRST_BLOCK_BYTES,
  blockBytes = ALIGNED_BLOCK_BYTES,
  maxCachedBlocks = MAX_CACHED_BLOCKS,
) {
  // Single pass-through stream when block caching is disabled (e.g., *.workers.dev).
  if (maxCachedBlocks <= 0) {
    return {
      blockIdx: -1,
      blockStart: offset,
      blockEnd: totalSize - 1,
      cacheable: false,
    };
  }
  if (offset < firstBlockBytes) {
    return {
      blockIdx: 0,
      blockStart: 0,
      blockEnd: Math.min(totalSize - 1, firstBlockBytes - 1),
      cacheable: true,
    };
  }
  const rel = offset - firstBlockBytes;
  const idx = Math.floor(rel / blockBytes);
  const blockIdx = 1 + idx;
  if (blockIdx >= maxCachedBlocks) {
    return {
      blockIdx: -1,
      blockStart: offset,
      blockEnd: totalSize - 1,
      cacheable: false,
    };
  }
  const blockStart = firstBlockBytes + idx * blockBytes;
  return {
    blockIdx,
    blockStart,
    blockEnd: Math.min(totalSize - 1, blockStart + blockBytes - 1),
    cacheable: true,
  };
}

function normalizeCachedBlock(hit) {
  if (!hit) return null;
  if (hit instanceof Uint8Array) return { bytes: hit, totalSize: 0 };
  if (hit.bytes instanceof Uint8Array) return { bytes: hit.bytes, totalSize: Number(hit.totalSize) || 0 };
  return null;
}

function isValidUpstreamRange(res, expectedStart, expectedEnd, totalSize) {
  const ct = (res.headers.get("content-type") || "").trim();
  if (ct && !SAFE_AUDIO_CT_RE.test(ct)) return false;
  if (res.status === 200) {
    return expectedStart === 0 && (totalSize <= 0 || expectedEnd === totalSize - 1);
  }
  if (res.status !== 206) return false;
  const cr = parseContentRangeHeader(res.headers.get("content-range"));
  // If upstream omitted Content-Range (rare in mocks), accept; if present, verify exact start!
  if (cr && cr.start !== expectedStart) return false;
  return true;
}

function parseUnsatisfiableTotal(contentRange) {
  if (!contentRange) return 0;
  const m = /^bytes\s+\*\/(\d+)$/i.exec(contentRange.trim());
  const n = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

// Open the first Range request AND verify real audio bytes flow within a tight shared budget
// BEFORE returning HTTP 206. Reconciles real upstream totalSize from Content-Range / 200 Content-Length.
export async function openFirstSegment({
  initialDoc,
  start,
  end,
  openEnded = false,
  totalSize,
  trackId,
  refreshDoc,
  fetchFn = fetch,
  getCachedBlock = getEdgeAudioBlock,
  firstBlockBytes = FIRST_BLOCK_BYTES,
  blockBytes = ALIGNED_BLOCK_BYTES,
  maxCachedBlocks = MAX_CACHED_BLOCKS,
  attemptBudgetMs = INITIAL_ATTEMPT_BUDGET_MS,
  ctx = null,
}) {
  const { blockIdx, blockStart, blockEnd, cacheable } = getBlockBounds(
    start,
    totalSize,
    firstBlockBytes,
    blockBytes,
    maxCachedBlocks,
  );
  const expectedBlockLen = blockEnd - blockStart + 1;
  const origSegEnd = Math.min(end, blockEnd);

  if (cacheable && getCachedBlock) {
    const hit = normalizeCachedBlock(await getCachedBlock(trackId, blockIdx).catch(() => null));
    if (hit && hit.bytes.byteLength === expectedBlockLen) {
      const reconciledTotal = hit.totalSize > 0 ? hit.totalSize : totalSize;
      const effBounds = getBlockBounds(start, reconciledTotal, firstBlockBytes, blockBytes, maxCachedBlocks);
      const effReqEnd = openEnded ? reconciledTotal - 1 : Math.min(end, reconciledTotal - 1);
      const effSegEnd = Math.min(effReqEnd, effBounds.blockEnd);
      if (hit.bytes.byteLength === effBounds.blockEnd - effBounds.blockStart + 1) {
        const slice = hit.bytes.subarray(start - effBounds.blockStart, effSegEnd - effBounds.blockStart + 1);
        return { ok: true, cachedSlice: slice, segEnd: effSegEnd, totalSize: reconciledTotal, doc: initialDoc };
      }
    }
  }

  let currentDoc = initialDoc;
  // Rotate immediately before attempt 0 if the cached URL is on a known degraded host.
  if (currentDoc?.url && isBadHost(currentDoc.url)) {
    const fresh = await refreshDoc(trackId, REFRESH_DOC_TIMEOUT_MS).catch(() => null);
    if (fresh?.url) currentDoc = fresh;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const targetUrl = currentDoc?.url;
    if (!targetUrl || !isSafeUpstreamUrl(targetUrl)) {
      if (attempt === 0) {
        const fresh = await refreshDoc(trackId, REFRESH_DOC_TIMEOUT_MS).catch(() => null);
        if (fresh?.url) currentDoc = fresh;
        continue;
      }
      break;
    }
    const t0 = Date.now();
    const budget = attempt === 0 ? attemptBudgetMs : Math.min(attemptBudgetMs, RETRY_ATTEMPT_BUDGET_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    let reader = null;
    try {
      const res = await safeFetch(
        targetUrl,
        {
          headers: { range: `bytes=${start}-${origSegEnd}` },
          signal: controller.signal,
        },
        fetchFn,
      );
      // Upstream 416 means reportedSize was inflated; reconcile real total without penalizing host.
      if (res.status === 416) {
        clearTimeout(timer);
        const realTotal = parseUnsatisfiableTotal(res.headers.get("content-range"));
        await res.body?.cancel().catch(() => {});
        return { ok: false, status: 416, totalSize: realTotal, doc: currentDoc };
      }
      if (isValidUpstreamRange(res, start, origSegEnd, totalSize) && res.body) {
        const cr = parseContentRangeHeader(res.headers.get("content-range"));
        const cl = res.status === 200 ? Number(res.headers.get("content-length")) || 0 : 0;
        const verifiedTotal = cr && cr.total > 0 ? cr.total : cl > 0 ? cl : totalSize;
        const reconciledBounds = getBlockBounds(
          start,
          verifiedTotal,
          firstBlockBytes,
          blockBytes,
          maxCachedBlocks,
        );
        const reconciledReqEnd = openEnded ? verifiedTotal - 1 : Math.min(end, verifiedTotal - 1);
        const reconciledSegEnd = Math.min(reconciledReqEnd, reconciledBounds.blockEnd);
        const upstreamEnd = Math.min(
          reconciledSegEnd,
          cr ? Math.min(origSegEnd, cr.end) : origSegEnd,
        );
        const remainingMs = Math.max(25, budget - (Date.now() - t0));
        reader = res.body.getReader();
        const firstRead = await readWithTimeout(reader, remainingMs);
        clearTimeout(timer);
        if (!firstRead.done && firstRead.value && firstRead.value.byteLength > 0) {
          recordSourceLatency("pm", Date.now() - t0, true, res.status, ctx, "stream");
          return {
            ok: true,
            reader,
            firstBytes: firstRead.value,
            controller,
            sourceUrl: targetUrl,
            segEnd: reconciledSegEnd,
            upstreamEnd,
            blockIdx: reconciledBounds.blockIdx,
            blockStart: reconciledBounds.blockStart,
            blockEnd: reconciledBounds.blockEnd,
            cacheable: reconciledBounds.cacheable,
            totalSize: verifiedTotal,
            doc: currentDoc,
          };
        }
        await reader.cancel().catch(() => {});
      } else {
        clearTimeout(timer);
        await res.body?.cancel().catch(() => {});
      }
      markBadHost(targetUrl);
      recordSourceLatency("pm", Date.now() - t0, false, res.status, ctx, "stream");
    } catch {
      clearTimeout(timer);
      controller.abort();
      await reader?.cancel().catch(() => {});
      markBadHost(targetUrl);
      recordSourceLatency("pm", Date.now() - t0, false, 0, ctx, "stream");
    }

    if (attempt === 0) {
      const fresh = await refreshDoc(trackId, REFRESH_DOC_TIMEOUT_MS).catch(() => null);
      if (fresh?.url) currentDoc = fresh;
    }
  }

  return { ok: false, status: 503 };
}

// Stateful chunk-by-chunk backpressure stream:
// - Yields after every enqueued chunk (never buffers 50-300 MiB tails into Worker RAM)
// - Windowed activeReadMs resets every 4 MiB on tails so late trickles are caught and pauses are safe
// - Never poisons badHosts / streamFailures when client cancels, seeks, or skips
// - Handles shortened upstream Content-Range chunks cleanly without blacklisting healthy CDNs
export function createAlignedHealingStream({
  firstSegment,
  start,
  end,
  totalSize,
  trackId,
  durationSec = 0,
  refreshDoc,
  fetchFn = fetch,
  getCachedBlock = getEdgeAudioBlock,
  putCachedBlock = putEdgeAudioBlock,
  ctx = null,
  onFlacHeader,
  firstBlockBytes = FIRST_BLOCK_BYTES,
  blockBytes = ALIGNED_BLOCK_BYTES,
  maxCachedBlocks = MAX_CACHED_BLOCKS,
  fetchTimeoutMs = CHUNK_FETCH_TIMEOUT_MS,
  readStallMs = CHUNK_READ_STALL_MS,
  minBytesPerSec = MIN_STREAM_BYTES_PER_SEC,
  throughputGraceMs = THROUGHPUT_GRACE_MS,
}) {
  let cursor = start;
  let currentDoc = firstSegment.doc;
  let pendingFirst = firstSegment;
  let cancelled = false;
  let prefetchState = null; // { blockIdx, url, controller, promise }
  let activeClaimedPrefetch = null; // tracks in-flight claimed prefetch during await so cancel() aborts it
  let active = null;
  let headerCaptured = start !== 0;

  const dropPrefetch = () => {
    if (!prefetchState) return;
    const prev = prefetchState;
    prefetchState = null;
    try {
      prev.controller?.abort();
    } catch {
      // ignore
    }
    prev.promise
      .then((pre) => pre?.response?.body?.cancel().catch(() => {}))
      .catch(() => {});
  };

  const closeActiveReader = async (abort = false) => {
    if (!active) return;
    const ctrl = active.controller;
    const rdr = active.reader;
    active.controller = null;
    active.reader = null;
    if (abort) {
      try {
        ctrl?.abort();
      } catch {
        // ignore
      }
    }
    if (rdr) {
      await rdr.cancel().catch(() => {});
    }
  };

  const assertFastEnough = (state, remainingInBlock) => {
    if (remainingInBlock <= 0) return;
    if (state.activeReadMs >= throughputGraceMs && (state.bytesInBlock * 1000) / state.activeReadMs < minBytesPerSec) {
      throw new Error(`Upstream stream too slow (${Math.round((state.bytesInBlock * 8) / state.activeReadMs)} kbps)`);
    }
    // Sliding window reset every 4 MiB on large pass-through tails so late trickle stalls are caught.
    if (state.blockIdx === -1 && state.bytesInBlock >= THROUGHPUT_WINDOW_BYTES) {
      state.bytesInBlock = 0;
      state.activeReadMs = 0;
    }
  };

  const schedulePrefetch = (nextOffset) => {
    if (cancelled || nextOffset > end || !currentDoc?.url || !isSafeUpstreamUrl(currentDoc.url)) return;
    const next = getBlockBounds(nextOffset, totalSize, firstBlockBytes, blockBytes, maxCachedBlocks);
    if (!next.cacheable) return;
    const urlAtSchedule = currentDoc.url;
    if (prefetchState && prefetchState.blockIdx === next.blockIdx && prefetchState.url === urlAtSchedule) {
      return;
    }
    dropPrefetch();

    const segEnd = Math.min(end, next.blockEnd);
    const expectedBlockLen = next.blockEnd - next.blockStart + 1;
    const ctrl = new AbortController();

    const p = (async () => {
      if (getCachedBlock) {
        const hit = normalizeCachedBlock(await getCachedBlock(trackId, next.blockIdx).catch(() => null));
        if (hit && hit.bytes.byteLength === expectedBlockLen) {
          return { cached: hit.bytes, ...next, segEnd, url: urlAtSchedule };
        }
      }
      if (cancelled || !currentDoc?.url || currentDoc.url !== urlAtSchedule) return null;
      const timer = setTimeout(() => ctrl.abort(), fetchTimeoutMs);
      try {
        const res = await safeFetch(
          urlAtSchedule,
          {
            headers: { range: `bytes=${nextOffset}-${segEnd}` },
            signal: ctrl.signal,
          },
          fetchFn,
        );
        clearTimeout(timer);
        if (isValidUpstreamRange(res, nextOffset, segEnd, totalSize) && res.body) {
          const cr = parseContentRangeHeader(res.headers.get("content-range"));
          const upstreamEnd = cr ? Math.min(segEnd, cr.end) : segEnd;
          return {
            response: res,
            controller: ctrl,
            upstreamEnd,
            reqStart: nextOffset,
          };
        }
        await res.body?.cancel().catch(() => {});
      } catch {
        clearTimeout(timer);
      }
      return null;
    })();
    prefetchState = { blockIdx: next.blockIdx, url: urlAtSchedule, controller: ctrl, promise: p };
  };

  const rotateNode = async () => {
    const fresh = await refreshDoc(trackId, REFRESH_DOC_TIMEOUT_MS).catch(() => null);
    if (fresh?.url && isSafeUpstreamUrl(fresh.url)) currentDoc = fresh;
  };

  const enqueueChunk = (controller, state, rawValue) => {
    const remaining = state.segEnd - cursor + 1;
    const slice = rawValue.byteLength > remaining ? rawValue.subarray(0, remaining) : rawValue;
    if (state.blockBuf) state.blockBuf.set(slice, cursor - state.blockStart);
    if (state.headerBuf && state.headerLen < state.headerBuf.byteLength) {
      const take = Math.min(state.headerBuf.byteLength - state.headerLen, slice.byteLength);
      state.headerBuf.set(slice.subarray(0, take), state.headerLen);
      state.headerLen += take;
      const needed = Math.max(26, getId3v2Offset(state.headerBuf.subarray(0, state.headerLen)) + 26);
      if (state.headerLen >= needed || state.headerLen >= state.headerBuf.byteLength) {
        headerCaptured = true;
        const parsed = parseFlacHeader(state.headerBuf.subarray(0, state.headerLen), totalSize, durationSec);
        if (parsed && onFlacHeader) onFlacHeader(parsed);
        state.headerBuf = null;
      }
    }
    controller.enqueue(slice);
    cursor += slice.byteLength;
    state.bytesInBlock += slice.byteLength;
  };

  const finalizeBlockIfComplete = async (controller) => {
    if (!active || cursor <= active.segEnd) return false;
    const completed = active;
    active = null;
    try {
      await completed.reader?.cancel().catch(() => {});
    } catch {
      // ignore
    }
    if (completed.blockBuf && cursor - completed.blockStart === completed.expectedBlockLen) {
      putCachedBlock(trackId, completed.blockIdx, completed.blockBuf, ctx, totalSize);
    }
    if (cursor > end && !cancelled) controller.close();
    return true;
  };

  const openRangeForActive = async (state) => {
    if (cancelled) return false;
    const targetUrl = currentDoc?.url;
    if (!targetUrl || !isSafeUpstreamUrl(targetUrl)) {
      throw new Error("No valid upstream URL");
    }
    const ctrl = new AbortController();
    state.controller = ctrl;
    state.sourceUrl = targetUrl;
    const t0 = Date.now();
    const fetchTimer = setTimeout(() => ctrl.abort(), fetchTimeoutMs);
    try {
      const res = await safeFetch(
        targetUrl,
        {
          headers: { range: `bytes=${cursor}-${state.segEnd}` },
          signal: ctrl.signal,
        },
        fetchFn,
      );
      clearTimeout(fetchTimer);
      if (cancelled) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      if (!isValidUpstreamRange(res, cursor, state.segEnd, totalSize) || !res.body) {
        await res.body?.cancel().catch(() => {});
        markBadHost(targetUrl);
        recordSourceLatency("pm", Date.now() - t0, false, res.status, ctx, "stream");
        throw new Error(`Upstream HTTP ${res.status}`);
      }
      const cr = parseContentRangeHeader(res.headers.get("content-range"));
      state.upstreamEnd = cr ? Math.min(state.segEnd, cr.end) : state.segEnd;
      state.reader = res.body.getReader();
      state.bytesInBlock = 0;
      state.activeReadMs = 0;
      recordSourceLatency("pm", Date.now() - t0, true, res.status, ctx, "stream");
      return true;
    } catch (err) {
      clearTimeout(fetchTimer);
      if (cancelled) return false;
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
      state.controller = null;
      markBadHost(targetUrl);
      recordSourceLatency("pm", Date.now() - t0, false, 0, ctx, "stream");
      throw err;
    }
  };

  const recoverActiveReader = async (
    state,
    err,
    { cleanShortRange = false, alreadyRecorded = false } = {},
  ) => {
    if (cancelled) {
      await closeActiveReader(true);
      return false;
    }
    const maxCont = state.blockIdx === -1 ? MAX_SHORT_RANGE_CONTINUATIONS_TAIL : MAX_SHORT_RANGE_CONTINUATIONS;
    if (cleanShortRange && state.continuations < maxCont) {
      await closeActiveReader(false);
      if (cancelled) return false;
      state.continuations += 1;
      try {
        return await openRangeForActive(state);
      } catch (contErr) {
        err = contErr;
        alreadyRecorded = true;
      }
    }

    await closeActiveReader(true);
    if (cancelled) return false;
    // Avoid double-counting streamFailures when openRangeForActive already recorded the failure.
    if (!alreadyRecorded) {
      markBadHost(state.sourceUrl || currentDoc?.url);
      recordSourceLatency("pm", state.activeReadMs || readStallMs, false, 0, ctx, "stream");
    }
    dropPrefetch();

    let lastErr = err || new Error("Upstream stream failed");
    while (state.retriesUsed < MAX_CHUNK_RETRIES && !cancelled && cursor <= state.segEnd) {
      state.retriesUsed += 1;
      const prevUrl = currentDoc?.url;
      await rotateNode();
      if (cancelled) return false;
      if (currentDoc?.url === prevUrl) {
        await new Promise((r) => setTimeout(r, 350));
        if (cancelled) return false;
      }
      state.continuations = 0;
      try {
        const opened = await openRangeForActive(state);
        if (opened) return true;
        if (cancelled) return false;
      } catch (retryErr) {
        lastErr = retryErr;
      }
    }

    if (!cancelled) {
      dropPrefetch();
      await closeActiveReader(true);
      active = null;
      throw lastErr;
    }
    return false;
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        while (!cancelled) {
          if (cursor > end) {
            if (!cancelled) controller.close();
            return;
          }

          // 1. Drain firstSegment once (either warm cache hit or already-opened eager reader).
          if (pendingFirst) {
            const first = pendingFirst;
            pendingFirst = null;
            schedulePrefetch(first.segEnd + 1);

            if (first.cachedSlice) {
              if (!headerCaptured && start === 0 && first.cachedSlice.byteLength >= 22) {
                headerCaptured = true;
                const parsed = parseFlacHeader(first.cachedSlice, totalSize, durationSec);
                if (parsed && onFlacHeader) onFlacHeader(parsed);
              }
              controller.enqueue(first.cachedSlice);
              cursor = first.segEnd + 1;
              if (cursor > end && !cancelled) controller.close();
              return;
            }

            if (first.reader) {
              const expectedBlockLen = first.blockEnd - first.blockStart + 1;
              const canCache =
                first.cacheable &&
                Boolean(putCachedBlock) &&
                cursor === first.blockStart &&
                first.segEnd === first.blockEnd;
              active = {
                reader: first.reader,
                controller: first.controller,
                sourceUrl: first.sourceUrl || currentDoc?.url,
                blockIdx: first.blockIdx,
                blockStart: first.blockStart,
                blockEnd: first.blockEnd,
                expectedBlockLen,
                segEnd: first.segEnd,
                upstreamEnd: first.upstreamEnd ?? first.segEnd,
                blockBuf: canCache ? new Uint8Array(expectedBlockLen) : null,
                bytesInBlock: 0,
                activeReadMs: 0,
                headerBuf: !headerCaptured ? new Uint8Array(4096) : null,
                headerLen: 0,
                continuations: 0,
                retriesUsed: 0,
              };
              if (first.firstBytes && first.firstBytes.byteLength > 0 && cursor <= active.segEnd) {
                enqueueChunk(controller, active, first.firstBytes);
                await finalizeBlockIfComplete(controller);
                return;
              }
            }
          }

          // 2. If no active block state, initialize the next block (claimedPrefetch -> cache -> fetch).
          if (!active) {
            const { blockIdx, blockStart, blockEnd, cacheable } = getBlockBounds(
              cursor,
              totalSize,
              firstBlockBytes,
              blockBytes,
              maxCachedBlocks,
            );
            const expectedBlockLen = blockEnd - blockStart + 1;
            const segStart = cursor;
            const segEnd = Math.min(end, blockEnd);

            // Claim existing prefetch for `blockIdx` BEFORE scheduling `blockIdx + 1`.
            const claimedPrefetch =
              prefetchState && cacheable && prefetchState.blockIdx === blockIdx ? prefetchState : null;
            if (claimedPrefetch) prefetchState = null;

            schedulePrefetch(segEnd + 1);

            const canCacheFullBlock =
              cacheable && Boolean(putCachedBlock) && segStart === blockStart && segEnd === blockEnd;
            const state = {
              reader: null,
              controller: null,
              sourceUrl: currentDoc?.url,
              blockIdx,
              blockStart,
              blockEnd,
              expectedBlockLen,
              segEnd,
              upstreamEnd: segEnd,
              blockBuf: canCacheFullBlock ? new Uint8Array(expectedBlockLen) : null,
              bytesInBlock: 0,
              activeReadMs: 0,
              headerBuf: null,
              headerLen: 0,
              continuations: 0,
              retriesUsed: 0,
            };

            if (claimedPrefetch) {
              const preUrl = claimedPrefetch.url;
              activeClaimedPrefetch = claimedPrefetch;
              let pre = null;
              try {
                pre = await claimedPrefetch.promise;
              } finally {
                if (activeClaimedPrefetch === claimedPrefetch) activeClaimedPrefetch = null;
              }
              if (cancelled) {
                if (pre?.response?.body) await pre.response.body.cancel().catch(() => {});
                return;
              }
              if (pre?.cached) {
                const slice = pre.cached.subarray(segStart - blockStart, segEnd - blockStart + 1);
                controller.enqueue(slice);
                cursor = segEnd + 1;
                if (cursor > end && !cancelled) controller.close();
                return;
              }
              if (
                pre?.response?.body &&
                pre.reqStart === cursor &&
                preUrl === currentDoc?.url &&
                !isBadHost(preUrl)
              ) {
                state.reader = pre.response.body.getReader();
                state.controller = pre.controller;
                state.sourceUrl = preUrl;
                state.upstreamEnd = pre.upstreamEnd ?? segEnd;
                active = state;
              } else if (pre?.response?.body) {
                try {
                  pre.controller?.abort();
                } catch {
                  // ignore
                }
                await pre.response.body.cancel().catch(() => {});
              }
            } else if (cacheable && getCachedBlock) {
              // Skip duplicate getCachedBlock when claimedPrefetch already checked cache.
              const hit = normalizeCachedBlock(await getCachedBlock(trackId, blockIdx).catch(() => null));
              if (cancelled) return;
              if (hit && hit.bytes.byteLength === expectedBlockLen) {
                const slice = hit.bytes.subarray(segStart - blockStart, segEnd - blockStart + 1);
                controller.enqueue(slice);
                cursor = segEnd + 1;
                if (cursor > end && !cancelled) controller.close();
                return;
              }
            }

            if (cancelled) return;
            if (!active) {
              active = state;
              try {
                const opened = await openRangeForActive(active);
                if (!opened) return;
              } catch (openErr) {
                const recovered = await recoverActiveReader(active, openErr, { alreadyRecorded: true });
                if (!recovered) return;
              }
            }
          }

          // 3. Pull ONE chunk from `active.reader`, enqueue, and yield for backpressure!
          const readStart = Date.now();
          let result;
          try {
            result = await readWithTimeout(active.reader, readStallMs);
          } catch (readErr) {
            if (cancelled) {
              await closeActiveReader(true);
              return;
            }
            active.activeReadMs += Date.now() - readStart;
            const recovered = await recoverActiveReader(active, readErr);
            if (!recovered) return;
            continue;
          }

          if (cancelled) {
            await closeActiveReader(true);
            return;
          }
          active.activeReadMs += Date.now() - readStart;

          if (result.done) {
            if (cursor > active.segEnd) {
              await finalizeBlockIfComplete(controller);
              return;
            }
            const cleanShortRange = cursor > active.upstreamEnd && active.upstreamEnd < active.segEnd;
            const recovered = await recoverActiveReader(active, new Error("Upstream closed early"), {
              cleanShortRange,
            });
            if (!recovered) return;
            continue;
          }

          if (!result.value || result.value.byteLength === 0) continue;

          enqueueChunk(controller, active, result.value);
          const remainingInBlock = active.segEnd - cursor + 1;
          try {
            assertFastEnough(active, remainingInBlock);
          } catch (slowErr) {
            await recoverActiveReader(active, slowErr);
            return;
          }

          await finalizeBlockIfComplete(controller);
          return;
        }
      } catch (fatalErr) {
        dropPrefetch();
        await closeActiveReader(true);
        active = null;
        if (!cancelled) {
          controller.error(fatalErr);
        }
      }
    },
    cancel() {
      cancelled = true;
      if (pendingFirst) {
        const pf = pendingFirst;
        pendingFirst = null;
        try {
          pf.controller?.abort();
        } catch {
          // ignore
        }
        pf.reader?.cancel().catch(() => {});
      }
      if (activeClaimedPrefetch) {
        const cp = activeClaimedPrefetch;
        activeClaimedPrefetch = null;
        try {
          cp.controller?.abort();
        } catch {
          // ignore
        }
        cp.promise
          .then((pre) => pre?.response?.body?.cancel().catch(() => {}))
          .catch(() => {});
      }
      closeActiveReader(true).catch(() => {});
      active = null;
      dropPrefetch();
    },
  });
}

// ── Internet Archive & Monochrome & Pencari Search Adapters ─────────────────

function queryTerms(q) {
  return q
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}'-]/gu, ""))
    .filter(Boolean)
    .slice(0, 5)
    .map((word) => `"${word}"`);
}

function pickBestArchiveFlac(files, targetTokens) {
  const flacs = files.filter((f) => f && /\.flac$/i.test(f.name || "") && !f.private);
  if (!flacs.length) return null;

  let best = flacs[0];
  let bestScore = -Infinity;

  for (const file of flacs) {
    let score = file.source === "original" ? 20 : 0;
    const len = parseFloat(file.length) || 0;
    if (len >= 30) score += 10;
    else if (len > 0 && len < 20) score -= 15;

    if (targetTokens.length) {
      const hay = normalizeText(`${file.title || ""} ${file.name || ""}`);
      const hits = targetTokens.filter((t) => hay.includes(t)).length;
      score += hits * 25;
    }

    if (score > bestScore) {
      bestScore = score;
      best = file;
    }
  }
  return best;
}

async function searchArchive(q, targetTitle = "", ctx = null, { ignoreCircuit = false, env = null } = {}) {
  if (!ignoreCircuit && isCircuitOpen("ia")) return [];
  const archiveBase = getArchiveBase(env);
  const url = new URL(`${archiveBase}/advancedsearch.php`);
  const terms = queryTerms(q);
  url.searchParams.set(
    "q",
    terms.length
      ? `${terms.join(" AND ")} AND mediatype:audio AND format:FLAC`
      : "mediatype:audio AND format:FLAC",
  );
  for (const field of ["identifier", "title", "creator"]) {
    url.searchParams.append("fl[]", field);
  }
  url.searchParams.append("sort[]", "downloads desc");
  url.searchParams.set("rows", "3");
  url.searchParams.set("output", "json");

  const searchRes = await fetchJsonWithStatus(url, 2200);
  const rawItems = searchRes.data?.response?.docs ?? [];
  if (!searchRes.ok || !rawItems.length) {
    recordSourceLatency("ia", searchRes.ms, searchRes.ok, searchRes.status, ctx, "search");
    return [];
  }

  const targetTokens = tokenize(targetTitle || q);
  const allowLong = /\b(mix|set|concert|live|full\s+album|podcast|episode)\b/i.test(`${q} ${targetTitle}`);
  // Pre-filter Archive items by query token overlap before fetching /metadata (saves 1-3 subrequests).
  const items = targetTokens.length
    ? rawItems.filter((item) => {
        const hay = normalizeText(`${item.title || ""} ${Array.isArray(item.creator) ? item.creator.join(" ") : item.creator || ""}`);
        return targetTokens.some((t) => hay.includes(t));
      })
    : rawItems;

  if (!items.length) {
    recordSourceLatency("ia", searchRes.ms, true, searchRes.status, ctx, "search");
    return [];
  }

  let metaSuccesses = 0;
  let maxMetaMs = 0;
  let lastMetaStatus = 200;
  const rows = await Promise.all(
    items.slice(0, 2).map(async (item) => {
      const metaRes = await fetchJsonWithStatus(
        `${archiveBase}/metadata/${encodeURIComponent(item.identifier)}`,
        1800,
      );
      if (metaRes.ms > maxMetaMs) maxMetaMs = metaRes.ms;
      if (!metaRes.ok) {
        if (metaRes.status) lastMetaStatus = metaRes.status;
        return null;
      }
      metaSuccesses += 1;
      const files = Array.isArray(metaRes.data?.files) ? metaRes.data.files : [];
      const file = pickBestArchiveFlac(files, targetTokens);
      if (!file) return null;

      // Archive file.length is always in seconds; filter out unrelated multi-hour shows/podcasts.
      const duration = durationSeconds(parseFloat(file.length) || 0, { isMs: false });
      if (!allowLong && duration > MAX_ARCHIVE_TRACK_SEC) return null;

      const kbps = estimateKbps(file.size, duration);
      const isHiRes = kbps >= HIRES_KBPS_THRESHOLD;
      const artist = Array.isArray(item.creator)
        ? item.creator.join(", ")
        : file.creator || item.creator;
      const filename = file.name.split("/").pop() || file.name;
      const title =
        (file.title && String(file.title).trim()) ||
        cleanTrackTitle(filename) ||
        item.title ||
        filename;

      return {
        id: encodeId({ s: "ia", i: item.identifier, f: file.name, d: duration || undefined }),
        title,
        artist: String(artist || "Internet Archive"),
        album: String(file.album || item.title || "Internet Archive"),
        artworkURL: `${archiveBase}/services/img/${encodeURIComponent(item.identifier)}`,
        duration: duration || undefined,
        format: "flac",
        audioQuality: isHiRes ? "HI_RES_LOSSLESS" : "LOSSLESS",
        _source: "ia",
        _tier: isHiRes ? 2 : 3,
        _kbps: kbps,
      };
    }),
  );

  // Report metadata failures into ia telemetry so broken /metadata endpoints aren't masked.
  recordSourceLatency(
    "ia",
    searchRes.ms + maxMetaMs,
    metaSuccesses > 0,
    metaSuccesses > 0 ? 200 : lastMetaStatus,
    ctx,
    "search",
  );
  return rows.filter(Boolean);
}

async function searchMonochrome(q, ctx = null, { ignoreCircuit = false, env = null } = {}) {
  const monoBase = getMonoBase(env);
  if (!q || !monoBase || (!ignoreCircuit && isCircuitOpen("mono"))) return [];
  const url = new URL(`${monoBase}/search/tracks`);
  url.searchParams.set("q", q);
  url.searchParams.set("limit", "6");
  const res = await fetchJsonWithStatus(url, 2600);
  recordSourceLatency("mono", res.ms, res.ok, res.status, ctx, "search");
  const rows = res.data?.tracks ?? res.data?.data?.tracks ?? [];
  if (!Array.isArray(rows)) return [];

  const results = [];
  for (const t of rows) {
    if (!t || (t.id == null && t.trackId == null) || !(t.title || t.name) || t.playable === false) {
      continue;
    }
    const rawId = String(t.id ?? t.trackId);
    const rawArtwork = typeof t.artwork === "string"
      ? t.artwork
      : typeof t.artworkURL === "string"
        ? t.artworkURL
        : "";
    const artworkURL = rawArtwork
      ? rawArtwork.startsWith("http")
        ? rawArtwork
        : `${monoBase}${rawArtwork}`
      : t.album?.cover
        ? `https://resources.tidal.com/images/${String(t.album.cover).replace(/-/g, "/")}/640x640.jpg`
        : undefined;
    const duration = durationSeconds(t.duration);
    results.push({
      id: encodeId({ s: "mono", i: rawId, d: duration || undefined }),
      title: String(t.title ?? t.name).trim(),
      artist: String(
        (Array.isArray(t.artistNames) ? t.artistNames.join(", ") : t.artistNames) ||
          t.artist ||
          "Monochrome",
      ),
      album: String(t.albumTitle || t.releaseTitle || t.album?.title || ""),
      artworkURL,
      duration: duration || undefined,
      format: "flac",
      audioQuality: "LOSSLESS",
      _source: "mono",
      _tier: 3,
      _kbps: 0,
    });
  }
  return results;
}

async function searchPencari(
  q,
  { preferFastCd = true, strictOnly = false, ignoreCircuit = false, env = null } = {},
  ctx = null,
) {
  if (!q || (!ignoreCircuit && isCircuitOpen("pm"))) return [];
  const base = getPencariBase(env);
  if (!base) return [];
  const url = new URL(`${base}/search`);
  url.searchParams.set("q", q);
  const res = await fetchJsonWithStatus(url, 4500);
  recordSourceLatency("pm", res.ms, res.ok, res.status, ctx, "search");
  const rows = res.data?.tracks;
  if (!Array.isArray(rows)) return [];

  const out = [];
  for (const t of rows) {
    if (!t?.id || !t.title) continue;
    const fmt = String(t.format || "").toLowerCase();
    const aq = String(t.audioQuality || "");
    const mode = String(t.audioMode || "");
    const modes = Array.isArray(t.audioModes) ? t.audioModes : [];

    // Skip Atmos/spatial formats — addon prioritizes pure FLAC / Lossless.
    if (t.atmos === true || ATMOS_SKIP_RE.test(`${fmt} ${aq} ${mode} ${modes.join(" ")}`)) {
      continue;
    }

    // Treat duration === 0 / "" as missing so durationMs is still used.
    const duration =
      Number(t.duration) > 0
        ? durationSeconds(t.duration, { isMs: false })
        : durationSeconds(t.durationMs, { isMs: true });
    const kbps = estimateKbps(t.size, duration);

    let tier;
    let formatOut = fmt;
    let qualityOut = "LOSSLESS";

    if (fmt === "flac") {
      if (kbps > 0 && kbps < 300) continue;
      const isHiRes = kbps >= HIRES_KBPS_THRESHOLD || /hi[-_ ]?res|24[-_ ]?bit/i.test(aq);
      tier = preferFastCd ? (isHiRes ? 2 : 1) : isHiRes ? 1 : 2;
      qualityOut = isHiRes ? "HI_RES_LOSSLESS" : "LOSSLESS";
    } else if (!strictOnly && LOSSLESS_FORMAT_RE.test(fmt)) {
      if (kbps > 0 && kbps < 300) continue;
      tier = 4;
      qualityOut = kbps >= HIRES_KBPS_THRESHOLD ? "HI_RES_LOSSLESS" : "LOSSLESS";
    } else if (!strictOnly && fmt === "m4a" && /lossless/i.test(aq) && (kbps === 0 || kbps >= MIN_LOSSLESS_M4A_KBPS)) {
      tier = 4;
      formatOut = "alac";
      qualityOut = kbps >= HIRES_KBPS_THRESHOLD ? "HI_RES_LOSSLESS" : "LOSSLESS";
    } else if (!strictOnly && HQ_LOSSY_FORMAT_RE.test(fmt) && kbps >= MIN_HQ_LOSSY_KBPS) {
      tier = 6;
      formatOut = fmt === "m4a" ? "aac" : fmt;
      qualityOut = "HIGH";
    } else {
      continue;
    }

    const artworkURL =
      t.artworkURL && !PLACEHOLDER_ART_RE.test(t.artworkURL) ? t.artworkURL : undefined;

    out.push({
      id: encodeId({ s: "pm", i: String(t.id), d: duration || undefined }),
      title: cleanTrackTitle(t.title),
      artist: String(t.artist || "PencariMusic"),
      album: String(t.album || ""),
      artworkURL,
      duration: duration || undefined,
      format: formatOut,
      audioQuality: qualityOut,
      _source: "pm",
      _tier: tier,
      _kbps: kbps,
    });
  }
  return out;
}

// ── Speed-First & FLAC-First Ranking + Cross-Source Failover Embedding ──────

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
  const qLower = `${q} ${title}`.toLowerCase();
  const prepared = candidates.map((track) => {
    const normTitle = normalizeText(track.title);
    const primArtist = primaryArtist(track.artist);
    const tLower = `${track.title || ""} ${track.album || ""}`.toLowerCase();
    const hasPenalty = PENALTY_TAG_REGEXES.some((re) => re.test(tLower) && !re.test(qLower));
    return { track, normTitle, primArtist, hasPenalty };
  });

  // Prefer non-penalized studio tracks when seeding artByKey / durByKey.
  const artByKey = new Map();
  const durByKey = new Map();
  for (const pass of [false, true]) {
    for (const { track, normTitle, primArtist, hasPenalty } of prepared) {
      if (!normTitle || hasPenalty !== pass) continue;
      const key = `${normTitle}|${primArtist}`;
      if (track.artworkURL && !artByKey.has(key)) artByKey.set(key, track.artworkURL);
      if (track.duration && !durByKey.has(key)) durByKey.set(key, track.duration);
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
    const betterKbps =
      preferFastCd && track._tier < 6
        ? (track._kbps || Infinity) < (existing?.track._kbps || Infinity)
        : (track._kbps || 0) > (existing?.track._kbps || 0);
    if (
      !existing ||
      track._tier < existing.track._tier ||
      (track._tier === existing.track._tier && betterKbps)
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
  for (const { track, normTitle, primArtist, hasPenalty } of dedupedList) {
    if (!normTitle) continue;
    const keyBase = `${normTitle}|${primArtist}`;
    // Use raw track.duration (not durByKey-inherited) and skip penalized cuts so outlier cuts cannot get false corroboration.
    if (!hasPenalty && track._source) {
      const list = sourcesBySong.get(keyBase) ?? [];
      list.push({ source: track._source, duration: track.duration || 0 });
      sourcesBySong.set(keyBase, list);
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
    .map(({ track, normTitle, primArtist }) => {
      const keyBase = normTitle ? `${normTitle}|${primArtist}` : "";
      const artworkURL = track.artworkURL || (keyBase ? artByKey.get(keyBase) : undefined);
      const duration = track.duration || (keyBase ? durByKey.get(keyBase) : undefined);
      const rawDuration = track.duration || 0;
      let corroboratedSources = 1;
      if (keyBase) {
        const matchedSources = new Set(track._source ? [track._source] : []);
        for (const entry of sourcesBySong.get(keyBase) ?? []) {
          if (rawDuration > 0) {
            if (entry.duration > 0 && Math.abs(rawDuration - entry.duration) <= MAX_FALLBACK_DURATION_DRIFT_SEC) {
              matchedSources.add(entry.source);
            }
          } else {
            matchedSources.add(entry.source);
          }
        }
        corroboratedSources = Math.max(1, matchedSources.size);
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
      const enriched = {
        ...track,
        ...(artworkURL ? { artworkURL } : {}),
        ...(duration ? { duration } : {}),
      };
      return {
        track: enriched,
        normTitle,
        primArtist,
        rel,
        relBand,
        speedMs,
        corroboratedSources,
        isNonFlac,
        isLossyFallback,
        missingDuration,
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
    // BitChord's TrackMatcher.withinSeconds() rejects tracks with missing duration during strictLength!
    if (a.missingDuration !== b.missingDuration) return a.missingDuration - b.missingDuration;
    if (a.speedMs !== b.speedMs) return a.speedMs - b.speedMs;
    if (a.corroboratedSources !== b.corroboratedSources) return b.corroboratedSources - a.corroboratedSources;
    if (a.track._tier !== b.track._tier) return a.track._tier - b.track._tier;
    if ((b.track._kbps || 0) !== (a.track._kbps || 0)) {
      return preferFastCd && !a.isLossyFallback
        ? (a.track._kbps || Infinity) - (b.track._kbps || Infinity)
        : (b.track._kbps || 0) - (a.track._kbps || 0);
    }
    return b.rel - a.rel;
  });

  const fallbacksBySong = new Map();
  for (const { track, normTitle, primArtist } of scored) {
    if (!track.id || !normTitle) continue;
    const dec = decodeId(track.id);
    if (!isValidSourceRef(dec)) continue;
    const src = dec.s || "ia";
    const songKey = `${normTitle}|${primArtist}`;
    const list = fallbacksBySong.get(songKey) ?? [];
    list.push({
      ref: {
        s: src,
        i: dec.i,
        ...(dec.f ? { f: dec.f } : {}),
        ...(dec.d ? { d: dec.d } : {}),
      },
      duration: track.duration || dec.d || 0,
    });
    fallbacksBySong.set(songKey, list);
  }

  const directCdnBySong = new Map();
  for (const item of scored) {
    if (!item.normTitle || item.isLossyFallback || item.isNonFlac) continue;
    const src = item.track._source;
    if (src !== "gd" && src !== "kw" && src !== "kg") continue;
    const songKey = `${item.normTitle}|${item.primArtist}`;
    const durs = directCdnBySong.get(songKey) ?? [];
    durs.push(item.track.duration || 0);
    directCdnBySong.set(songKey, durs);
  }
  // Keep slow-proxy `pm` embedded in direct-CDN `fb` failover chains, but don't emit a redundant
  // top-level `pm` row when a fast direct CDN (`gd`/`kw`) already covers the same song/cut.
  const visibleScored = scored.filter((item) => {
    if (item.track._source !== "pm" || !item.normTitle) return true;
    const directDurs = directCdnBySong.get(`${item.normTitle}|${item.primArtist}`);
    if (!directDurs) return true;
    const pmDur = item.track.duration || 0;
    return !directDurs.some((d) => !d || !pmDur || Math.abs(d - pmDur) <= MAX_FALLBACK_DURATION_DRIFT_SEC);
  });

  return visibleScored.slice(0, MAX_SEARCH_RESULTS).map(({ track, normTitle, primArtist }) => {
    const { _source, _tier, _kbps, ...wireTrack } = track;
    if (wireTrack.id && normTitle) {
      const dec = decodeId(wireTrack.id);
      if (isValidSourceRef(dec)) {
        const src = dec.s || "ia";
        const songKey = `${normTitle}|${primArtist}`;
        const trackDur = wireTrack.duration || dec.d || 0;
        const seenSrc = new Set([src]);
        const seenRef = new Set([`${src}:${dec.i}`]);
        const alts = [];
        const rawCands = fallbacksBySong.get(songKey) ?? [];
        // Keep speed-first source order among duration-verified matches (<= 3s) so a 1s rounding
        // difference never promotes slow-proxy `pm` ahead of fast direct CDNs (`gd`/`kw`).
        const cands =
          trackDur > 0
            ? [...rawCands].sort((a, b) => {
                const aHasDur = a.duration > 0 ? 0 : 1;
                const bHasDur = b.duration > 0 ? 0 : 1;
                return aHasDur - bHasDur;
              })
            : rawCands;
        const tryAdd = (cand, requireNewSource) => {
          const candSrc = cand.ref.s || "ia";
          const refKey = `${candSrc}:${cand.ref.i}`;
          if (seenRef.has(refKey)) return;
          if (requireNewSource && seenSrc.has(candSrc)) return;
          // Require tight duration proximity (<= 3s) so two distinct cuts of the same song never cross-failover.
          if (trackDur > 0 && cand.duration > 0 && Math.abs(trackDur - cand.duration) > MAX_FALLBACK_DURATION_DRIFT_SEC) {
            return;
          }
          // Ensure self-generated fb-embedded IDs never exceed MAX_TRACK_ID_LENGTH (2048).
          const candidateAlts = [...alts, cand.ref];
          if (encodeId({ ...dec, fb: candidateAlts }).length > MAX_TRACK_ID_LENGTH) {
            return;
          }
          seenSrc.add(candSrc);
          seenRef.add(refKey);
          alts.push(cand.ref);
        };
        // Pass 1: cross-source redundancy first; Pass 2: alternate sibling IDs from same source if room remains.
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

// Reject path traversal segments ("." / "..") before constructing Archive download URLs.
export function mediaUrl(identifier, filename, archiveBase = DEFAULT_ARCHIVE_BASE) {
  if (!isSafeSegmentId(identifier, 256)) return null;
  const parts = String(filename || "").split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\\"))) {
    return null;
  }
  const path = parts.map((part) => encodeURIComponent(part)).join("/");
  return `${archiveBase}/download/${encodeURIComponent(identifier)}/${path}`;
}

function normalizeAudioMime(rawMime, codec = "flac") {
  const m = typeof rawMime === "string" ? rawMime.trim().toLowerCase() : "";
  if (m === "audio/x-flac") return "audio/flac";
  if (m && SAFE_AUDIO_CT_RE.test(m)) return rawMime.trim();
  const c = String(codec || "").toLowerCase();
  if (c === "alac" || c === "aac" || c === "m4a" || c === "mp4") return "audio/mp4";
  if (c === "mp3") return "audio/mpeg";
  if (c === "ogg") return "audio/ogg";
  if (c === "opus") return "audio/opus";
  if (c === "wav") return "audio/wav";
  if (c === "aiff") return "audio/aiff";
  return "audio/flac";
}

function streamResponse(url, info) {
  const codec = info.codec || "flac";
  const isLossless = Boolean(info.isLossless) || /^(flac|alac|wav|aiff)$/i.test(codec);
  return json({
    url,
    codec,
    container: info.container || "flac",
    manifest: "none",
    mimeType: normalizeAudioMime(info.mimeType, codec),
    audioMode: "STEREO",
    audioModes: ["STEREO"],
    isLossless,
    encrypted: false,
    quality: qualityLabel(info),
    sampleRate: info.sampleRate,
    bitDepth: info.bitDepth,
    channels: info.channels,
    bitrate: info.bitrate,
  });
}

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
  const playIdx = clean.lastIndexOf("/play/pm/");
  if (playIdx !== -1) {
    const rawId = clean.slice(playIdx + "/play/pm/".length);
    if (rawId && !rawId.includes("/")) {
      try {
        return {
          route: "play_pm",
          id: decodeURIComponent(rawId),
          prefix: clean.slice(0, playIdx),
        };
      } catch {
        return { route: "not_found" };
      }
    }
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

async function safeList(load) {
  try {
    return await load();
  } catch {
    return [];
  }
}

// Record telemetry ONLY inside the cache loader so cached hits never mutate metrics/circuits!
// Only transport errors / 429 rate limits count as streamFailures (lossy/404 tracks are normal catalog misses).
function recordProbeTelemetry(source, probed, ctx) {
  if (!probed?.ms) return;
  if (probed.status === "ok" || probed.status === "hq_lossy") {
    recordSourceLatency(source, probed.ms, true, 200, ctx, "stream");
  } else if (probed.status === "error" || probed.status === "rate_limited") {
    recordSourceLatency(source, probed.ms, false, probed.status === "rate_limited" ? 429 : 0, ctx, "stream");
  }
}

// Never pass untrusted client `parsed.d` into shared probe caches!
// Store pure upstream container verdicts (`ok` for FLAC/ALAC, `mp4_lossy` + `totalBytes` for MP4).
async function probeMonochromeTrack(rawId, ctx, edgeCacheEnabled = true, env = null, timeoutMs = 3500) {
  const monoBase = getMonoBase(env);
  if (!monoBase) return { status: "not_found", ms: 0 };
  const streamUrl = `${monoBase}/track/${encodeURIComponent(rawId)}`;
  return cached(
    `probe:mono:v1:${encodeURIComponent(rawId)}`,
    TTL_MEDIA_PROBE_MS,
    async () => {
      const probed = await probeMedia(streamUrl, { timeoutMs, durationSec: 0, rangeBytes: 8191 });
      recordProbeTelemetry("mono", probed, ctx);
      return probed;
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (r) =>
        r?.status === "ok" || r?.status === "hq_lossy" || r?.status === "mp4_lossy" || r?.status === "lossy",
    },
  );
}

const DIRECT_PROBE_VERSION = { gd: "v2", kw: "v2", kg: "v1" };

async function probeDirectTrack(source, rawId, mediaHref, { preferFastCd, timeoutMs, ctx, edgeCacheEnabled = true }) {
  const version = DIRECT_PROBE_VERSION[source] || "v1";
  const fp = encodeURIComponent(probeUrlFingerprint(mediaHref));
  const mode = preferFastCd ? "cd" : "hr";
  const probed = await cached(
    `probe:${source}:${version}:${mode}:${encodeURIComponent(rawId)}:${fp}`,
    TTL_GD_URL_MS,
    async () => {
      const res = await probeMedia(mediaHref, { timeoutMs, rangeBytes: 1023 });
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
  if (probed?.status === "not_found") {
    const streamKey = `${source}-stream:${mode}:${encodeURIComponent(rawId)}`;
    deleteL1(streamKey);
    if (edgeCacheEnabled) deleteEdgeCache(streamKey, ctx);
  }
  return probed;
}

function buildProbedFlacResult(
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

function isProbedDurationMismatch(expectedSec, info) {
  const actualSec = Number(info?.durationSec) || 0;
  if (!expectedSec || expectedSec < 15 || !actualSec) return false;
  return Math.abs(actualSec - expectedSec) > MAX_VERIFIED_DURATION_DRIFT_SEC;
}

// Returns `{ rank, response }` so /stream/{id} immediately returns verified strict FLAC (`rank: 1`),
// or retains the best playable candidate (`2: lossless`, `3: unverified_flac`, `4: hq`) if later fb fails!
async function resolveSingleStream(
  parsed,
  {
    url,
    prefix,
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

  if (parsed.s === "kw" || parsed.s === "kg") {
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

  if (parsed.s === "pm") {
    if (!ignoreCircuit && isCircuitOpen("pm")) return null;
    const doc = await getPencariDoc(parsed.i, ctx, { env, edgeCacheEnabled });
    if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return null;

    const codecStr = String(doc.codec || doc.format || "").toLowerCase();
    const mimeStr = String(doc.mimeType || "").toLowerCase();
    const qualityStr = String(doc.quality || doc.audioQuality || "");
    if (ATMOS_SKIP_RE.test(`${codecStr} ${mimeStr} ${qualityStr}`)) return null;

    const cleanId = encodeId({ s: "pm", i: parsed.i, ...(parsed.d ? { d: parsed.d } : {}) });
    const proxyUrl = `${url.origin}${prefix}/play/pm/${encodeURIComponent(cleanId)}`;

    // Reject pm streams whose upstream-reported duration disagrees with advertised expected duration by >5s.
    if (
      Number(doc.duration) > 0 &&
      checkDur >= 15 &&
      Math.abs(Number(doc.duration) - checkDur) > MAX_VERIFIED_DURATION_DRIFT_SEC
    ) {
      return null;
    }

    // Prefer upstream-reported bitrate/duration over client `parsed.d` (clamp client d >= 15s to prevent gate bypass).
    const safeDuration =
      Number(doc.duration) > 0
        ? Number(doc.duration)
        : parsed.d && parsed.d >= 15
          ? parsed.d
          : 0;
    const reportedKbps =
      Number(doc.kbps || doc.bitrate) ||
      estimateKbps(doc.size, safeDuration) ||
      undefined;
    const isFlac = codecStr === "flac" || mimeStr.includes("flac");
    const isM4a = codecStr === "m4a" || codecStr === "mp4" || mimeStr.includes("mp4");

    // In strict mode, require pure FLAC.
    if (strictOnly && !isFlac) return null;

    if (!LOSSLESS_FORMAT_RE.test(codecStr) && !isM4a) {
      if (!strictOnly && HQ_LOSSY_FORMAT_RE.test(codecStr) && reportedKbps >= MIN_HQ_LOSSY_KBPS) {
        return {
          rank: 4,
          response: streamResponse(proxyUrl, {
            codec: codecStr,
            container: doc.container || codecStr,
            mimeType: normalizeAudioMime(doc.mimeType, codecStr),
            bitrate: reportedKbps,
            isLossless: false,
          }),
        };
      }
      return null;
    }

    const probeKey = `probe:pm:${encodeURIComponent(parsed.i)}`;
    let probeVal = getL1(probeKey);
    if (probeVal === undefined && edgeCacheEnabled) {
      const rawL2 = await getEdgeCache(probeKey);
      if (rawL2 && typeof rawL2 === "object" && "__v" in rawL2 && typeof rawL2.__exp === "number") {
        const rem = rawL2.__exp - Date.now();
        if (rem > 0) {
          probeVal = rawL2.__v;
          setL1(probeKey, probeVal, rem);
        }
      } else if (rawL2 !== undefined) {
        probeVal = rawL2;
        setL1(probeKey, probeVal, TTL_MEDIA_PROBE_MS);
      }
    }
    if (probeVal?.status === "ok") {
      if (isProbedDurationMismatch(checkDur, probeVal.info)) return null;
      const isStrictFlac = probeVal.info.codec === "flac" && probeVal.info.container === "flac";
      if (strictOnly && !isStrictFlac) return null;
      return {
        rank: isStrictFlac ? 1 : 2,
        response: streamResponse(proxyUrl, {
          ...probeVal.info,
          mimeType: normalizeAudioMime(probeVal.info.mimeType, probeVal.info.codec),
          bitrate: probeVal.info.bitrate || reportedKbps,
          isHiRes:
            probeVal.info.isHiRes ||
            /hi[-_ ]?res/i.test(qualityStr) ||
            Boolean(reportedKbps && reportedKbps >= HIRES_KBPS_THRESHOLD),
        }),
      };
    }

    if (isM4a && (!reportedKbps || reportedKbps < MIN_LOSSLESS_M4A_KBPS)) {
      if (!strictOnly && reportedKbps >= MIN_HQ_LOSSY_KBPS) {
        return {
          rank: 4,
          response: streamResponse(proxyUrl, {
            codec: "aac",
            container: "mp4",
            mimeType: "audio/mp4",
            bitrate: reportedKbps,
            isLossless: false,
          }),
        };
      }
      return null;
    }

    const outCodec = isM4a ? "alac" : codecStr || "flac";
    return {
      rank: isFlac ? 1 : 2,
      response: streamResponse(proxyUrl, {
        codec: outCodec,
        container: isM4a ? "mp4" : doc.container || outCodec,
        mimeType: normalizeAudioMime(doc.mimeType, outCodec),
        sampleRate: Number(doc.sampleRate) || undefined,
        bitDepth: Number(doc.bitDepth) || undefined,
        channels: Number(doc.channels) || undefined,
        bitrate: reportedKbps,
        isLossless: true,
        isHiRes:
          /hi[-_ ]?res/i.test(qualityStr) ||
          Boolean(reportedKbps && reportedKbps >= HIRES_KBPS_THRESHOLD),
      }),
    };
  }

  if (parsed.s === "mono") {
    const monoBase = getMonoBase(env);
    if (!monoBase || (!ignoreCircuit && isCircuitOpen("mono"))) return null;
    const streamUrl = `${monoBase}/track/${encodeURIComponent(parsed.i)}`;
    const probed = await probeMonochromeTrack(
      parsed.i,
      ctx,
      edgeCacheEnabled,
      env,
      hasFallback ? 3200 : 5000,
    );

    if (probed?.status === "ok") {
      if (isProbedDurationMismatch(checkDur, probed.info)) return null;
      const isStrictFlac = probed.info.codec === "flac" && probed.info.container === "flac";
      if (strictOnly && !isStrictFlac) return null;
      const safeDur = checkDur >= 15 ? checkDur : 0;
      const kbps = probed.info.bitrate || estimateKbps(probed.totalBytes, safeDur) || undefined;
      return {
        rank: isStrictFlac ? 1 : 2,
        response: streamResponse(streamUrl, { ...probed.info, bitrate: kbps }),
      };
    }
    if (probed?.status === "mp4_lossy" && !strictOnly) {
      const safeDur = parsed.d && parsed.d >= 15 ? parsed.d : 0;
      const kbps = estimateKbps(probed.totalBytes, safeDur);
      if (kbps >= MIN_HQ_LOSSY_KBPS) {
        return {
          rank: 4,
          response: streamResponse(streamUrl, {
            codec: "aac",
            container: "mp4",
            mimeType: "audio/mp4",
            bitrate: kbps,
            isLossless: false,
          }),
        };
      }
    }
    return null;
  }

  // Internet Archive (s === "ia" or legacy archive ID without `s`)
  if (!ignoreCircuit && isCircuitOpen("ia")) return null;
  const streamUrl = mediaUrl(parsed.i, parsed.f, getArchiveBase(env));
  if (!streamUrl) return null;
  const probed = await cached(
    `probe:ia:v1:${encodeURIComponent(parsed.i)}:${encodeURIComponent(parsed.f)}`,
    TTL_MEDIA_PROBE_MS,
    async () => {
      const res = await probeMedia(streamUrl, {
        timeoutMs: 2500,
        durationSec: 0,
        rangeBytes: 1023,
      });
      recordProbeTelemetry("ia", res, ctx);
      return res;
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (r) =>
        r?.status === "ok" || r?.status === "lossy" || r?.status === "mp4_lossy" || r?.status === "hq_lossy",
    },
  );

  return buildProbedFlacResult(probed, streamUrl, {
    checkDur,
    strictOnly,
    allowUnverifiedFlac: true,
  });
}

// Prewarm up to maxTracks (default 2) distinct fast direct-CDN sources (`gd` + `kw`, or rank-#0 `kg`) from top 3
// with a capped mirror budget so we stay safely under CF Workers' 50-subrequest limit. Never prewarm `mono`.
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
    const src = parsed.s || "ia";
    if (seenSources.has(src) || isCircuitOpen(src)) continue;

    const opts = { preferFastCd, hasFallback: true, prewarm: true, edgeCacheEnabled, env };
    if (src === "gd") {
      prewarmDirect("gd", parsed.i, getGdDoc(parsed.i, ctx, opts), true);
    } else if (src === "kw") {
      prewarmDirect("kw", parsed.i, getKwDoc(parsed.i, ctx, opts));
    } else if (idx === 0 && src === "kg") {
      prewarmDirect("kg", parsed.i, getKgDoc(parsed.i, ctx, opts));
    } else if (idx === 0 && src === "pm" && getPencariBase(env)) {
      seenSources.add("pm");
      warmed += 1;
      ctx.waitUntil(getPencariDoc(parsed.i, ctx, { env, edgeCacheEnabled }).catch(() => {}));
    }
  }
}

function writeSearchBackfillCache(searchCacheKey, emptyCacheKey, tracks, edgeCacheEnabled, ctx) {
  deleteL1(emptyCacheKey);
  const envObj = { v: tracks, at: Date.now(), backfill: true };
  setL1(searchCacheKey, envObj, TTL_SEARCH_STALE_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(searchCacheKey, envObj, TTL_SEARCH_STALE_MS, ctx);
  }
}

async function runLiveBenchmark(ctx, env, edgeCacheEnabled = true) {
  return cached(
    "benchmark:active:v1",
    TTL_ACTIVE_BENCHMARK_MS,
    async () => {
      const query = "beethoven";
      await Promise.all([
        safeList(() => searchGdNetease(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKuwo(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchKugou(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchMonochrome(query, ctx, { ignoreCircuit: true, env })),
        safeList(() => searchPencari(query, { preferFastCd: true, ignoreCircuit: true, env }, ctx)),
        safeList(() => searchArchive("beethoven", "", ctx, { ignoreCircuit: true, env })),
      ]);
      return getBenchmarkSnapshot();
    },
    { ctx, edgeCacheEnabled },
  );
}

function wrapFixedLength(readable, contentLength) {
  if (typeof FixedLengthStream === "function") {
    const fixed = new FixedLengthStream(contentLength);
    readable.pipeTo(fixed.writable).catch(() => {});
    return fixed.readable;
  }
  return readable;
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

    // Optional secret path enforcement when ADDON_SECRET env binding is configured (constant-time).
    const requiredSecret =
      env && typeof env.ADDON_SECRET === "string" ? env.ADDON_SECRET.trim() : "";
    if (requiredSecret && !(await timingSafeEqualStr(matched.prefix, `/${requiredSecret}`))) {
      return emptyResponse(404);
    }

    // Restrict HEAD to manifest and play_pm so HEAD /search or /stream never trigger upstream fetches.
    if (request.method === "HEAD" && matched.route !== "manifest" && matched.route !== "play_pm") {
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
      const q = (url.searchParams.get("q") || "").trim().slice(0, MAX_QUERY_LENGTH);
      const title = (url.searchParams.get("title") || "").trim().slice(0, MAX_QUERY_LENGTH);
      const artist = (url.searchParams.get("artist") || "").trim().slice(0, MAX_QUERY_LENGTH);
      const rawQuery = (q || `${artist} ${title}`.trim()).slice(0, MAX_QUERY_LENGTH);
      const effectiveQuery = cleanSearchQuery(rawQuery).slice(0, MAX_QUERY_LENGTH);
      const { preferFastCd, strictOnly } = parseQualityMode(
        url.searchParams.get("quality"),
        url.searchParams.get("tier"),
      );

      if (!effectiveQuery) return json({ tracks: [] });

      // When BitChord sends an English-only `q` alongside a bilingual `title` ("CJK - Latin" / "Latin (CJK)"),
      // query Asian catalogs (NetEase, Kuwo, PM) using the native CJK title + artist so they don't miss.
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
      const searchCacheKey = `search:v13:${modeTag}:${key}:${titleKey}:${artistKey}`;
      const emptyCacheKey = `search-empty:v13:${modeTag}:${key}:${titleKey}:${artistKey}`;

      if (getL1(emptyCacheKey) === true) {
        return json({ tracks: [] });
      }

      const monoEnabled = Boolean(getMonoBase(env));
      const pmEnabled = Boolean(getPencariBase(env));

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
          const monoPromise = monoEnabled
            ? cached(
                `mono:${key}`,
                TTL_SEARCH_FRESH_MS,
                () => safeList(() => searchMonochrome(effectiveQuery, ctx, { env })),
                { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
              )
            : Promise.resolve([]);
          const pmPromise = pmEnabled
            ? cached(
                `pm:${modeTag}:${cjkKey}`,
                TTL_SEARCH_FRESH_MS,
                () => safeList(() => searchPencari(cjkQuery, { preferFastCd, strictOnly, env }, ctx)),
                { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
              )
            : Promise.resolve([]);
          const archivePromise = cached(
            `archive:${key}:${titleKey}`,
            TTL_SEARCH_FRESH_MS,
            () => safeList(() => searchArchive(effectiveQuery, title, ctx, { env })),
            { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
          );

          const rankAll = (gdRows, kwRows, kgRows, monoRows, pmRows, archiveRows) => {
            const allRows = [...gdRows, ...kwRows, ...kgRows, ...monoRows, ...pmRows, ...archiveRows];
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
                const hasDirectLatinArtist = [...gdRows, ...kwRows, ...kgRows].some(
                  (t) => isCleanTargetTitle(t) && artistMatchesTargetSet(t.artist, targetArtistSet),
                );
                if (!hasDirectLatinArtist) {
                  const nativeDirects = [...gdRows, ...kwRows, ...kgRows].filter((t) => {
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
            // Bridge BEFORE ranking so native-CJK-artist rows (gd/kw/kg) unify with Latin-artist rows (mono/pm)
            // into shared songKeys and fast direct CDNs outrank optional fallback sources.
            const bridgedRows = applyBilingualTitleBridge(allRows, effectiveBilingual, artist);
            return rankAndFilterTracks(bridgedRows, {
              q: effectiveQuery,
              title: `${bilingual.cjk} - ${bilingual.latin}`,
              artist,
              preferFastCd,
            });
          };

          const hadOpenCircuit =
            isCircuitOpen("gd") ||
            isCircuitOpen("kw") ||
            isCircuitOpen("kg") ||
            (monoEnabled && isCircuitOpen("mono")) ||
            (pmEnabled && isCircuitOpen("pm"));

          // Wait for fast primary gd first; once gd has hits, cap slower/degraded sources so a hung
          // upstream never adds 2.6s to every cold search (slower sources backfill via waitUntil).
          let gd = await gdPromise;
          let mono = [];
          let kw = [];
          let kg = [];
          let pm = [];
          let archive = [];
          let fastCutoffUsed = false;

          if (gd.length > 0) {
            fastCutoffUsed = true;
            const monoGraceMs = monoEnabled && !isCircuitOpen("mono") ? 1100 : SLOW_SOURCE_GRACE_MS;
            const kwGraceMs = !isCircuitOpen("kw") ? 1600 : SLOW_SOURCE_GRACE_MS;
            const kgGraceMs = !isCircuitOpen("kg") ? 1400 : SLOW_SOURCE_GRACE_MS;
            const pmGraceMs = pmEnabled && !isCircuitOpen("pm") ? 1800 : SLOW_SOURCE_GRACE_MS;
            const iaGraceMs = gd.some((t) => t.duration > 0) ? SLOW_SOURCE_GRACE_MS : 1200;
            [mono, kw, kg, pm, archive] = await Promise.all([
              monoEnabled ? raceWithTimeout(monoPromise, monoGraceMs, []) : Promise.resolve([]),
              raceWithTimeout(kwPromise, kwGraceMs, []),
              raceWithTimeout(kgPromise, kgGraceMs, []),
              pmEnabled ? raceWithTimeout(pmPromise, pmGraceMs, []) : Promise.resolve([]),
              raceWithTimeout(archivePromise, iaGraceMs, []),
            ]);
          } else {
            [mono, kw, kg, pm, archive] = await Promise.all([
              monoPromise,
              kwPromise,
              kgPromise,
              pmPromise,
              archivePromise,
            ]);
          }

          let initialRanked = rankAll(gd, kw, kg, mono, pm, archive);
          if (fastCutoffUsed && initialRanked.length === 0) {
            fastCutoffUsed = false;
            [mono, kw, kg, pm, archive] = await Promise.all([
              monoPromise,
              kwPromise,
              kgPromise,
              pmPromise,
              archivePromise,
            ]);
            initialRanked = rankAll(gd, kw, kg, mono, pm, archive);
          }

          // Cross-script fallback for clients that only send Latin `q` (no `title`/`artist` params):
          // trigger when direct FLAC CDNs (gd/kw/kg) lack a full-length high-relevance match, or when
          // the best direct hit is only a bracketed subtitle/cover (rel < 85).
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
            return {
              directRows: rows,
              topDirectRel: topRel,
              topDirectHasFullLength: hasFull,
              isDirectSubtitleOrCoverCandidate: isSubtitleOrCover,
            };
          };
          let { directRows, topDirectRel, topDirectHasFullLength, isDirectSubtitleOrCoverCandidate } =
            computeDirectSummary(gd, kw, kg);
          let topInitialRel = initialRanked.length
            ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
            : 0;
          const isShortDirectOnly = !title && !artist && topDirectRel >= 70 && !topDirectHasFullLength;
          const wantsCrossScriptBridge =
            !bilingual &&
            !CJK_CHAR_RE.test(effectiveQuery) &&
            (topDirectRel < 70 || isDirectSubtitleOrCoverCandidate || isShortDirectOnly);

          if (wantsCrossScriptBridge) {
            didBridge = true;
            let settledKw = kw;
            let settledKg = kg;
            let settledMono = mono;
            let settledPm = pm;
            let bridgeTransportFailed = false;
            let jpBridge = extractCatalogCjkBridge(
              [
                ...settledKw.slice(0, 5),
                ...settledKg.slice(0, 5),
                ...settledMono.slice(0, 5),
                ...settledPm.slice(0, 3),
              ],
              effectiveQuery,
            );
            if (!jpBridge) {
              const needKwWait = settledKw.length === 0;
              const needKgWait = settledKg.length === 0;
              const needMonoWait = monoEnabled && settledMono.length === 0;
              const needPmWait = pmEnabled && settledPm.length === 0;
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
              const monoWaitPromise =
                needMonoWait && fastCutoffUsed ? raceWithTimeout(monoPromise, 1600, []) : settledMono;
              const pmWaitPromise = needPmWait && fastCutoffUsed ? raceWithTimeout(pmPromise, 1600, []) : settledPm;
              const [fullKw, fullKg, fullMono, fullPm, metaRes] = await Promise.all([
                kwWaitPromise,
                kgWaitPromise,
                monoWaitPromise,
                pmWaitPromise,
                lookupCrossScriptBridge(effectiveQuery, { ctx, env, edgeCacheEnabled }),
              ]);
              if (Array.isArray(fullKw) && fullKw.length) settledKw = fullKw;
              if (Array.isArray(fullKg) && fullKg.length) settledKg = fullKg;
              if (Array.isArray(fullMono) && fullMono.length) settledMono = fullMono;
              if (Array.isArray(fullPm) && fullPm.length) settledPm = fullPm;
              bridgeTransportFailed = Boolean(metaRes?.failed);
              jpBridge =
                extractCatalogCjkBridge(
                  [
                    ...settledKw.slice(0, 5),
                    ...settledKg.slice(0, 5),
                    ...settledMono.slice(0, 5),
                    ...settledPm.slice(0, 3),
                  ],
                  effectiveQuery,
                ) ||
                metaRes?.bridge ||
                null;
            }

            // Retain newly settled Wave 1 sources even if no CJK bridge applies (e.g. Kuwo/Kugou-only Latin tracks).
            if (
              settledKw.length > kw.length ||
              settledKg.length > kg.length ||
              settledMono.length > mono.length ||
              settledPm.length > pm.length
            ) {
              if (settledKw.length > kw.length) kw = settledKw;
              if (settledKg.length > kg.length) kg = settledKg;
              if (settledMono.length > mono.length) mono = settledMono;
              if (settledPm.length > pm.length) pm = settledPm;
              initialRanked = rankAll(gd, kw, kg, mono, pm, archive);
              topInitialRel = initialRanked.length
                ? relevanceScore(initialRanked[0], title, artist, effectiveQuery)
                : 0;
              ({ directRows, topDirectRel, topDirectHasFullLength, isDirectSubtitleOrCoverCandidate } =
                computeDirectSummary(gd, kw, kg));
            }

            // When direct CDNs (gd/kw/kg) already found a full-length rel >= 70 hit, only bridge if
            // the resolved artist is absent from those hits (prevents overriding Western songs with subtitles).
            if (jpBridge && topDirectRel >= 70 && topDirectHasFullLength) {
              const bridgeArtistSet = { variants: new Set(), compact: new Set() };
              for (const candidateArtist of [jpBridge.artist, jpBridge.bridgeArtist]) {
                if (!candidateArtist) continue;
                const sub = collectArtistVariants(candidateArtist);
                for (const v of sub.variants) bridgeArtistSet.variants.add(v);
                for (const c of sub.compact) bridgeArtistSet.compact.add(c);
              }
              const artistAlreadyPresent = directRows.some((row) => {
                const dur = Number(row.duration) || 0;
                if (dur > 0 && dur < 120) return false;
                if (relevanceScore(row, title, artist, effectiveQuery) < 70) return false;
                return artistMatchesTargetSet(row.artist, bridgeArtistSet);
              });
              if (artistAlreadyPresent) jpBridge = null;
            }

            let bridgeSucceeded = false;
            if (jpBridge) {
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
              const bPmPromise = pmEnabled
                ? cached(
                    `pm:${modeTag}:${bridgeKey}`,
                    TTL_SEARCH_FRESH_MS,
                    () => safeList(() => searchPencari(bridgeQuery, { preferFastCd, strictOnly, env }, ctx)),
                    { ctx, edgeCacheEnabled, shouldCache: (rows) => Array.isArray(rows) && rows.length > 0 },
                  )
                : Promise.resolve([]);

              const settledKwHasCjk = settledKw.some((t) => normalizeCjkCore(t.title) === jpBridge.cjkCore);
              const settledKgHasCjk = settledKg.some((t) => normalizeCjkCore(t.title) === jpBridge.cjkCore);
              const settledMonoHasCjk = settledMono.some((t) => normalizeCjkCore(t.title) === jpBridge.cjkCore);
              const settledPmHasCjk = settledPm.some((t) => normalizeCjkCore(t.title) === jpBridge.cjkCore);
              const settledKwCjk = settledKwHasCjk ? settledKw : [];
              const settledKgCjk = settledKgHasCjk ? settledKg : [];
              const settledMonoCjk = settledMonoHasCjk ? settledMono : [];
              const settledPmCjk = settledPmHasCjk ? settledPm : [];
              const [bGd, bKw, bKg, bPm] = await Promise.all([
                raceWithTimeout(bGdPromise, 2200, []),
                raceWithTimeout(bKwPromise, settledKwHasCjk ? 1200 : 2200, []),
                raceWithTimeout(bKgPromise, settledKgHasCjk ? 1000 : 1600, []),
                pmEnabled ? raceWithTimeout(bPmPromise, 1200, []) : Promise.resolve([]),
              ]);
              const mergedKw = bKw.length ? bKw : settledKwCjk;
              const mergedKg = bKg.length ? bKg : settledKgCjk;
              const mergedPm = bPm.length ? bPm : settledPmCjk;
              const altBridgeArtist =
                jpBridge.bridgeArtist && jpBridge.bridgeArtist !== jpBridge.artist ? jpBridge.bridgeArtist : "";
              const wave1Retained = [
                ...(topDirectRel >= 70 && topDirectHasFullLength ? gd : []),
                ...(topInitialRel >= 70
                  ? settledPmHasCjk
                    ? pm.filter((t) => normalizeCjkCore(t.title) !== jpBridge.cjkCore)
                    : pm
                  : []),
              ];
              const bridgedSuffix = ` - ${jpBridge.latin}`;
              const hasValidBridgedHit = (rows) =>
                rows.some((t) => {
                  const raw = String(t.title || "").trim();
                  if (
                    !raw ||
                    !raw.endsWith(bridgedSuffix) ||
                    PENALTY_TAG_REGEXES.some((re) => re.test(raw)) ||
                    HARD_PENALTY_TAG_REGEXES.some((re) => re.test(String(t.album || "")))
                  ) {
                    return false;
                  }
                  return normalizeCjkCore(raw.slice(0, -bridgedSuffix.length)) === jpBridge.cjkCore;
                });
              const rankBridged = (gdRows, kwRows, kgRows, pmRows) => {
                // Bridge BEFORE ranking so mixed-script artist credits unify into shared songKeys
                // (enabling gd<->kw<->kg<->mono fb chains) and exact bridged titles outrank retained Wave 1 cuts.
                const bridgedWave2 = applyBilingualTitleBridge(
                  [...gdRows, ...kwRows, ...kgRows, ...pmRows, ...settledMono],
                  jpBridge,
                  jpBridge.artist,
                );
                return rankAndFilterTracks([...bridgedWave2, ...wave1Retained, ...archive], {
                  q: bridgeQuery,
                  title: `${jpBridge.cjk} - ${jpBridge.latin}`,
                  artist: jpBridge.artist,
                  altArtist: altBridgeArtist,
                  preferFastCd,
                });
              };
              if (bGd.length + mergedKw.length + mergedKg.length + mergedPm.length + settledMonoCjk.length > 0) {
                const bridgedRanked = rankBridged(bGd, mergedKw, mergedKg, mergedPm);
                if (bridgedRanked.length > 0 && hasValidBridgedHit(bridgedRanked)) {
                  bridgeSucceeded = true;
                  fastCutoffUsed = false;
                  initialRanked = bridgedRanked;
                  // Backfill slower bridged sources (e.g. gd/kw/kg/pm) into cache once they finish.
                  if (ctx && typeof ctx.waitUntil === "function") {
                    ctx.waitUntil(
                      Promise.all([bGdPromise, bKwPromise, bKgPromise, bPmPromise])
                        .then(([fullBGd, fullBKw, fullBKg, fullBPm]) => {
                          const finalKw = fullBKw.length ? fullBKw : settledKwCjk;
                          const finalKg = fullBKg.length ? fullBKg : settledKgCjk;
                          const finalPm = fullBPm.length ? fullBPm : settledPmCjk;
                          const gainedSource =
                            fullBGd.length > bGd.length ||
                            (bKw.length === 0 && fullBKw.length > 0) ||
                            (bKg.length === 0 && fullBKg.length > 0) ||
                            (bPm.length === 0 && fullBPm.length > 0);
                          if (gainedSource) {
                            const enriched = rankBridged(fullBGd, finalKw, finalKg, finalPm);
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
            // Never poison search/empty caches when bridging failed on low-relevance hits, transient bridge errors, or Wave-2 misses.
            const resolvedDirectLatin =
              !jpBridge && topDirectRel >= 70 && topDirectHasFullLength && !isDirectSubtitleOrCoverCandidate;
            if (
              !bridgeSucceeded &&
              !resolvedDirectLatin &&
              (topInitialRel < 70 || bridgeTransportFailed || Boolean(jpBridge))
            ) {
              skipSearchCache = true;
              fastCutoffUsed = false;
            }
          }

          // Last-resort circuit bypass: if normal search returned 0 tracks because primary sources
          // were circuit-open, probe them anyway so temporary bursts never cause a total blackout.
          if (initialRanked.length === 0 && hadOpenCircuit) {
            fastCutoffUsed = false;
            const [retryGd, retryKw, retryKg, retryMono, retryPm] = await Promise.all([
              isCircuitOpen("gd") ? safeList(() => searchGdNetease(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
              isCircuitOpen("kw") ? safeList(() => searchKuwo(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
              isCircuitOpen("kg") ? safeList(() => searchKugou(cjkQuery, ctx, { ignoreCircuit: true, env })) : [],
              monoEnabled && isCircuitOpen("mono")
                ? safeList(() => searchMonochrome(effectiveQuery, ctx, { ignoreCircuit: true, env }))
                : [],
              pmEnabled && isCircuitOpen("pm")
                ? safeList(() => searchPencari(cjkQuery, { preferFastCd, strictOnly, ignoreCircuit: true, env }, ctx))
                : [],
            ]);
            if (retryGd.length) gd = retryGd;
            if (retryKw.length) kw = retryKw;
            if (retryKg.length) kg = retryKg;
            if (retryMono.length) mono = retryMono;
            if (retryPm.length) pm = retryPm;
            initialRanked = rankAll(gd, kw, kg, mono, pm, archive);
          }

          // Backfill complete results (with artwork, duration, and cross-source fb chains)
          // into L1/L2 once slower sources settle so incomplete fast-race results don't stick!
          didFastCutoff = fastCutoffUsed;
          if (fastCutoffUsed && ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(
              Promise.all([gdPromise, kwPromise, kgPromise, monoPromise, pmPromise, archivePromise])
                .then(([fullGd, fullKw, fullKg, fullMono, fullPm, fullIa]) => {
                  const bestKw = fullKw.length >= kw.length ? fullKw : kw;
                  const bestKg = fullKg.length >= kg.length ? fullKg : kg;
                  const fullCount =
                    fullGd.length + bestKw.length + bestKg.length + fullMono.length + fullPm.length + fullIa.length;
                  const initCount = gd.length + kw.length + kg.length + mono.length + pm.length + archive.length;
                  if (fullCount > initCount) {
                    const enriched = rankAll(fullGd, bestKw, bestKg, fullMono, fullPm, fullIa);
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

      const anySourceDegraded =
        isCircuitOpen("gd") ||
        isCircuitOpen("kw") ||
        isCircuitOpen("kg") ||
        (monoEnabled && isCircuitOpen("mono")) ||
        (pmEnabled && isCircuitOpen("pm"));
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

    if (matched.route === "play_pm") {
      const parsed = decodeId(matched.id);
      const pmId = parsed?.s === "pm" && typeof parsed.i === "string" ? parsed.i : matched.id;
      if (!isSafeSegmentId(pmId, 256)) {
        return emptyResponse(404);
      }
      const durationSec = parsed?.d && Number.isInteger(parsed.d) && parsed.d >= 15 ? parsed.d : 0;
      let doc = await getPencariDoc(pmId, ctx, { env, edgeCacheEnabled });
      if (!doc?.url || !isSafeUpstreamUrl(doc.url)) return emptyResponse(404);

      const rawSize = Number(doc.size);
      const reportedSize =
        Number.isSafeInteger(rawSize) && rawSize > 0
          ? rawSize
          : Number.isFinite(rawSize) && rawSize > 0
            ? Math.floor(rawSize)
            : 0;
      const contentType = normalizeAudioMime(doc.mimeType, doc.codec || doc.format || "flac");
      const refreshDocFn = (id, timeoutMs = REFRESH_DOC_TIMEOUT_MS) =>
        getPencariDoc(id, ctx, { forceRefresh: true, env, timeoutMs, edgeCacheEnabled });

      // Pass-through when total size is unknown: bad-host rotation, stream telemetry,
      // 416 forwarding, redirect validation, non-audio rejection, and nosniff.
      if (reportedSize <= 0) {
        if (isBadHost(doc.url)) {
          const fresh = await refreshDocFn(pmId).catch(() => null);
          if (fresh?.url && isSafeUpstreamUrl(fresh.url)) doc = fresh;
        }
        const rangeHeader = request.headers.get("range");
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const targetUrl = doc?.url;
          if (!targetUrl || !isSafeUpstreamUrl(targetUrl)) break;
          const t0 = Date.now();
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), INITIAL_ATTEMPT_BUDGET_MS * 2);
          try {
            const upstream = await safeFetch(targetUrl, {
              method: request.method,
              headers: rangeHeader ? { range: rangeHeader } : undefined,
              signal: ctrl.signal,
            });
            clearTimeout(timer);
            if (upstream.status === 416) {
              const cr = upstream.headers.get("content-range");
              await upstream.body?.cancel().catch(() => {});
              return emptyResponse(416, cr ? { "content-range": cr } : {});
            }
            const upCt = (upstream.headers.get("content-type") || "").trim();
            const safeCt = SAFE_AUDIO_CT_RE.test(upCt)
              ? normalizeAudioMime(upCt, doc.codec || doc.format || "flac")
              : upCt
                ? null
                : contentType;
            if ((upstream.status !== 200 && upstream.status !== 206) || !safeCt) {
              await upstream.body?.cancel().catch(() => {});
              markBadHost(targetUrl);
              recordSourceLatency("pm", Date.now() - t0, false, upstream.status, ctx, "stream");
              if (attempt === 0) {
                const fresh = await refreshDocFn(pmId).catch(() => null);
                if (fresh?.url && isSafeUpstreamUrl(fresh.url)) {
                  doc = fresh;
                  continue;
                }
              }
              return emptyResponse(502);
            }
            recordSourceLatency("pm", Date.now() - t0, true, upstream.status, ctx, "stream");
            if (request.method === "HEAD") {
              await upstream.body?.cancel().catch(() => {});
            }
            return new Response(request.method === "HEAD" ? null : upstream.body, {
              status: upstream.status,
              headers: withCors({
                "content-type": safeCt,
                "accept-ranges": "bytes",
                "x-content-type-options": "nosniff",
                ...(upstream.headers.get("content-length")
                  ? { "content-length": upstream.headers.get("content-length") }
                  : {}),
                ...(upstream.headers.get("content-range")
                  ? { "content-range": upstream.headers.get("content-range") }
                  : {}),
                "cache-control": "no-store",
              }),
            });
          } catch {
            clearTimeout(timer);
            markBadHost(targetUrl);
            recordSourceLatency("pm", Date.now() - t0, false, 0, ctx, "stream");
            if (attempt === 0) {
              const fresh = await refreshDocFn(pmId).catch(() => null);
              if (fresh?.url && isSafeUpstreamUrl(fresh.url)) {
                doc = fresh;
                continue;
              }
            }
            return emptyResponse(503, { "retry-after": "1" });
          }
        }
        return emptyResponse(503, { "retry-after": "1" });
      }

      const parsedRange = parseRangeHeader(request.headers.get("range"), reportedSize);
      if (parsedRange.invalid) {
        return emptyResponse(416, { "content-range": `bytes */${reportedSize}` });
      }

      if (request.method === "HEAD") {
        const contentLength = parsedRange.end - parsedRange.start + 1;
        return emptyResponse(parsedRange.partial ? 206 : 200, {
          "content-type": contentType,
          "accept-ranges": "bytes",
          "content-length": String(contentLength),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...(parsedRange.partial
            ? { "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${reportedSize}` }
            : {}),
        });
      }

      // On *.workers.dev (edgeCacheEnabled=false), use maxCachedBlocks=0 so the entire Range
      // streams in ONE continuous fetch (saves 6-12 subrequests & eliminates 6 mid-song Range restarts).
      const getBlockFn = edgeCacheEnabled ? getEdgeAudioBlock : null;
      const putBlockFn = edgeCacheEnabled ? putEdgeAudioBlock : null;
      const effectiveCachedBlocks = edgeCacheEnabled ? MAX_CACHED_BLOCKS : 0;

      const firstSegment = await openFirstSegment({
        initialDoc: doc,
        start: parsedRange.start,
        end: parsedRange.end,
        openEnded: parsedRange.openEnded,
        totalSize: reportedSize,
        trackId: pmId,
        refreshDoc: refreshDocFn,
        getCachedBlock: getBlockFn,
        maxCachedBlocks: effectiveCachedBlocks,
        ctx,
      });

      if (!firstSegment.ok) {
        if (firstSegment.status === 416) {
          const realTotal = firstSegment.totalSize || reportedSize;
          if (firstSegment.totalSize > 0 && firstSegment.totalSize !== reportedSize) {
            updateCachedPencariSize(pmId, firstSegment.doc || doc, firstSegment.totalSize, ctx, edgeCacheEnabled);
          }
          return emptyResponse(416, { "content-range": `bytes */${realTotal}` });
        }
        return emptyResponse(503, { "retry-after": "1" });
      }

      // Reconcile actual file length from upstream Content-Range / 200 Content-Length
      // (handles both verifiedTotal < reportedSize and verifiedTotal > reportedSize!).
      const verifiedTotal = firstSegment.totalSize || reportedSize;
      if (verifiedTotal !== reportedSize) {
        updateCachedPencariSize(pmId, firstSegment.doc || doc, verifiedTotal, ctx, edgeCacheEnabled);
      }
      const finalEnd =
        !parsedRange.partial || parsedRange.openEnded
          ? verifiedTotal - 1
          : Math.min(parsedRange.end, verifiedTotal - 1);
      if (parsedRange.start > finalEnd) {
        try {
          firstSegment.controller?.abort();
        } catch {
          // ignore
        }
        await firstSegment.reader?.cancel().catch(() => {});
        return emptyResponse(416, { "content-range": `bytes */${verifiedTotal}` });
      }
      const contentLength = finalEnd - parsedRange.start + 1;

      const headers = withCors({
        "content-type": contentType,
        "accept-ranges": "bytes",
        "content-length": String(contentLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(parsedRange.partial
          ? { "content-range": `bytes ${parsedRange.start}-${finalEnd}/${verifiedTotal}` }
          : {}),
      });

      const rawStream = createAlignedHealingStream({
        firstSegment,
        start: parsedRange.start,
        end: finalEnd,
        totalSize: verifiedTotal,
        trackId: pmId,
        durationSec,
        ctx,
        refreshDoc: refreshDocFn,
        getCachedBlock: getBlockFn,
        putCachedBlock: putBlockFn,
        maxCachedBlocks: effectiveCachedBlocks,
        onFlacHeader: (info) => {
          const probeKey = `probe:pm:${encodeURIComponent(pmId)}`;
          const val = { status: "ok", info };
          setL1(probeKey, val, TTL_MEDIA_PROBE_MS);
          if (edgeCacheEnabled) {
            putEdgeCache(probeKey, { __v: val, __exp: Date.now() + TTL_MEDIA_PROBE_MS }, TTL_MEDIA_PROBE_MS, ctx);
          }
        },
      });

      const body = wrapFixedLength(rawStream, contentLength);
      return new Response(body, {
        status: parsedRange.partial ? 206 : 200,
        headers,
      });
    }

    if (matched.route === "stream") {
      const id = matched.id;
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
      const isSourceEnabled = (ref) => {
        const src = ref.s || "ia";
        if (src === "mono") return Boolean(getMonoBase(env));
        if (src === "pm") return Boolean(getPencariBase(env));
        return true;
      };
      const chain = [parsed, ...validFallbacks].filter(isSourceEnabled);
      if (chain.length === 0) return emptyResponse(404);

      // Immediately return verified strict FLAC (rank 1); otherwise retain the highest-priority
      // playable candidate across the chain within STREAM_TOTAL_BUDGET_MS so BitChord never hits 45s timeout!
      const streamDeadline = Date.now() + STREAM_TOTAL_BUDGET_MS;
      let best = null;
      const circuitSkipped = [];
      for (let i = 0; i < chain.length; i += 1) {
        if (i > 0 && streamDeadline - Date.now() < 800) break;
        const ref = chain[i];
        const refSrc = ref.s || "ia";
        if (isCircuitOpen(refSrc)) {
          circuitSkipped.push(ref);
          continue;
        }
        const candidate = await resolveSingleStream(ref, {
          url,
          prefix: matched.prefix,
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
      // Last-resort bypass: if every candidate failed or was circuit-skipped, probe up to 2 distinct
      // skipped sources within the remaining stream budget instead of returning an instant 404.
      if (!best && circuitSkipped.length > 0) {
        const uniqueSkipped = [];
        const seenBypassSrc = new Set();
        for (const ref of circuitSkipped) {
          const refSrc = ref.s || "ia";
          if (seenBypassSrc.has(refSrc)) continue;
          seenBypassSrc.add(refSrc);
          uniqueSkipped.push(ref);
          if (uniqueSkipped.length >= 2) break;
        }
        for (let idx = 0; idx < uniqueSkipped.length; idx += 1) {
          if (streamDeadline - Date.now() < 800) break;
          const ref = uniqueSkipped[idx];
          const candidate = await resolveSingleStream(ref, {
            url,
            prefix: matched.prefix,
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

    return emptyResponse(404);
  },
};
