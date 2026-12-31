import {
  BROWSER_UA,
  ENDPOINT_BROKEN_MSG_RE,
  MIRROR_HEDGE_DELAY_MS,
  consumeSubrequest,
  raceWithTimeout,
  remainingSubrequests,
} from "./config.js";
import {
  getMirrorCooldownUntil,
  getMirrorScore,
  isMirrorCoolingDown,
  recordMirrorResult,
  recordSourceLatency,
} from "./metrics.js";
import {
  isCleanUnencryptedAudio,
  isExplicitLossyUrl,
  isSafeUpstreamUrl,
  normalizeAudioHref,
} from "./utils.js";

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

export async function readCappedBytes(res, cap) {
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

export async function fetchJsonWithStatus(url, timeoutMs = 3500, extraHeaders = {}, { signal = null } = {}) {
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

export async function postJsonWithStatus(url, body, timeoutMs = 3000, extraHeaders = {}, { signal = null } = {}) {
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

export function isRetryableUpstreamStatus(status) {
  return status === 0 || status === 429 || status >= 500;
}

export async function resolveRedirectMirror(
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
      const catalogMiss = !endpointBroken && isObj && (res.status === 200 || res.status === 404);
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

export function classifyJsonMirrorFailure(res) {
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

export function redirectMirrorOutcome(out, buildDoc, { data = null, requireNonLossy = false, elapsedMs = null } = {}) {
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

export async function runMirrorPool(
  source,
  mirrors,
  {
    totalBudgetMs,
    hedgeDelayMs = MIRROR_HEDGE_DELAY_MS,
    maxMirrors = 0,
    allowLastResort = true,
    excludeMirrors = null,
    parentSignal = null,
    ctx = null,
  } = {},
) {
  if (parentSignal?.aborted) return null;
  const t0 = Date.now();
  const now = Date.now();
  const excluded = Array.isArray(excludeMirrors) && excludeMirrors.length > 0 ? new Set(excludeMirrors) : null;
  const healthy = [];
  const cooling = [];
  for (const m of mirrors) {
    if (excluded?.has(m.name)) continue;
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
  cooling.sort((a, b) => getMirrorCooldownUntil(source, a.name) - getMirrorCooldownUntil(source, b.name));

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
      recordMirrorResult(source, mirror.name, ms, true, out.status || 200, { ctx });
      if (out.doc._losslessCandidate) {
        const { _losslessCandidate, ...cleanDoc } = out.doc;
        return { ...cleanDoc, _mirror: mirror.name };
      }
      if (!bestLossy || (Number(out.doc.br) || 0) > (Number(bestLossy.br) || 0)) {
        const { _losslessCandidate, ...cleanDoc } = out.doc;
        bestLossy = { ...cleanDoc, _mirror: mirror.name };
      }
      hadHealthyCatalogMiss = true;
      return null;
    }
    if (out.endpointBroken) {
      recordMirrorResult(source, mirror.name, ms, false, out.status, { endpointBroken: true, ctx });
      hadTransportError = true;
      if (out.status === 429 || failureStatus !== 429) failureStatus = out.status;
      return null;
    }
    if (isRetryableUpstreamStatus(out.status)) {
      recordMirrorResult(source, mirror.name, ms, false, out.status, { ctx });
      hadTransportError = true;
      if (out.status === 429 || failureStatus !== 429) failureStatus = out.status;
      return null;
    }
    if (out.catalogMiss) {
      recordMirrorResult(source, mirror.name, ms, true, out.status || 200, { ctx });
      hadHealthyCatalogMiss = true;
      return null;
    }
    recordMirrorResult(source, mirror.name, ms, false, out.status, { ctx });
    hadTransportError = true;
    if (out.status && failureStatus !== 429) failureStatus = out.status;
    return null;
  };

  const makeLinkedController = () => {
    const ctrl = new AbortController();
    if (parentSignal) {
      if (parentSignal.aborted) ctrl.abort();
      else parentSignal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    return ctrl;
  };

  const invokeMirror = (mirror, signal) => {
    if (parentSignal?.aborted || signal?.aborted) {
      return Promise.resolve({ doc: null, status: 0, ms: 0, aborted: true });
    }
    if (remainingSubrequests(ctx) <= 0) {
      return Promise.resolve({ doc: null, status: 0, ms: 0, skipped: true });
    }
    const timeout = remainingMs(mirror.timeoutMs || 2200);
    if (!timeout) return Promise.resolve({ doc: null, status: 0, ms: 0, skipped: true });
    consumeSubrequest(ctx);
    const effectiveSignal = signal || parentSignal;
    return Promise.resolve()
      .then(() => mirror.run(timeout, effectiveSignal))
      .catch(() => ({ doc: null, status: 0, ms: 0, aborted: Boolean(effectiveSignal?.aborted) }));
  };

  const trackAborted = (promise) => {
    const settled = promise.catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(settled);
    }
  };

  const abortAllInFlight = (inFlight) => {
    for (const entry of inFlight.values()) {
      try {
        entry.ctrl.abort();
      } catch {
        // ignore
      }
      trackAborted(entry.promise);
    }
    inFlight.clear();
  };

  // Rolling hedged pool: keeps up to 2 mirrors racing (staggered by hedgeDelayMs) across the full mirror list
  // so a slow/dead mirror mid-pool never stalls faster mirrors behind it.
  const maxInFlight = hedgeDelayMs > 0 ? 2 : 1;
  const inFlight = new Map();
  let nextIdx = 0;
  let nextSlot = 0;
  let nextHedgeAt = 0;

  const launchNext = () => {
    if (nextIdx >= active.length || parentSignal?.aborted || Date.now() - t0 >= totalBudgetMs) return false;
    const mirror = active[nextIdx++];
    const slot = nextSlot++;
    const ctrl = makeLinkedController();
    const rawPromise = invokeMirror(mirror, ctrl.signal);
    const tagged = rawPromise.then((out) => ({ slot, mirror, out }));
    inFlight.set(slot, { slot, mirror, ctrl, promise: rawPromise, tagged });
    if (hedgeDelayMs > 0) {
      nextHedgeAt = Date.now() + hedgeDelayMs;
    }
    return true;
  };

  while (nextIdx < active.length || inFlight.size > 0) {
    if (parentSignal?.aborted) {
      abortAllInFlight(inFlight);
      return null;
    }
    const remBudget = totalBudgetMs - (Date.now() - t0);
    if (remBudget <= 0) {
      abortAllInFlight(inFlight);
      break;
    }

    if (inFlight.size === 0) {
      if (!launchNext()) break;
    }

    const canHedge = inFlight.size < maxInFlight && nextIdx < active.length && remainingSubrequests(ctx) >= 3;
    const hedgeWait = canHedge ? Math.max(0, nextHedgeAt - Date.now()) : remBudget;
    if (canHedge && hedgeWait === 0) {
      launchNext();
      continue;
    }

    const isHedgeTick = canHedge && hedgeWait <= remBudget;
    const waitMs = Math.min(remBudget, hedgeWait);
    const TICK = Symbol("tick");
    const racing = Promise.race([...inFlight.values()].map((e) => e.tagged));
    const settled = await raceWithTimeout(racing, waitMs, TICK);

    if (parentSignal?.aborted) {
      abortAllInFlight(inFlight);
      return null;
    }
    if (settled === TICK) {
      if (isHedgeTick && Date.now() - t0 < totalBudgetMs) {
        launchNext();
        continue;
      }
      abortAllInFlight(inFlight);
      break;
    }

    inFlight.delete(settled.slot);
    const winner = applyOutcome(settled.mirror, settled.out);
    if (winner) {
      abortAllInFlight(inFlight);
      recordSourceLatency(source, Date.now() - t0, true, settled.out.status || 200, ctx, "stream");
      return winner;
    }

    // Current mirror finished without lossless: immediately backfill a free slot without waiting another hedgeDelayMs.
    if (
      inFlight.size < maxInFlight &&
      nextIdx < active.length &&
      Date.now() - t0 < totalBudgetMs &&
      (inFlight.size === 0 || remainingSubrequests(ctx) >= 3)
    ) {
      launchNext();
    }
  }

  if (!parentSignal?.aborted && !bestLossy && !hadHealthyCatalogMiss && lastResort.length > 0 && Date.now() - t0 < totalBudgetMs) {
    const mirror = lastResort[0];
    const out = await invokeMirror(mirror, parentSignal);
    if (!out.skipped && !out.aborted) {
      const winner = applyOutcome(mirror, out);
      if (winner) {
        recordSourceLatency(source, Date.now() - t0, true, out.status || 200, ctx, "stream");
        return winner;
      }
    }
  }

  if (parentSignal?.aborted) return null;
  if (bestLossy) {
    recordSourceLatency(source, Date.now() - t0, true, 200, ctx, "stream");
    return bestLossy;
  }
  if (!excluded && hadTransportError && !hadHealthyCatalogMiss) {
    recordSourceLatency(source, Date.now() - t0, false, failureStatus, ctx, "stream");
  }
  return null;
}

export async function probeMirrorPool(source, mirrors, { timeoutMs = 2000, ctx = null } = {}) {
  if (!Array.isArray(mirrors) || mirrors.length === 0) return;
  await Promise.allSettled(
    mirrors.map(async (mirror) => {
      if (remainingSubrequests(ctx) <= 0) return;
      consumeSubrequest(ctx);
      const t0 = Date.now();
      let out;
      try {
        out = await mirror.run(Math.min(timeoutMs, mirror.timeoutMs || timeoutMs), null);
      } catch {
        out = { doc: null, status: 0, ms: Date.now() - t0 };
      }
      if (!out || out.skipped || out.aborted) return;
      const ms = out.ms || Date.now() - t0;
      // Omit ctx here so parallel probes never race on putEdgeCache; caller flushes once via flushBenchmarkMetrics(ctx).
      if (out.doc?.url) {
        recordMirrorResult(source, mirror.name, ms, true, out.status || 200);
      } else if (out.endpointBroken) {
        recordMirrorResult(source, mirror.name, ms, false, out.status, { endpointBroken: true });
      } else if (isRetryableUpstreamStatus(out.status)) {
        recordMirrorResult(source, mirror.name, ms, false, out.status);
      } else if (out.catalogMiss) {
        recordMirrorResult(source, mirror.name, ms, true, out.status || 200);
      } else {
        recordMirrorResult(source, mirror.name, ms, false, out.status);
      }
    }),
  );
}
