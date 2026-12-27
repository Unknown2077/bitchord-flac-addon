import test from "node:test";
import assert from "node:assert/strict";
import worker, { MANIFEST, normalizeAuthHost, resetBitChordAuthCache, resetSourceMetrics } from "../src/index.js";

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function createAuthFixtures({ kid = "test-kid-1", host = "flac.example.com", expOffsetSec = 3600, proofOffsetMs = 0 } = {}) {
  const edKp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const edPubJwk = await crypto.subtle.exportKey("jwk", edKp.publicKey);
  const ecKp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ecPubJwk = await crypto.subtle.exportKey("jwk", ecKp.publicKey);

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const header = { alg: "EdDSA", kid, typ: "JWT" };
  const payload = {
    iss: "https://bitchord-auth.kushagrasingh.in",
    aud: "bitchord-addons",
    sub: "install-sub-1",
    iat: nowSec - 5,
    exp: nowSec + expOffsetSec,
    ver: 37,
    sl: "tee",
    cnf: { jwk: { kty: "EC", crv: "P-256", x: ecPubJwk.x, y: ecPubJwk.y } },
  };
  const headerB64 = b64url(JSON.stringify(header));
  const payloadB64 = b64url(JSON.stringify(payload));
  const tokenSig = await crypto.subtle.sign(
    { name: "Ed25519" },
    edKp.privateKey,
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  const token = `${headerB64}.${payloadB64}.${b64url(tokenSig)}`;

  const signProof = async (targetHost = host, tsMs = nowMs + proofOffsetMs) => {
    const tokenHash = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    const msg = `bitchord-addon-proof/v1\n${targetHost}\n${tsMs}\n${tokenHash}`;
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ecKp.privateKey, new TextEncoder().encode(msg));
    return `v1.${tsMs}.${b64url(sig)}`;
  };

  return {
    token,
    proof: await signProof(),
    signProof,
    jwks: { keys: [{ kty: "OKP", crv: "Ed25519", x: edPubJwk.x, kid, alg: "EdDSA", use: "sig" }] },
  };
}

test("BitChord Auth v1: manifest opt-in, Ed25519 JWT + ECDSA P-256 proof verification, and failure modes", async () => {
  resetBitChordAuthCache();
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const valid = await createAuthFixtures({ host: "flac.prediktif.biz.id" });
    const expired = await createAuthFixtures({ host: "flac.prediktif.biz.id", expOffsetSec: -120 });
    const stale = await createAuthFixtures({ host: "flac.prediktif.biz.id", proofOffsetMs: -180_000 });
    let activeJwks = valid.jwks;
    let jwksDown = false;

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/.well-known/jwks.json")) {
        if (jwksDown) return new Response("error", { status: 500 });
        return new Response(JSON.stringify(activeJwks), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 200, result: { songCount: 0, songs: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const env = { BITCHORD_AUTH_HOSTS: "flac.prediktif.biz.id", INTERNAL_AUTH_SECRET: "svc-bypass-secret" };

    // 0. normalizeAuthHost handles IPv6 loopback, bracketed IPv6 with port, bare IPv6, and URLs cleanly.
    assert.equal(normalizeAuthHost("[::1]"), "::1");
    assert.equal(normalizeAuthHost("[::1]:8787"), "::1");
    assert.equal(normalizeAuthHost("::1"), "::1");
    assert.equal(normalizeAuthHost("[2001:db8::1]:8443"), "2001:db8::1");
    assert.equal(normalizeAuthHost("2001:db8::8080"), "2001:db8::8080");
    assert.equal(normalizeAuthHost("https://FLAC.Prediktif.biz.id:443/manifest.json"), "flac.prediktif.biz.id");

    // 0b. Trusted internal Service Binding caller bypasses BITCHORD_AUTH_HOSTS via x-internal-auth.
    const internalRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-internal-auth": "svc-bypass-secret" },
      }),
      env,
    );
    assert.equal(internalRes.status, 200);
    const badInternalRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-internal-auth": "wrong-secret" },
      }),
      env,
    );
    assert.equal(badInternalRes.status, 401);

    // 1. Manifest declares bitchordAuth=true and does NOT require auth headers itself.
    const manRes = await worker.fetch(new Request("https://flac.prediktif.biz.id/manifest.json"), env);
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get("etag"), `"v${MANIFEST.version}-auth"`);
    assert.equal((await manRes.json()).bitchordAuth, true);

    // 2. Missing headers -> 401 with WWW-Authenticate: BitChord error="missing".
    const missingRes = await worker.fetch(new Request("https://flac.prediktif.biz.id/search?q=test"), env);
    assert.equal(missingRes.status, 401);
    assert.equal(missingRes.headers.get("www-authenticate"), 'BitChord error="missing"');

    // 3. JWKS unavailable on first load -> 503 unavailable (and backoff prevents repeated stalls during outage).
    jwksDown = true;
    const unavailRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": valid.token, "x-bitchord-proof": valid.proof },
      }),
      env,
    );
    assert.equal(unavailRes.status, 503);
    jwksDown = false;
    // Backoff stays active until window expires or cache resets.
    const backedOffRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": valid.token, "x-bitchord-proof": valid.proof },
      }),
      env,
    );
    assert.equal(backedOffRes.status, 503);
    resetBitChordAuthCache();

    // 4. Valid Ed25519 JWT + ECDSA P-256 proof passes /search.
    const okRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": valid.token, "x-bitchord-proof": valid.proof },
      }),
      env,
    );
    assert.equal(okRes.status, 200);

    // 5. Proof signed for wrong host -> 401 invalid_proof.
    const wrongHostProof = await valid.signProof("evil.example.com");
    const wrongHostRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": valid.token, "x-bitchord-proof": wrongHostProof },
      }),
      env,
    );
    assert.equal(wrongHostRes.status, 401);
    assert.equal(wrongHostRes.headers.get("www-authenticate"), 'BitChord error="invalid_proof"');

    // 6. Expired JWT -> 401 expired.
    resetBitChordAuthCache();
    activeJwks = expired.jwks;
    const expRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": expired.token, "x-bitchord-proof": expired.proof },
      }),
      env,
    );
    assert.equal(expRes.status, 401);
    assert.equal(expRes.headers.get("www-authenticate"), 'BitChord error="expired"');

    // 7. Stale proof (>120s) -> 401 stale_proof.
    resetBitChordAuthCache();
    activeJwks = stale.jwks;
    const staleRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": stale.token, "x-bitchord-proof": stale.proof },
      }),
      env,
    );
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.headers.get("www-authenticate"), 'BitChord error="stale_proof"');

    // 8. Unknown kid immediately after cold start triggers guarded early JWKS refresh and succeeds.
    resetBitChordAuthCache();
    const rotated = await createAuthFixtures({ kid: "rotated-kid-2", host: "flac.prediktif.biz.id" });
    activeJwks = valid.jwks;
    const preWarmRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": valid.token, "x-bitchord-proof": valid.proof },
      }),
      env,
    );
    assert.equal(preWarmRes.status, 200);
    activeJwks = rotated.jwks;
    const rotatedRes = await worker.fetch(
      new Request("https://flac.prediktif.biz.id/search?q=test", {
        headers: { "x-bitchord-token": rotated.token, "x-bitchord-proof": rotated.proof },
      }),
      env,
    );
    assert.equal(rotatedRes.status, 200);
  } finally {
    globalThis.fetch = origFetch;
    resetBitChordAuthCache();
    resetSourceMetrics();
  }
});
