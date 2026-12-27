import { DEFAULT_BITCHORD_AUTH_ISSUER, DEFAULT_BITCHORD_AUTH_JWKS_URL, consumeSubrequest, json } from "./config.js";

const PROOF_CONTEXT = "bitchord-addon-proof/v1";
const PROOF_RE = /^v1\.(\d{10,16})\.([A-Za-z0-9_-]{86})$/;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFETCH_MS = 5 * 60 * 1000;
const JWKS_FAIL_BACKOFF_MS = 30 * 1000;
const CLOCK_SKEW_SEC = 60;
const PROOF_MAX_AGE_MS = 120 * 1000;

let jwksCache = { url: "", keys: new Map(), fetchedAt: 0, lastForceRefreshAt: 0, lastFailAt: 0 };

function base64UrlToBytes(input) {
  const b64 = String(input || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "===".slice((b64.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJsonSegment(segment) {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizeAuthHost(raw) {
  let host = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "");
  if (!host) return "";
  if (host.startsWith("[")) {
    const closeIdx = host.indexOf("]");
    if (closeIdx > 1) {
      return host.slice(1, closeIdx).replace(/\.+$/, "");
    }
    return "";
  }
  const firstColon = host.indexOf(":");
  if (firstColon !== -1 && host.indexOf(":", firstColon + 1) !== -1) {
    // Bare IPv6 address (multiple colons): preserve full address without stripping trailing hextets.
    return host.replace(/\.+$/, "");
  }
  return host.replace(/:\d+$/, "").replace(/\.+$/, "");
}

export function parseBitChordAuthHosts(env) {
  const raw = env && typeof env.BITCHORD_AUTH_HOSTS === "string" ? env.BITCHORD_AUTH_HOSTS.trim() : "";
  if (!raw) return [];
  const hosts = [];
  const seen = new Set();
  for (const entry of raw.split(",")) {
    const host = normalizeAuthHost(entry);
    if (host && !seen.has(host)) {
      seen.add(host);
      hosts.push(host);
    }
  }
  return hosts;
}

export function resetBitChordAuthCache() {
  jwksCache = { url: "", keys: new Map(), fetchedAt: 0, lastForceRefreshAt: 0, lastFailAt: 0 };
}

async function loadJwksKeys(jwksUrl, { forceRefresh = false, now = Date.now(), ctx = null } = {}) {
  const sameUrl = jwksCache.url === jwksUrl;
  const hasLoaded = sameUrl && jwksCache.fetchedAt > 0;
  const isFresh = hasLoaded && now - jwksCache.fetchedAt < JWKS_TTL_MS;
  if (isFresh && !forceRefresh) {
    return { ok: true, keys: jwksCache.keys };
  }
  if (
    forceRefresh &&
    sameUrl &&
    jwksCache.lastForceRefreshAt > 0 &&
    now - jwksCache.lastForceRefreshAt < JWKS_MIN_REFETCH_MS
  ) {
    return { ok: hasLoaded, keys: jwksCache.keys };
  }
  if (sameUrl && jwksCache.lastFailAt > 0 && now - jwksCache.lastFailAt < JWKS_FAIL_BACKOFF_MS) {
    return { ok: hasLoaded, keys: hasLoaded ? jwksCache.keys : new Map() };
  }

  if (forceRefresh) jwksCache.lastForceRefreshAt = now;
  const failBase = sameUrl ? jwksCache : { keys: new Map(), fetchedAt: 0, lastForceRefreshAt: 0 };
  consumeSubrequest(ctx);
  try {
    const res = await fetch(jwksUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      jwksCache = { ...failBase, url: jwksUrl, lastFailAt: now };
      return { ok: hasLoaded, keys: hasLoaded ? jwksCache.keys : new Map() };
    }
    const body = await res.json();
    const list = Array.isArray(body?.keys) ? body.keys : [];
    const imported = new Map();
    for (const jwk of list) {
      if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.kid !== "string" || !jwk.kid) {
        continue;
      }
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          { kty: "OKP", crv: "Ed25519", x: jwk.x },
          { name: "Ed25519" },
          false,
          ["verify"],
        );
        imported.set(jwk.kid, key);
      } catch {
        // skip malformed key
      }
    }
    if (imported.size === 0) {
      jwksCache = { ...failBase, url: jwksUrl, lastFailAt: now };
      return { ok: hasLoaded, keys: hasLoaded ? jwksCache.keys : new Map() };
    }
    jwksCache = {
      url: jwksUrl,
      keys: imported,
      fetchedAt: now,
      lastForceRefreshAt: forceRefresh ? now : failBase.lastForceRefreshAt,
      lastFailAt: 0,
    };
    return { ok: true, keys: imported };
  } catch {
    jwksCache = { ...failBase, url: jwksUrl, lastFailAt: now };
    return { ok: hasLoaded, keys: hasLoaded ? jwksCache.keys : new Map() };
  }
}

function authErrorResponse(code, status = 401) {
  if (status === 503) {
    return json({ error: code }, 503);
  }
  return json({ error: code }, 401, "no-store", {
    "www-authenticate": `BitChord error="${code}"`,
  });
}

export async function verifyBitChordAuth(request, env, { now = Date.now(), ctx = null } = {}) {
  const hosts = parseBitChordAuthHosts(env);
  if (hosts.length === 0) {
    return { ok: true, enabled: false, claims: null };
  }

  const token = String(request.headers.get("x-bitchord-token") || "").trim();
  const proof = String(request.headers.get("x-bitchord-proof") || "").trim();
  if (!token || !proof) {
    return { ok: false, response: authErrorResponse("missing", 401) };
  }

  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJsonSegment(headerB64);
  if (!header || header.alg !== "EdDSA" || typeof header.kid !== "string" || !header.kid) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }

  const jwksUrl =
    (env && typeof env.BITCHORD_AUTH_JWKS_URL === "string" && env.BITCHORD_AUTH_JWKS_URL.trim()) ||
    DEFAULT_BITCHORD_AUTH_JWKS_URL;
  let jwks = await loadJwksKeys(jwksUrl, { now, ctx });
  if (!jwks.ok) {
    return { ok: false, response: authErrorResponse("unavailable", 503) };
  }
  let verifyKey = jwks.keys.get(header.kid);
  if (!verifyKey) {
    jwks = await loadJwksKeys(jwksUrl, { forceRefresh: true, now, ctx });
    verifyKey = jwks.keys.get(header.kid);
  }
  if (!verifyKey) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }

  const enc = new TextEncoder();
  let tokenSigOk = false;
  try {
    tokenSigOk = await crypto.subtle.verify(
      { name: "Ed25519" },
      verifyKey,
      base64UrlToBytes(sigB64),
      enc.encode(`${headerB64}.${payloadB64}`),
    );
  } catch {
    tokenSigOk = false;
  }
  if (!tokenSigOk) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }

  const payload = decodeJsonSegment(payloadB64);
  const expectedIssuer =
    (env && typeof env.BITCHORD_AUTH_ISSUER === "string" && env.BITCHORD_AUTH_ISSUER.trim()) ||
    DEFAULT_BITCHORD_AUTH_ISSUER;
  const aud = payload?.aud;
  const audValid =
    aud === "bitchord-addons" || (Array.isArray(aud) && aud.includes("bitchord-addons"));
  if (!payload || payload.iss !== expectedIssuer || !audValid) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }

  const nowSec = now / 1000;
  const iat = typeof payload.iat === "number" ? payload.iat : NaN;
  const exp = typeof payload.exp === "number" ? payload.exp : NaN;
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || iat > nowSec + CLOCK_SKEW_SEC) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }
  if (exp < nowSec - CLOCK_SKEW_SEC) {
    return { ok: false, response: authErrorResponse("expired", 401) };
  }

  const cnfJwk = payload.cnf?.jwk;
  if (
    !cnfJwk ||
    typeof cnfJwk !== "object" ||
    cnfJwk.kty !== "EC" ||
    cnfJwk.crv !== "P-256" ||
    typeof cnfJwk.x !== "string" ||
    typeof cnfJwk.y !== "string"
  ) {
    return { ok: false, response: authErrorResponse("invalid_token", 401) };
  }

  const proofMatch = PROOF_RE.exec(proof);
  if (!proofMatch) {
    return { ok: false, response: authErrorResponse("invalid_proof", 401) };
  }
  const timestampMs = Number(proofMatch[1]);
  if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > PROOF_MAX_AGE_MS) {
    return { ok: false, response: authErrorResponse("stale_proof", 401) };
  }

  let proofKey;
  let proofSigBytes;
  try {
    proofKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: cnfJwk.x, y: cnfJwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    proofSigBytes = base64UrlToBytes(proofMatch[2]);
    if (proofSigBytes.byteLength !== 64) {
      return { ok: false, response: authErrorResponse("invalid_proof", 401) };
    }
  } catch {
    return { ok: false, response: authErrorResponse("invalid_proof", 401) };
  }

  const tokenHashBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(token)));
  const tokenHash = bytesToBase64Url(tokenHashBytes);

  for (const host of hosts) {
    const msg = enc.encode(`${PROOF_CONTEXT}\n${host}\n${timestampMs}\n${tokenHash}`);
    try {
      const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, proofKey, proofSigBytes, msg);
      if (ok) {
        return {
          ok: true,
          enabled: true,
          claims: {
            sub: payload.sub || "",
            ver: Number(payload.ver) || 0,
            exp,
            sl: payload.sl || "",
          },
        };
      }
    } catch {
      // continue checking next configured host
    }
  }

  return { ok: false, response: authErrorResponse("invalid_proof", 401) };
}
