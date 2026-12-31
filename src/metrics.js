import {
  BENCHMARK_MIRRORS_EDGE_KEY,
  BENCHMARK_SOURCES_EDGE_KEY,
  CIRCUIT_FAIL_THRESHOLD,
  CIRCUIT_OPEN_MS,
  FAILURE_PENALTY_MS,
  KNOWN_SOURCES,
  MAX_PENALTY_MS,
  METRICS_PERSIST_THROTTLE_MS,
  MIRROR_BROKEN_COOLDOWN_MS,
  MIRROR_CATALOG,
  MIRROR_COOLDOWN_MS,
  MIRROR_FAIL_THRESHOLD,
  MIRROR_RATE_LIMIT_MS,
  RATE_LIMIT_CIRCUIT_MS,
  SEED_LATENCY_MS,
  STREAM_FAILURE_PENALTY_MS,
  STREAM_TIER_BIAS_MS,
  TTL_BENCHMARK_EDGE_MS,
} from "./config.js";
import { getEdgeCache, putEdgeCache } from "./cache.js";
import { getKugouBackupBase } from "./utils.js";

const sourceStats = new Map();
const mirrorStats = new Map();
let searchFailureSeq = 0;
let metricsHydrated = false;
let lastSourcePersistMs = 0;
let lastMirrorPersistMs = 0;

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

export function getMirrorCooldownUntil(source, name) {
  return mirrorStats.get(mirrorKey(source, name))?.cooldownUntil || 0;
}

export function resetMirrorMetrics() {
  mirrorStats.clear();
}

export function resetSourceMetrics() {
  sourceStats.clear();
  mirrorStats.clear();
  metricsHydrated = false;
  lastSourcePersistMs = 0;
  lastMirrorPersistMs = 0;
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
  { endpointBroken = false, now = Date.now(), ctx = null } = {},
) {
  const key = mirrorKey(source, name);
  const stat = mirrorStats.get(key) ?? initMirrorStat(source, name);
  const clampedMs = Math.max(20, Math.min(12000, Math.round(ms || 0)));
  let newlyCooledDown = false;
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
      if (!stat.cooldownUntil || stat.cooldownUntil <= now) newlyCooledDown = true;
      stat.endpointBroken = true;
      stat.cooldownUntil = Math.max(stat.cooldownUntil || 0, now + MIRROR_BROKEN_COOLDOWN_MS);
    } else if (stat.failures >= MIRROR_FAIL_THRESHOLD) {
      if (!stat.cooldownUntil || stat.cooldownUntil <= now) newlyCooledDown = true;
      const openMs = status === 429 ? MIRROR_RATE_LIMIT_MS : MIRROR_COOLDOWN_MS;
      stat.cooldownUntil = Math.max(stat.cooldownUntil || 0, now + openMs);
    }
  }
  stat.lastUpdated = now;
  if (ctx) persistMirrorMetrics(ctx, { force: newlyCooledDown });
}

export function getMirrorScore(source, name, now = Date.now()) {
  isMirrorCoolingDown(source, name, now);
  const stat = mirrorStats.get(mirrorKey(source, name)) ?? initMirrorStat(source, name);
  const meta = findMirrorMeta(source, name);
  return stat.ewmaMs + meta.biasMs + stat.failures * 1200 + (stat.endpointBroken ? 6000 : 0);
}

export function getMirrorSnapshot(now = Date.now(), env = null) {
  const out = {};
  for (const [source, list] of Object.entries(MIRROR_CATALOG)) {
    const names = list.map((m) => m.name);
    if (
      source === "kg" &&
      !names.includes("kxwa-backup") &&
      (mirrorStats.has(mirrorKey("kg", "kxwa-backup")) || Boolean(getKugouBackupBase(env)))
    ) {
      names.push("kxwa-backup");
    }
    out[source] = names
      .map((name) => {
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

function isKnownMirror(source, name) {
  if (MIRROR_CATALOG[source]?.some((m) => m.name === name)) return true;
  return source === "kg" && name === "kxwa-backup";
}

export async function hydrateSourceMetrics(edgeCacheEnabled = true, ctx = null) {
  for (const s of KNOWN_SOURCES) {
    if (!sourceStats.has(s)) initSourceStat(s);
  }
  if (metricsHydrated || !edgeCacheEnabled) return;
  const [savedSources, savedMirrors] = await Promise.all([
    getEdgeCache(BENCHMARK_SOURCES_EDGE_KEY, ctx),
    getEdgeCache(BENCHMARK_MIRRORS_EDGE_KEY, ctx),
  ]);
  metricsHydrated = true;
  if (savedSources && typeof savedSources === "object") {
    const mapObj = savedSources.sources && typeof savedSources.sources === "object" ? savedSources.sources : savedSources;
    for (const [source, entry] of Object.entries(mapObj)) {
      if (!KNOWN_SOURCES.includes(source) || !entry || typeof entry.ewmaMs !== "number") continue;
      const current = sourceStats.get(source);
      if (!current || current.lastUpdated < (entry.lastUpdated || 0)) {
        sourceStats.set(source, { ...initSourceStat(source), ...entry });
      }
    }
  }
  if (savedMirrors && typeof savedMirrors === "object") {
    for (const [key, entry] of Object.entries(savedMirrors)) {
      if (!entry || typeof entry.ewmaMs !== "number") continue;
      const sepIdx = key.indexOf(":");
      if (sepIdx <= 0) continue;
      const source = key.slice(0, sepIdx);
      const name = key.slice(sepIdx + 1);
      if (!isKnownMirror(source, name)) continue;
      const current = mirrorStats.get(key);
      if (!current || current.lastUpdated < (entry.lastUpdated || 0)) {
        mirrorStats.set(key, { ...initMirrorStat(source, name), ...entry, source, mirror: name });
      }
    }
  }
}

function persistSourceMetrics(ctx, { force = false } = {}) {
  if (!ctx || ctx.edgeCacheEnabled === false) return;
  const now = Date.now();
  if (!force && lastSourcePersistMs && now - lastSourcePersistMs < METRICS_PERSIST_THROTTLE_MS) return;
  lastSourcePersistMs = now;
  for (const s of KNOWN_SOURCES) {
    if (!sourceStats.has(s)) initSourceStat(s);
  }
  putEdgeCache(
    BENCHMARK_SOURCES_EDGE_KEY,
    Object.fromEntries(sourceStats.entries()),
    TTL_BENCHMARK_EDGE_MS,
    ctx,
  );
}

function persistMirrorMetrics(ctx, { force = false } = {}) {
  if (!ctx || ctx.edgeCacheEnabled === false) return;
  const populated = [];
  for (const [key, stat] of mirrorStats.entries()) {
    if (stat.lastUpdated > 0) populated.push([key, stat]);
  }
  if (populated.length === 0) return;
  const now = Date.now();
  if (!force && lastMirrorPersistMs && now - lastMirrorPersistMs < METRICS_PERSIST_THROTTLE_MS) return;
  lastMirrorPersistMs = now;
  putEdgeCache(
    BENCHMARK_MIRRORS_EDGE_KEY,
    Object.fromEntries(populated),
    TTL_BENCHMARK_EDGE_MS,
    ctx,
  );
}

export function flushBenchmarkMetrics(ctx) {
  persistSourceMetrics(ctx, { force: true });
  persistMirrorMetrics(ctx, { force: true });
}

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
    } else if (kind === "search") {
      searchFailureSeq += 1;
      if (ctx && typeof ctx === "object") ctx._searchFailed = true;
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

export function getSearchFailureSeq() {
  return searchFailureSeq;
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
