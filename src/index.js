// BitChord addon: Speed-Benchmarked Lossless FLAC Aggregator (v1.2.4)
// - Verified 16-bit and 24-bit Lossless FLAC across 3 direct-CDN catalogs (gd -> kw -> kg)
// - Hedged mirror & source pools, circuit breakers, cross-script CJK bridging, L1/L2 SWR cache, opt-in BitChord Auth v1
// Protocol: https://bitchord.kushagrasingh.in/docs

import {
  MANIFEST,
  MANIFEST_ETAG,
  MAX_SUBREQUESTS_PER_INVOCATION,
  emptyResponse,
  json,
  withCors,
} from "./config.js";
import { normalizeAuthHost, parseBitChordAuthHosts, resetBitChordAuthCache, verifyBitChordAuth } from "./auth.js";
import { extractBilingualTitle } from "./bridge.js";
import { cached, cachedSwr, isEdgeCacheAvailable } from "./cache.js";
import { detectMp4Codec, isMp4Header, parseFlacHeader, parseMp4DolbyAtmos, probeMedia } from "./media.js";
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
import { handleSearch, runLiveBenchmark } from "./search.js";
import { cleanKugouArtist } from "./sources/kugou.js";
import { cleanKuwoArtist, cleanKuwoTitle, parseKuwoJson } from "./sources/kuwo.js";
import { handleStream } from "./stream.js";
import {
  cleanSearchQuery,
  cleanTrackTitle,
  decodeId,
  durationSeconds,
  encodeId,
  estimateKbps,
  extractLeakedPackagingAsides,
  isSafeUpstreamUrl,
  isValidSourceRef,
  parseAtmosMode,
  parseBitrateKbps,
  parseQualityMode,
  stripLeakedPackagingWords,
  stripPackagingAsides,
  timingSafeEqualStr,
} from "./utils.js";

export {
  MANIFEST,
  cached,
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
  hydrateSourceMetrics,
  isCircuitOpen,
  isEdgeCacheAvailable,
  isMirrorCoolingDown,
  isMp4Header,
  isSafeUpstreamUrl,
  isValidSourceRef,
  normalizeAuthHost,
  parseAtmosMode,
  parseBitChordAuthHosts,
  parseBitrateKbps,
  parseFlacHeader,
  parseKuwoJson,
  parseMp4DolbyAtmos,
  parseQualityMode,
  probeMedia,
  rankAndFilterTracks,
  recordMirrorResult,
  recordSourceLatency,
  relevanceScore,
  resetBitChordAuthCache,
  resetMirrorMetrics,
  resetSourceMetrics,
  safeFetch,
  stripLeakedPackagingWords,
  stripPackagingAsides,
  verifyBitChordAuth,
};

function normalizeHttpsCacheOrigin(urlObj) {
  if (!urlObj || urlObj.protocol !== "https:") return "";
  const host = String(urlObj.hostname || "").toLowerCase().replace(/\.+$/, "");
  if (!host || !isEdgeCacheAvailable(host)) return "";
  return `https://${host}${urlObj.port ? `:${urlObj.port}` : ""}`;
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

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: withCors({
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-allow-headers": "range, if-none-match, x-bitchord-token, x-bitchord-proof",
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
      const authEnabled = parseBitChordAuthHosts(env).length > 0;
      const etag = authEnabled ? `"v${MANIFEST.version}-auth"` : MANIFEST_ETAG;
      const inm = request.headers.get("if-none-match") || "";
      if (inm.includes(etag)) {
        return emptyResponse(304, {
          etag,
          "cache-control": "public, max-age=300",
        });
      }
      if (request.method === "HEAD") {
        return emptyResponse(200, {
          "content-type": "application/json; charset=utf-8",
          etag,
          "cache-control": "public, max-age=300",
        });
      }
      const manifestBody = authEnabled ? { ...MANIFEST, bitchordAuth: true } : MANIFEST;
      return json(manifestBody, 200, "public, max-age=300", { etag });
    }

    const edgeCacheOrigin = normalizeHttpsCacheOrigin(url);
    const edgeCacheEnabled = Boolean(edgeCacheOrigin);
    const rawCtx = ctx;
    const subrequests = { used: 0, limit: MAX_SUBREQUESTS_PER_INVOCATION };
    const inFlight = new Map();
    ctx =
      rawCtx && typeof rawCtx.waitUntil === "function"
        ? { waitUntil: (promise) => rawCtx.waitUntil(promise), edgeCacheEnabled, edgeCacheOrigin, subrequests, inFlight }
        : { edgeCacheEnabled, edgeCacheOrigin, subrequests, inFlight };
    await hydrateSourceMetrics(edgeCacheEnabled, ctx);

    if (matched.route === "benchmark") {
      const active = url.searchParams.get("probe") === "1";
      const ranking = active ? await runLiveBenchmark(ctx, env, edgeCacheEnabled) : getBenchmarkSnapshot();
      return json({ version: MANIFEST.version, ranking, mirrors: getMirrorSnapshot(Date.now(), env) });
    }

    if (matched.route === "search" || matched.route === "stream") {
      const internalSecret =
        env && typeof env.INTERNAL_AUTH_SECRET === "string" ? env.INTERNAL_AUTH_SECRET.trim() : "";
      const providedInternal = String(request.headers.get("x-internal-auth") || "").trim();
      const bypassBitChordAuth = Boolean(
        internalSecret && providedInternal && (await timingSafeEqualStr(providedInternal, internalSecret)),
      );
      if (!bypassBitChordAuth) {
        const authCheck = await verifyBitChordAuth(request, env, { ctx });
        if (!authCheck.ok) return authCheck.response;
      }
      if (matched.route === "search") {
        return handleSearch(url, env, ctx, edgeCacheEnabled);
      }
      return handleStream(url, matched.id, env, ctx, edgeCacheEnabled);
    }

    return emptyResponse(404);
  },

  async scheduled(_event, env, rawCtx) {
    let edgeCacheOrigin = "";
    const rawOrigin = env && typeof env.EDGE_CACHE_ORIGIN === "string" ? env.EDGE_CACHE_ORIGIN.trim() : "";
    if (rawOrigin) {
      try {
        edgeCacheOrigin = normalizeHttpsCacheOrigin(new URL(rawOrigin));
      } catch {
        edgeCacheOrigin = "";
      }
    }
    const edgeCacheEnabled = Boolean(edgeCacheOrigin);
    const subrequests = { used: 0, limit: MAX_SUBREQUESTS_PER_INVOCATION };
    const inFlight = new Map();
    const ctx =
      rawCtx && typeof rawCtx.waitUntil === "function"
        ? { waitUntil: (promise) => rawCtx.waitUntil(promise), edgeCacheEnabled, edgeCacheOrigin, subrequests, inFlight }
        : { edgeCacheEnabled, edgeCacheOrigin, subrequests, inFlight };
    await hydrateSourceMetrics(edgeCacheEnabled, ctx);
    await runLiveBenchmark(ctx, env, edgeCacheEnabled);
  },
};
