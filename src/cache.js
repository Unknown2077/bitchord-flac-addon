import { MAX_CACHE_ENTRIES, TTL_GD_URL_MS, TTL_SEARCH_STALE_MS, consumeSubrequest } from "./config.js";

const memoryCache = new Map();

export function isEdgeCacheAvailable(hostname = "") {
  if (typeof caches === "undefined" || !caches.default) return false;
  const raw = String(hostname || "").trim().toLowerCase();
  if (!raw) return false;
  const strippedPort = raw.startsWith("[")
    ? raw.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    : raw.indexOf(":") === raw.lastIndexOf(":")
      ? raw.replace(/:\d+$/, "")
      : raw;
  const host = strippedPort.replace(/\.+$/, "");
  if (
    !host ||
    host.endsWith(".workers.dev") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host === "::" ||
    host === "::1" ||
    host === "::ffff:127.0.0.1" ||
    /^::ffff:7f[0-9a-f]{2}:/i.test(host)
  ) {
    return false;
  }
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

function edgeCacheUrl(key, ctx = null) {
  const baseOrigin =
    ctx && typeof ctx.edgeCacheOrigin === "string" && ctx.edgeCacheOrigin
      ? ctx.edgeCacheOrigin.replace(/\/+$/, "")
      : "https://addon-cache.internal";
  return `${baseOrigin}/__addon_cache/${encodeURIComponent(key)}`;
}

export async function getEdgeCache(key, ctx = null) {
  if (typeof caches === "undefined" || !caches.default) return undefined;
  consumeSubrequest(ctx);
  try {
    const res = await caches.default.match(edgeCacheUrl(key, ctx));
    if (!res) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

export function putEdgeCache(key, value, ttlMs, ctx) {
  if (typeof caches === "undefined" || !caches.default) return;
  consumeSubrequest(ctx);
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  const req = edgeCacheUrl(key, ctx);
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
  consumeSubrequest(ctx);
  const del = caches.default.delete(edgeCacheUrl(key, ctx)).catch(() => {});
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

  // Per-request singleflight only (never share active I/O Promises across requests in Cloudflare workerd).
  const flightMap = ctx?.inFlight instanceof Map ? ctx.inFlight : null;
  const flightKey = `c:${edgeCacheEnabled ? "1" : "0"}:${key}`;
  if (flightMap?.has(flightKey)) {
    return flightMap.get(flightKey);
  }

  const work = (async () => {
    if (edgeCacheEnabled) {
      const rawL2 = await getEdgeCache(key, ctx);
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
  })();

  if (flightMap) flightMap.set(flightKey, work);
  try {
    return await work;
  } finally {
    if (flightMap && flightMap.get(flightKey) === work) flightMap.delete(flightKey);
  }
}

export async function cachedSwr(
  key,
  freshMs,
  staleMs,
  load,
  { ctx, shouldCache = (v) => v != null, now = Date.now, edgeCacheEnabled = true } = {},
) {
  const l1Env = getL1(key);
  const envelope = l1Env !== undefined ? l1Env : edgeCacheEnabled ? await getEdgeCache(key, ctx) : undefined;
  const t = now();
  const flightMap = ctx?.inFlight instanceof Map ? ctx.inFlight : null;

  const refresh = () => {
    const flightKey = `swr:${edgeCacheEnabled ? "1" : "0"}:${key}`;
    if (flightMap?.has(flightKey)) {
      return flightMap.get(flightKey);
    }
    const work = (async () => {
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
    })();
    if (flightMap) flightMap.set(flightKey, work);
    return work.finally(() => {
      if (flightMap && flightMap.get(flightKey) === work) flightMap.delete(flightKey);
    });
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

export function directDocCacheKey(source, id, preferFastCd = false) {
  return `${source}-stream:${preferFastCd ? "cd" : "hr"}:${encodeURIComponent(id)}`;
}

export function setCachedDirectDoc(source, id, value, ctx, { preferFastCd = false, edgeCacheEnabled = true } = {}) {
  if (!value?.url) return;
  const key = directDocCacheKey(source, id, preferFastCd);
  const exp = Date.now() + TTL_GD_URL_MS;
  setL1(key, value, TTL_GD_URL_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(key, { __v: value, __exp: exp }, TTL_GD_URL_MS, ctx);
  }
}

export async function getCachedDirectDoc(
  source,
  id,
  ctx,
  resolver,
  {
    preferFastCd = false,
    hasFallback = false,
    prewarm = false,
    edgeCacheEnabled = true,
    env = null,
    excludeMirrors = null,
    bypassCache = false,
    signal = null,
  } = {},
) {
  if (bypassCache || (Array.isArray(excludeMirrors) && excludeMirrors.length > 0)) {
    const fresh = await resolver(id, { preferFastCd, hasFallback, prewarm, ctx, env, excludeMirrors, signal });
    return fresh ? { ...fresh, _fromCache: false } : fresh;
  }
  const key = directDocCacheKey(source, id, preferFastCd);
  let fromCache = true;
  const doc = await cached(
    key,
    TTL_GD_URL_MS,
    () => {
      fromCache = false;
      return resolver(id, { preferFastCd, hasFallback, prewarm, ctx, env, signal });
    },
    {
      ctx,
      edgeCacheEnabled,
      shouldCache: (v) => Boolean(v?.url),
    },
  );
  return doc ? { ...doc, _fromCache: fromCache } : doc;
}

export function writeSearchBackfillCache(searchCacheKey, emptyCacheKey, tracks, edgeCacheEnabled, ctx) {
  deleteL1(emptyCacheKey);
  const envObj = { v: tracks, at: Date.now(), backfill: true };
  setL1(searchCacheKey, envObj, TTL_SEARCH_STALE_MS);
  if (edgeCacheEnabled) {
    putEdgeCache(searchCacheKey, envObj, TTL_SEARCH_STALE_MS, ctx);
  }
}
