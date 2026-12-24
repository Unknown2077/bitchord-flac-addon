import { MAX_CACHE_ENTRIES, TTL_GD_URL_MS, TTL_SEARCH_STALE_MS } from "./config.js";

const memoryCache = new Map();

export function isEdgeCacheAvailable(hostname = "") {
  if (typeof caches === "undefined" || !caches.default) return false;
  if (hostname && hostname.toLowerCase().endsWith(".workers.dev")) return false;
  return true;
}

export function getL1(key) {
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

export function setL1(key, value, ttlMs) {
  if (memoryCache.has(key)) memoryCache.delete(key);
  while (memoryCache.size >= MAX_CACHE_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  memoryCache.set(key, { until: Date.now() + ttlMs, value });
}

export function deleteL1(key) {
  memoryCache.delete(key);
}

function edgeCacheUrl(key) {
  return `https://addon-cache.internal/${encodeURIComponent(key)}`;
}

export async function getEdgeCache(key) {
  if (typeof caches === "undefined" || !caches.default) return undefined;
  try {
    const res = await caches.default.match(edgeCacheUrl(key));
    if (!res) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

export function putEdgeCache(key, value, ttlMs, ctx) {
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

export function deleteEdgeCache(key, ctx) {
  if (typeof caches === "undefined" || !caches.default) return;
  const del = caches.default.delete(edgeCacheUrl(key)).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(del);
  }
}

export async function cached(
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

export async function getCachedDirectDoc(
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

export function writeSearchBackfillCache(searchCacheKey, emptyCacheKey, tracks, edgeCacheEnabled, ctx) {
  deleteL1(emptyCacheKey);
  const envObj = { v: tracks, at: Date.now(), backfill: true };
  setL1(searchCacheKey, envObj, TTL_SEARCH_STALE_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(searchCacheKey, envObj, TTL_SEARCH_STALE_MS, ctx);
  }
}
