import test from "node:test";
import assert from "node:assert/strict";
import worker, {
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
  isCircuitOpen,
  isEdgeCacheAvailable,
  isMirrorCoolingDown,
  isMp4Header,
  isSafeUpstreamUrl,
  isValidSourceRef,
  matchRoute,
  parseBitrateKbps,
  parseFlacHeader,
  parseKuwoJson,
  parseQualityMode,
  probeMedia,
  rankAndFilterTracks,
  recordMirrorResult,
  recordSourceLatency,
  relevanceScore,
  resetMirrorMetrics,
  resetSourceMetrics,
  safeFetch,
  stripLeakedPackagingWords,
  stripPackagingAsides,
} from "../src/index.js";

function buildFlacHeader({ sampleRate = 96000, channels = 2, bitDepth = 24, totalSamples = 96000 * 180 }) {
  const b = new Uint8Array(26);
  b.set([0x66, 0x4c, 0x61, 0x43]);
  b[4] = 0x00;
  b[7] = 34;
  b[18] = (sampleRate >> 12) & 0xff;
  b[19] = (sampleRate >> 4) & 0xff;
  b[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | (((bitDepth - 1) >> 4) & 0x01);
  b[21] = (((bitDepth - 1) & 0x0f) << 4) | (Math.floor(totalSamples / 4294967296) & 0x0f);
  const low = totalSamples >>> 0;
  b[22] = (low >>> 24) & 0xff;
  b[23] = (low >>> 16) & 0xff;
  b[24] = (low >>> 8) & 0xff;
  b[25] = low & 0xff;
  return b;
}

test("parseFlacHeader reads 24-bit/96kHz Hi-Res FLAC and computes exact bitrate", () => {
  const header = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 200 });
  const parsed = parseFlacHeader(header, 75_000_000);
  assert.equal(parsed.codec, "flac");
  assert.equal(parsed.sampleRate, 96000);
  assert.equal(parsed.bitDepth, 24);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.bitrate, 3000);
  assert.equal(parsed.isHiRes, true);
  assert.equal(parsed.isLossless, true);
});

test("parseFlacHeader rejects non-FLAC / MP4 bytes and detectMp4Codec classifies atoms", () => {
  const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, ...new Array(14).fill(0)]);
  assert.equal(parseFlacHeader(mp4), null);
  assert.equal(isMp4Header(mp4), true);

  const enc = (s) => new TextEncoder().encode(s);
  assert.equal(detectMp4Codec(enc("....ftypmp42....moov....ec-3....")), "eac3-joc");
  assert.equal(detectMp4Codec(enc("....ftypM4A ....moov....alac....")), "alac");
  assert.equal(detectMp4Codec(enc("....ftypM4A ....moov....mp4a....")), "lossy");
});

test("search success never clears a circuit opened by streamFailures >= 2", () => {
  resetSourceMetrics();
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  assert.equal(isCircuitOpen("gd"), true);

  // Search succeeds: streamFailures AND circuitOpen must stay intact!
  recordSourceLatency("gd", 250, true, 200, null, "search");
  assert.equal(isCircuitOpen("gd"), true);
  const snap = getBenchmarkSnapshot().find((s) => s.source === "gd");
  assert.equal(snap.streamFailures, 2);

  // Actual stream success heals the circuit.
  recordSourceLatency("gd", 200, true, 200, null, "stream");
  assert.equal(isCircuitOpen("gd"), false);
  resetSourceMetrics();
});

test("Lossy / 404 catalog probes on Kuwo must NOT open its circuit breaker", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const lossyMp4 = new TextEncoder().encode("....ftypM4A ....moov....mp4a....");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=kw")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/track-lossy.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kuwo.cn/track-lossy.flac") {
        return new Response(lossyMp4, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-31/3200000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    for (let i = 0; i < 3; i += 1) {
      const id = encodeId({ s: "kw", i: `lossy-${i}`, d: 200 });
      const res = await worker.fetch(new Request(`https://example.workers.dev/stream/${id}`));
      assert.equal(res.status, 404);
    }
    assert.equal(isCircuitOpen("kw"), false);
    const snap = getBenchmarkSnapshot().find((s) => s.source === "kw");
    assert.equal(snap.streamFailures, 0);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("validation, secret prefix, empty relevance, duration units, and HEAD enforcement", async () => {
  const badFbId = encodeId({ s: "gd", i: "", fb: [null, { s: "kw" }] });
  const rBad = await worker.fetch(new Request(`https://example.workers.dev/stream/${badFbId}`));
  assert.equal(rBad.status, 404);
  assert.equal(rBad.headers.get("access-control-allow-origin"), "*");
  assert.equal(isValidSourceRef(null), false);
  assert.equal(isValidSourceRef({ s: "gd", i: "123" }), true);
  assert.equal(isValidSourceRef({ s: "kw", i: "456" }), true);
  assert.equal(isValidSourceRef({ s: "kg", i: "abc" }), true);
  assert.equal(isValidSourceRef({ s: "ia", i: "abc", f: "track.flac" }), false);
  assert.equal(isValidSourceRef({ i: "abc", f: "track.flac" }), false);
  assert.equal(isValidSourceRef({ s: "mono", i: "abc" }), false);
  assert.equal(isValidSourceRef({ s: "pm", i: "abc" }), false);

  const envWithSecret = { ADDON_SECRET: "my-secret-42" };
  const denied = await worker.fetch(new Request("https://example.workers.dev/manifest.json"), envWithSecret);
  assert.equal(denied.status, 404);
  const allowed = await worker.fetch(
    new Request("https://example.workers.dev/my-secret-42/manifest.json"),
    envWithSecret,
  );
  assert.equal(allowed.status, 200);

  assert.equal(relevanceScore({ title: "Official Audio", artist: "???" }, "Moonlight Sonata", "Beethoven", "moonlight sonata"), 0);

  assert.equal(durationSeconds(10800, { isMs: false }), 10800);
  assert.equal(durationSeconds(240000, { isMs: true }), 240);

  const headSearch = await worker.fetch(new Request("https://example.workers.dev/search?q=test", { method: "HEAD" }));
  assert.equal(headSearch.status, 405);
  const headMan = await worker.fetch(new Request("https://example.workers.dev/manifest.json", { method: "HEAD" }));
  assert.equal(headMan.status, 200);
  assert.equal(await headMan.text(), "");
});

test("v1.2.1 manifest ETag 304, unknown stream 404, and FLAC-first source ranking", async () => {
  resetSourceMetrics();
  const manRes = await worker.fetch(new Request("https://example.workers.dev/manifest.json"));
  const etag = manRes.headers.get("etag");
  assert.equal(etag, '"v1.2.1"');
  const manJson = await manRes.json();
  assert.equal(manJson.name, "Lossless FLAC");
  const notMod = await worker.fetch(
    new Request("https://example.workers.dev/manifest.json", {
      headers: { "if-none-match": `W/${etag}` },
    }),
  );
  assert.equal(notMod.status, 304);

  const unknownRes = await worker.fetch(new Request("https://example.workers.dev/stream/nonexistent-id"));
  assert.equal(unknownRes.status, 404);

  // Source ranking prioritizes direct FLAC CDNs: gd < kw < kg
  assert.ok(getSourceScore("gd") < getSourceScore("kw"));
  assert.ok(getSourceScore("kw") < getSourceScore("kg"));
});

test("cachedSwr, rankAndFilterTracks cross-source fb, and route/helper basics", async () => {
  resetSourceMetrics();
  const ranked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kg", i: "kg1", d: 369 }), title: "Moonlight Sonata", artist: "Beethoven", duration: 369, format: "flac", _source: "kg", _tier: 2, _kbps: 900 },
      { id: encodeId({ s: "gd", i: "g1" }), title: "Moonlight Sonata", artist: "Beethoven", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "beethoven moonlight sonata", title: "Moonlight Sonata", artist: "Beethoven" },
  );
  assert.equal(decodeId(ranked[0].id).s, "gd");
  assert.deepEqual(decodeId(ranked[0].id).fb.map((f) => f.s), ["kg"]);

  let clock = 1_000_000;
  let calls = 0;
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v1");
  clock += 1500;
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v1");
  await Promise.all(pending);
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v2");

  assert.deepEqual(parseQualityMode("strict"), { preferFastCd: false, strictOnly: true });
  assert.equal(cleanTrackTitle("02. Moonlight Sonata.flac"), "Moonlight Sonata");
  assert.equal(estimateKbps(44_903_048, 200), 1796);
  assert.deepEqual(matchRoute("/secret/stream/xyz"), { route: "stream", id: "xyz", prefix: "/secret" });
  assert.deepEqual(matchRoute("/secret/play/pm/xyz"), { route: "not_found" });
});

test("security guards, ID3v2 FLAC, ALAC MP4 tail, word-boundary live penalty, circuit reset, and workers.dev cache", async () => {
  resetSourceMetrics();

  assert.equal(isValidSourceRef({ s: "gd", i: "1", d: 0.01 }), false);
  assert.equal(isValidSourceRef({ s: "gd", i: "1", d: 999999 }), false);
  assert.equal(isValidSourceRef({ s: "gd", i: "1", d: 210 }), true);

  assert.equal(isSafeUpstreamUrl("https://cdn.example/song.flac"), true);
  assert.equal(isSafeUpstreamUrl("http://127.0.0.1/secret"), false);
  assert.equal(isSafeUpstreamUrl("http://169.254.169.254/latest/meta-data/"), false);
  assert.equal(isSafeUpstreamUrl("http://10.0.0.5/internal"), false);
  assert.equal(isSafeUpstreamUrl("http://[::1]/x"), false);
  assert.equal(isSafeUpstreamUrl("file:///etc/passwd"), false);

  const flacCore = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
  const id3Flac = new Uint8Array(10 + 16 + flacCore.length);
  id3Flac.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 16], 0);
  id3Flac.set(flacCore, 26);
  const parsedId3 = parseFlacHeader(id3Flac, 20_000_000);
  assert.equal(parsedId3?.codec, "flac");
  assert.equal(parsedId3?.bitDepth, 16);

  const origFetch = globalThis.fetch;
  try {
    const ftypHead = new TextEncoder().encode("....ftypmp42....mdat" + "x".repeat(4096));
    const tailAlac = new TextEncoder().encode("....moov....alac....");
    globalThis.fetch = async (_u, opts) => {
      if (opts.headers.range.startsWith("bytes=0-")) {
        return new Response(ftypHead, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-4115/20000000" },
        });
      }
      return new Response(tailAlac, {
        status: 206,
        headers: { "content-type": "audio/mp4", "content-range": "bytes 19967232-19999999/20000000" },
      });
    };
    const probedAlac = await probeMedia("https://cdn.example/alac.m4a", { durationSec: 200, rangeBytes: 4095 });
    assert.equal(probedAlac.status, "ok");
    assert.equal(probedAlac.info.codec, "alac");
    assert.equal(probedAlac.info.isLossless, true);

    globalThis.fetch = async (_u, opts) => {
      if (opts.headers.range.startsWith("bytes=0-")) {
        return new Response(ftypHead, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-4115/20000000" },
        });
      }
      return new Response("rate limited", { status: 429 });
    };
    const tail429 = await probeMedia("https://cdn.example/alac429.m4a", { durationSec: 200, rangeBytes: 4095 });
    assert.equal(tail429.status, "rate_limited");
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(relevanceScore({ title: "Alive", artist: "Demo Band" }, "Alive", "Demo Band", "demo band alive"), 100);
  assert.equal(relevanceScore({ title: "Alive (Live at Studio)", artist: "Demo Band" }, "Alive", "Demo Band", "demo band alive"), 58);

  assert.equal(isEdgeCacheAvailable("my-addon.example.workers.dev"), false);

  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  assert.equal(isCircuitOpen("gd"), true);
  recordSourceLatency("gd", 200, true, 200, null, "stream");
  assert.equal(isCircuitOpen("gd"), false);
  recordSourceLatency("gd", 3000, false, 0, null, "search");
  assert.equal(isCircuitOpen("gd"), false);
  resetSourceMetrics();

  // Duration mismatch prevents attaching 10-min live recording as fb to 3-min studio track
  const durRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g1", d: 180 }), title: "Alive", artist: "Demo Band", duration: 180, format: "flac", _source: "gd", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "k1", d: 600 }), title: "Alive", artist: "Demo Band", duration: 600, format: "flac", _source: "kw", _tier: 2, _kbps: 900 },
    ],
    { q: "demo band alive", title: "Alive", artist: "Demo Band" },
  );
  assert.equal(decodeId(durRanked[0].id).fb, undefined);
});

test("E2E worker.fetch for OPTIONS, POST 405, /benchmark, and gd MP3 -> kw FLAC failover", async () => {
  resetSourceMetrics();

  const opt = await worker.fetch(new Request("https://example.workers.dev/search", { method: "OPTIONS" }));
  assert.equal(opt.status, 204);
  const post = await worker.fetch(new Request("https://example.workers.dev/search", { method: "POST" }));
  assert.equal(post.status, 405);
  const bench = await worker.fetch(new Request("https://example.workers.dev/benchmark"));
  assert.equal(bench.status, 200);
  const benchJson = await bench.json();
  assert.equal(benchJson.version, "1.2.1");
  assert.equal(benchJson.ranking.length, 3);
  assert.ok(Array.isArray(benchJson.mirrors?.gd) && benchJson.mirrors.gd.length === 5);
  assert.ok(Array.isArray(benchJson.mirrors?.kw) && benchJson.mirrors.kw.length === 3);
  assert.ok(Array.isArray(benchJson.mirrors?.kg) && benchJson.mirrors.kg.length === 1);

  const origFetch = globalThis.fetch;
  try {
    const flacBytes = new Uint8Array(64);
    flacBytes.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 }), 0);

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=gd-mp3-only")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.example/song.mp3", br: 320 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=kw-flac-1")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/kw-flac-1.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kuwo.cn/kw-flac-1.flac") {
        return new Response(flacBytes, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-63/20000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const failId = encodeId({ s: "gd", i: "gd-mp3-only", fb: [{ s: "kw", i: "kw-flac-1", d: 180 }] });
    const failRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${failId}`));
    assert.equal(failRes.status, 200);
    const failJson = await failRes.json();
    assert.equal(failJson.codec, "flac");
    assert.equal(failJson.isLossless, true);
    assert.equal(failJson.url, "https://cdn.kuwo.cn/kw-flac-1.flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("SSRF redirect guard, ID3v2 follow-up probe, strict FLAC-only, and 3-source failover chain", async () => {
  resetSourceMetrics();

  for (const bad of [
    "http://localhost./x",
    "http://metadata.google.internal./x",
    "http://printer.local./x",
    "http://224.0.0.1/x",
    "http://255.255.255.255/x",
    "http://[::127.0.0.1]/x",
    "http://[ff02::1]/x",
    "http://[fec0::1]/x",
    "http://[64:ff9b::127.0.0.1]/x",
    "http://[2002:7f00:1::]/x",
  ]) {
    assert.equal(isSafeUpstreamUrl(bad), false, `Expected blocked: ${bad}`);
  }

  await assert.rejects(
    safeFetch(
      "https://public.example/audio.flac",
      {},
      async (url) => {
        if (url === "https://public.example/audio.flac") {
          return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
        }
        return new Response("secret", { status: 200 });
      },
    ),
    /Blocked unsafe upstream URL/,
  );

  assert.equal(isValidSourceRef({ s: "gd", i: ".." }), false);
  assert.equal(isValidSourceRef({ s: "kw", i: "." }), false);
  assert.equal(isValidSourceRef({ s: "kg", i: ".." }), false);

  const origFetch = globalThis.fetch;
  try {
    const flacCore = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
    const id3Size = 2048;
    const bigId3Flac = new Uint8Array(10 + id3Size + flacCore.length);
    bigId3Flac.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, (id3Size >> 7) & 0x7f, id3Size & 0x7f], 0);
    bigId3Flac.set(flacCore, 10 + id3Size);

    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("music-api.gdstudio.xyz")) {
        return new Response(JSON.stringify({ url: "https://cdn.example/id3track.flac", br: 950 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u === "https://cdn.example/id3track.flac") {
        const m = /bytes=(\d+)-(\d+)/.exec(opts?.headers?.range || "bytes=0-1023");
        const s = Number(m[1]);
        const e = Math.min(Number(m[2]), bigId3Flac.length - 1);
        return new Response(bigId3Flac.subarray(s, e + 1), {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": `bytes ${s}-${e}/${bigId3Flac.length}` },
        });
      }
      return new Response(null, { status: 404 });
    };

    const gdId3Id = encodeId({ s: "gd", i: "id3-gd-1" });
    const gdRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${gdId3Id}`));
    assert.equal(gdRes.status, 200);
    const gdJson = await gdRes.json();
    assert.equal(gdJson.codec, "flac");
    assert.equal(gdJson.isLossless, true);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }

  // Self-generated fb IDs never exceed MAX_TRACK_ID_LENGTH (2048)
  const longIdRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-" + "x".repeat(240) }), title: "Long Song", artist: "Artist", format: "flac", _source: "gd", _tier: 1, _kbps: 900 },
      { id: encodeId({ s: "kw", i: "k-" + "y".repeat(240) }), title: "Long Song", artist: "Artist", format: "flac", _source: "kw", _tier: 1, _kbps: 900 },
      { id: encodeId({ s: "kg", i: "c-" + "z".repeat(240) }), title: "Long Song", artist: "Artist", format: "flac", _source: "kg", _tier: 1, _kbps: 900 },
    ],
    { q: "artist long song", title: "Long Song", artist: "Artist" },
  );
  for (const tr of longIdRanked) {
    assert.ok(tr.id.length <= 2048, `Generated ID exceeded 2048 chars: ${tr.id.length}`);
  }

  // All 3 direct-CDN sources (gd + kw + kg) link into fb chain
  const threeSrc = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g1" }), title: "Symphony No 5", artist: "Beethoven, Orchestra", duration: 338, format: "flac", _source: "gd", _tier: 1, _kbps: 946 },
      { id: encodeId({ s: "kw", i: "k1", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kg", i: "c1", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
    ],
    { q: "beethoven symphony no 5", title: "Symphony No 5", artist: "Beethoven" },
  );
  assert.equal(decodeId(threeSrc[0].id).s, "gd");
  assert.deepEqual(decodeId(threeSrc[0].id).fb.map((f) => f.s), ["kw", "kg"]);
});

test("best-playable retention, strict FLAC-in-MP4 rejection, half-open decay, duration guard, and matching", async () => {
  resetSourceMetrics();

  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  assert.equal(isCircuitOpen("gd"), true);
  assert.equal(isCircuitOpen("gd", Date.now() + 65_000), false);
  recordSourceLatency("gd", 2000, false, 0, null, "search");
  assert.equal(isCircuitOpen("gd"), false);
  resetSourceMetrics();

  const origFetch = globalThis.fetch;
  try {
    const flacInMp4 = new TextEncoder().encode("....ftypM4A ....moov....fLaC....");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=gd-hq-keep")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.example/hq.mp3", br: 320 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=kw-flac-mp4")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/flac-in-mp4.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kuwo.cn/flac-in-mp4.flac") {
        return new Response(flacInMp4, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-31/20000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    // Primary HQ retained when fallback fails (returns 200 MP3 instead of 404)
    const keepId = encodeId({ s: "gd", i: "gd-hq-keep", fb: [{ s: "kw", i: "kw-404" }] });
    const keepRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${keepId}`));
    assert.equal(keepRes.status, 200);
    const keepJson = await keepRes.json();
    assert.equal(keepJson.codec, "mp3");
    assert.equal(keepJson.bitrate, 320);

    // FLAC-in-MP4 rejected in quality=strict (requires container === "flac"), accepted in lossless
    const mp4FlacId = encodeId({ s: "kw", i: "kw-flac-mp4", d: 200 });
    assert.equal(
      (await worker.fetch(new Request(`https://example.workers.dev/stream/${mp4FlacId}?quality=strict`))).status,
      404,
    );
    assert.equal(
      (await worker.fetch(new Request(`https://example.workers.dev/stream/${mp4FlacId}?quality=lossless`))).status,
      200,
    );
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }

  assert.equal(
    cleanSearchQuery("Demo Artist - Sample Track (feat. Guest) [NCS Release]"),
    "Demo Artist Sample Track",
  );
  assert.equal(
    cleanSearchQuery("Example Band - Starlight Theme (Official Video)"),
    "Example Band Starlight Theme",
  );
  const durPref = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-nodur" }), title: "Starlight Theme", artist: "Example Band", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kw", i: "k-dur", d: 268 }), title: "Starlight Theme (Different Cut)", artist: "Example Band", duration: 268, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
    ],
    { q: "example band starlight theme", title: "Starlight Theme", artist: "Example Band" },
  );
  const durInherit = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-inherit" }), title: "Starlight Theme", artist: "Example Band", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kw", i: "k-src", d: 268 }), title: "Starlight Theme", artist: "Example Band", duration: 268, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
    ],
    { q: "example band starlight theme", title: "Starlight Theme", artist: "Example Band" },
  );
  assert.equal(decodeId(durInherit[0].id).s, "gd");
  assert.equal(durInherit[0].duration, 268);
  assert.equal(durInherit[1].duration, 268);
  assert.ok(durPref.length === 2);

  const dottedScore = relevanceScore(
    { title: "Signal Pulse", artist: "A.B.C.d." },
    "",
    "",
    "Signal Pulse A.B.C.d.",
  );
  const coverScore = relevanceScore(
    { title: "Signal Pulse", artist: "Other Artist" },
    "",
    "",
    "Signal Pulse A.B.C.d.",
  );
  assert.ok(dottedScore > coverScore, `Expected A.B.C.d. (${dottedScore}) > cover (${coverScore})`);
  assert.equal(
    relevanceScore({ title: "Nocturne Op 9", artist: "X.Y.Z." }, "Nocturne Op 9", "XYZ", "xyz nocturne op 9"),
    100,
  );

  // 2s duration buckets keep distinct cuts separate and embed sibling fallback
  const siblingRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kg", i: "dead-213", d: 213 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 213, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kg", i: "live-212", d: 212 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 212, format: "flac", _source: "kg", _tier: 2, _kbps: 980 },
      { id: encodeId({ s: "kw", i: "k-214", d: 214 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 214, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
    ],
    { q: "Signal Pulse A.B.C.d.", title: "Signal Pulse", artist: "A.B.C.d." },
  );
  assert.equal(siblingRanked.length, 3);
  assert.equal(decodeId(siblingRanked[0].id).s, "kw");
  assert.deepEqual(
    decodeId(siblingRanked[0].id).fb.map((f) => `${f.s}:${f.i}`),
    ["kg:dead-213", "kg:live-212"],
  );

  // Two distinct cuts 6s apart (195s soundtrack vs 189s album) must NEVER cross-failover
  const cutRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "k-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "k-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "g-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "g-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kg", i: "c-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kg", i: "c-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
    ],
    { q: "overture theme demo quartet", title: "Overture Theme", artist: "Demo Quartet" },
  );
  const cut195 = cutRanked.find((t) => decodeId(t.id).i === "k-195");
  const cut189 = cutRanked.find((t) => decodeId(t.id).i === "k-189");
  assert.deepEqual(decodeId(cut195.id).fb.map((f) => `${f.s}:${f.i}`), ["gd:g-195", "kg:c-195"]);
  assert.deepEqual(decodeId(cut189.id).fb.map((f) => `${f.s}:${f.i}`), ["gd:g-189", "kg:c-189"]);

  // Probed FLAC whose real STREAMINFO duration differs >5s from advertised parsed.d is rejected in /stream
  const origFetch2 = globalThis.fetch;
  try {
    const flac30s = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 30 });
    const flac195s = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 195 });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=k-preview")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/k-preview.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=k-full195")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/k-full195.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kuwo.cn/k-preview.flac") {
        return new Response(flac30s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/3500000" },
        });
      }
      if (u === "https://cdn.kuwo.cn/k-full195.flac") {
        return new Response(flac195s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/25000000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const mismatchId = encodeId({
      s: "kw",
      i: "k-preview",
      d: 195,
      fb: [{ s: "kw", i: "k-full195", d: 195 }],
    });
    const resMismatch = await worker.fetch(new Request(`https://example.workers.dev/stream/${mismatchId}`));
    assert.equal(resMismatch.status, 200);
    assert.equal((await resMismatch.json()).url, "https://cdn.kuwo.cn/k-full195.flac");

    // 429 rate-limit opens shorter 20s circuit (recovers by +25s) and search bypasses open circuits on 0 hits
    resetSourceMetrics();
    recordSourceLatency("kw", 300, false, 429, null, "stream");
    recordSourceLatency("kw", 300, false, 429, null, "stream");
    assert.equal(isCircuitOpen("kw"), true);
    assert.equal(isCircuitOpen("kw", Date.now() + 25_000), false);

    resetSourceMetrics();
    recordSourceLatency("kw", 300, false, 429, null, "stream");
    recordSourceLatency("kw", 300, false, 429, null, "stream");
    recordSourceLatency("gd", 500, false, 520, null, "stream");
    recordSourceLatency("gd", 500, false, 520, null, "stream");
    recordSourceLatency("kg", 500, false, 520, null, "stream");
    recordSourceLatency("kg", 500, false, 520, null, "stream");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'kw-bypass','SONGNAME':'Prelude in C','ARTIST':'B.A.C.H.','ALBUM':'Prelude','DURATION':'204','FORMATS':'ALFLAC','MINFO':'format:flac,size:22.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const bypassRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=prelude+in+c+b.a.c.h.&title=Prelude+in+C&artist=B.A.C.H."),
    );
    assert.equal(bypassRes.status, 200);
    const bypassJson = await bypassRes.json();
    assert.equal(bypassJson.tracks.length, 1);
    assert.equal(bypassJson.tracks[0].title, "Prelude in C");
  } finally {
    globalThis.fetch = origFetch2;
    resetSourceMetrics();
  }
});

test("NetEase non-CF resolver pool failover, HTTPS upgrade, dummy host rejection, and Kuwo parser + stream", async () => {
  resetSourceMetrics();

  // Kuwo single-quoted pseudo-JSON parser, artist entity decoding, and escape guards
  const parsedKw = parseKuwoJson(
    "{'abslist':[{'DC_TARGETID':'555001','NAME':'Nocturne&nbsp;No.2-《Demo&nbsp;Series》TV动画片尾曲','ARTIST':'Demo&nbsp;Band&amp;Soloist\\u0026Guest','ALBUM':'Demo &quot;Album&quot;','DURATION':'225','FORMATS':'HIRFLAC|MP3320','MINFO':'level:ff,format:flac,size:27.45Mb'}]}",
  );
  assert.equal(parsedKw?.abslist?.[0]?.DC_TARGETID, "555001");
  assert.equal(cleanKuwoTitle(parsedKw.abslist[0].NAME), "Nocturne No.2");
  assert.equal(cleanKuwoArtist("String&nbsp;Chamber&nbsp;Quartet"), "String Chamber Quartet");
  assert.equal(cleanKuwoArtist("Soloist\\u0026Guest"), "Soloist, Guest");
  assert.equal(cleanKuwoArtist("O&#39;Connor&amp;Ensemble"), "O'Connor, Ensemble");
  assert.equal(cleanKuwoArtist("Demo&nbsp;Band&amp;Soloist\\u0026Guest"), "Demo Band, Soloist, Guest");
  assert.equal(parseKuwoJson("{'title':'Don\\'t Play \"Now\"'}").title, 'Don\'t Play "Now"');
  assert.equal(parseKuwoJson("<html>WAF blocked</html>"), null);
  assert.equal(parseKuwoJson("{'a':'x\\\ny'}")?.a, "x y");
  assert.equal(isValidSourceRef({ s: "kw", i: "555001", d: 225 }), true);

  const origFetch = globalThis.fetch;
  try {
    const flac24 = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 225 });
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 225 });

    // 1. NetEase pool: kxwa returns MP3 downgrade -> bileizhen self-redirects ->
    //    jfjt succeeds with 24-bit FLAC (verified Referer header + http->https upgrade!)
    let seenJfjtReferer = "";
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Response(JSON.stringify({ code: 200, url: "http://m701.music.126.net/demo/low.mp3", br: 320 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("api.bileizhen.top")) {
        assert.equal(opts?.redirect, "manual");
        return new Response(null, { status: 302, headers: { location: "/error-page" } });
      }
      if (u.includes("dm.jfjt.cc/Song_V1")) {
        seenJfjtReferer = String(opts?.headers?.referer || "");
        return new Response(
          JSON.stringify({ status: 200, data: { url: "http://m801.music.126.net/demo/track24.flac" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m801.music.126.net/demo/track24.flac") {
        return new Response(flac24, {
          status: 206,
          headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-25/50000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const neId = encodeId({ s: "gd", i: "ne-pool-1", d: 225 });
    const neRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${neId}?quality=hires`));
    assert.equal(neRes.status, 200);
    const neJson = await neRes.json();
    assert.equal(seenJfjtReferer, "https://dm.jfjt.cc/");
    assert.equal(neJson.url, "https://m801.music.126.net/demo/track24.flac");
    assert.equal(neJson.bitDepth, 24);
    assert.equal(neJson.sampleRate, 96000);
    assert.equal(neJson.mimeType, "audio/flac");

    // 2. HQ fallback: if all NetEase resolvers only have 320k lossy, lossless returns 200 while strict returns 404;
    //    bps bitrates (128000) normalize to 128 kbps and are rejected below the 256 kbps HQ floor.
    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        if (u.includes("ne-m4a-only")) {
          return new Response(
            JSON.stringify({ code: 200, br: 320000, url: "http://m701.music.126.net/demo/only320.m4a" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("ne-low-br")) {
          return new Response(
            JSON.stringify({ code: 200, br: 128000, url: "http://m701.music.126.net/demo/low128.mp3" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 200, url: "http://m701.music.126.net/demo/only320.mp3" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 200, url: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const neMp3Id = encodeId({ s: "gd", i: "ne-mp3-only", d: 225 });
    const hqRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${neMp3Id}?quality=lossless`));
    assert.equal(hqRes.status, 200);
    assert.equal((await hqRes.json()).codec, "mp3");
    const strictMp3Res = await worker.fetch(new Request(`https://example.workers.dev/stream/${neMp3Id}?quality=strict`));
    assert.equal(strictMp3Res.status, 404);

    const neM4aId = encodeId({ s: "gd", i: "ne-m4a-only", d: 225 });
    const m4aRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${neM4aId}?quality=lossless`));
    assert.equal(m4aRes.status, 200);
    const m4aJson = await m4aRes.json();
    assert.equal(m4aJson.codec, "aac");
    assert.equal(m4aJson.container, "mp4");
    assert.equal(m4aJson.mimeType, "audio/mp4");
    assert.equal(m4aJson.bitrate, 320);

    const neLowId = encodeId({ s: "gd", i: "ne-low-br", d: 225 });
    assert.equal(
      (await worker.fetch(new Request(`https://example.workers.dev/stream/${neLowId}?quality=lossless`))).status,
      404,
    );

    // 3. Healthy 200 catalog misses across all NetEase resolvers must not open the gd circuit.
    resetSourceMetrics();
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 200, encrypted: true, url: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    for (let i = 0; i < 3; i += 1) {
      const missId = encodeId({ s: "gd", i: `vip-miss-${i}`, d: 200 });
      assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${missId}`))).status, 404);
    }
    assert.equal(isCircuitOpen("gd"), false);

    // 4. Kuwo: kxwa kwplay.php 302 unwrap -> direct *.kuwo.cn FLAC; encrypted:1 / dummy host / aac rejected ->
    //    haitangw & nxinxz failover; searchKuwo E2E with real ExecutionContext.waitUntil & DC_TARGETID:"0".
    resetSourceMetrics();
    let haitangwCalled = false;
    let nxinxzCalled = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'0','MUSICRID':'MUSIC_555002','NAME':'Nocturne No.2','ARTIST':'Demo&nbsp;Band\\\\\\\\u0026Guest','ALBUM':'Demo','DURATION':'225','FORMATS':'HIRFLAC','MINFO':'format:flac,size:26.0Mb'},{'DC_TARGETID':'555003','NAME':'MP3 Only','ARTIST':'Demo','DURATION':'200','FORMATS':'MP3320','MINFO':'format:mp3'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=555002")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://yy.kxwa.top/lx/api/kwplay.php?mid=555002&q=flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/kwplay.php?mid=555002")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://bd-lv.kuwo.cn/demo/555002.flac" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=555004")) {
        // Numeric encrypted: 1 & mflac must be rejected cleanly!
        return new Response(
          JSON.stringify({ code: 200, encrypted: 1, format: "mflac", url: "https://yy.kxwa.top/lx/api/kwdec.php?mid=555004" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("musicapi.haitangw.net/music/kw.php") && u.includes("id=555004")) {
        haitangwCalled = true;
        // Dummy trailing-dot gitcode host must be rejected -> falls over to nxinxz!
        return new Response(
          JSON.stringify({ code: 200, data: { url: "https://raw.gitcode.com./dummy/preview.flac" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.nxinxz.com/kw.php") && u.includes("id=555004")) {
        nxinxzCalled = true;
        return new Response(
          JSON.stringify({ code: 200, data: { url: "http://car-lv.kuwo.cn/demo/555004.flac" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/demo/555002.flac" || u === "https://car-lv.kuwo.cn/demo/555004.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/x-flac", "content-range": "bytes 0-25/26000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    // Pass a real Cloudflare-like ExecutionContext with waitUntil to verify no ctx.waitUntil recursion.
    const pendingWaitUntil = [];
    const execCtx = {
      waitUntil(promise) {
        pendingWaitUntil.push(promise);
      },
    };
    const kwSearchRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=nocturne+no+2&title=Nocturne+No.2&artist=Demo+Band"),
      {},
      execCtx,
    );
    await Promise.allSettled(pendingWaitUntil);
    assert.equal(kwSearchRes.status, 200);
    const kwSearchJson = await kwSearchRes.json();
    assert.equal(kwSearchJson.tracks.length, 1);
    assert.equal(decodeId(kwSearchJson.tracks[0].id).i, "555002");
    assert.equal(kwSearchJson.tracks[0].artist, "Demo Band, Guest");
    assert.ok(pendingWaitUntil.length > 0);

    // Unwraps kxwa kwplay.php 302 to direct https://bd-lv.kuwo.cn/.../*.flac!
    const kwId = encodeId({ s: "kw", i: "555002", d: 225 });
    const kwRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${kwId}?quality=strict`), {}, execCtx);
    assert.equal(kwRes.status, 200);
    const kwJson = await kwRes.json();
    assert.equal(kwJson.url, "https://bd-lv.kuwo.cn/demo/555002.flac");
    assert.equal(kwJson.codec, "flac");
    assert.equal(kwJson.mimeType, "audio/flac");
    assert.equal(kwJson.bitDepth, 16);

    // Rejects kxwa encrypted:1/kwdec.php and haitangw dummy gitcode host -> falls over to nxinxz FLAC.
    const kwFailoverId = encodeId({ s: "kw", i: "555004", d: 225 });
    const kwFailoverRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kwFailoverId}?quality=hires`),
      {},
      execCtx,
    );
    assert.equal(kwFailoverRes.status, 200);
    assert.equal(haitangwCalled, true);
    assert.equal(nxinxzCalled, true);
    const kwFailoverJson = await kwFailoverRes.json();
    assert.equal(kwFailoverJson.url, "https://car-lv.kuwo.cn/demo/555004.flac");
    assert.equal(kwFailoverJson.codec, "flac");

    // 5. SSRF redirect on third-party resolver (302 -> metadata IP) is blocked cleanly.
    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      if (String(url).includes("yy.kxwa.top")) {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
      }
      return new Response(null, { status: 404 });
    };
    const ssrfId = encodeId({ s: "gd", i: "ssrf-check", d: 200 });
    assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${ssrfId}`))).status, 404);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("concatenated Artist-Title uploads rank below canonical multi-source tracks without false positives", () => {
  resetSourceMetrics();
  const ranked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "kw-concat", d: 195 }), title: "Demo Trio - Overture Theme", artist: "Demo Trio", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kg", i: "kg-concat", d: 195 }), title: "Demo Trio Overture Theme", artist: "Demo Trio", duration: 195, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kg", i: "kg-mirror", d: 195 }), title: "Demo Trio Overture Theme", artist: "Demo Trio Overture Theme", duration: 195, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "kw-comp", d: 195 }), title: "Demo Trio - Overture Theme", artist: "Various Artists", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "gd-cover-120", d: 120 }), title: "Overture Theme", artist: "Demo Trio", duration: 120, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kg", i: "kg-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "kw-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
    ],
    { q: "Demo Trio Overture Theme" },
  );

  assert.equal(decodeId(ranked[0].id).i, "gd-canon-195");
  assert.deepEqual(
    decodeId(ranked[0].id).fb.map((f) => f.s),
    ["kw", "kg"],
  );
  const topFourIds = ranked.slice(0, 4).map((t) => decodeId(t.id).i);
  assert.deepEqual(topFourIds, ["gd-canon-195", "gd-cover-120", "kw-canon-195", "kg-canon-195"]);
  const concatIds = new Set(["kw-concat", "kg-concat", "kg-mirror", "kw-comp"]);
  for (const row of ranked.slice(0, 4)) {
    assert.equal(concatIds.has(decodeId(row.id).i), false);
  }

  assert.equal(relevanceScore({ title: "Crimson Crown", artist: "Crown" }, "", "", "Crown Crimson Crown"), 90);
  assert.equal(relevanceScore({ title: "Crimson Crown", artist: "Crown" }, "", "", "Crimson Crown"), 90);
  assert.equal(relevanceScore({ title: "Crown of Dawn", artist: "Crown" }, "", "", "Crown of Dawn"), 90);
  assert.equal(relevanceScore({ title: "Demo Quartet - Remastered", artist: "Demo Quartet" }, "", "", "Demo Quartet"), 90);
  assert.equal(relevanceScore({ title: "Demo Quartet - Live", artist: "Demo Quartet" }, "", "", "Demo Quartet Live"), 90);

  const outlierDurTest = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "gd-outlier-120", d: 120 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 120, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kw", i: "kw-nodur" }), title: "Sonata Four", artist: "Demo Ensemble", format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "gd-real-195", d: 195 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kg", i: "kg-real-195", d: 195 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 195, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
    ],
    { q: "Demo Ensemble Sonata Four" },
  );
  assert.equal(decodeId(outlierDurTest[0].id).i, "gd-real-195");

  const multiArtistComp = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "kw-multi-comp", d: 195 }), title: "Demo Trio, Soloist - Overture Theme", artist: "Various Artists", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "gd-multi-canon", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "Demo Trio Soloist Overture Theme" },
  );
  assert.equal(decodeId(multiArtistComp[0].id).i, "gd-multi-canon");

  const selfTitledProtected = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "obscure-dawn", d: 180 }), title: "Dawn", artist: "Silver", duration: 180, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-self-titled", d: 240 }), title: "Silver Dawn", artist: "Silver Dawn", duration: 240, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kg", i: "kg-self-titled", d: 240 }), title: "Silver Dawn", artist: "Silver Dawn", duration: 240, format: "flac", _source: "kg", _tier: 2, _kbps: 950 },
    ],
    { q: "Silver Dawn" },
  );
  assert.equal(decodeId(selfTitledProtected[0].id).i, "gd-self-titled");

  // An unrelated artist/title coincidence ("Melody" by "My") must NOT demote "My Melody" by "Other Quartet".
  const noFalsePositive = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "obscure-1", d: 180 }), title: "Melody", artist: "My", duration: 180, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "real-my-melody", d: 210 }), title: "My Melody", artist: "Other Quartet", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "My Melody Other Quartet" },
  );
  assert.equal(decodeId(noFalsePositive[0].id).i, "real-my-melody");
});

test("bilingual CJK-Latin titles bridge katakana prolonged marks and query Asian catalogs in CJK", async () => {
  resetSourceMetrics();

  // Parser handles CJK-Latin, Latin-CJK, and Latin (CJK), while rejecting Artist and version tags.
  assert.deepEqual(extractBilingualTitle("ノクターンエコー - Nocturne Echo", "Demo Synth"), {
    cjk: "ノクターンエコー",
    latin: "Nocturne Echo",
    cjkCore: "ノクタンエコ",
  });
  assert.deepEqual(extractBilingualTitle("Nocturne Echo (ノクターンエコー)", "Demo Synth"), {
    cjk: "ノクターンエコー",
    latin: "Nocturne Echo",
    cjkCore: "ノクタンエコ",
  });
  assert.equal(extractBilingualTitle("紅ノ月 - Demo Synth", "Demo Synth"), null);
  assert.equal(extractBilingualTitle("ノクターンエコー - Off Vocal", "Demo Synth"), null);
  assert.equal(extractBilingualTitle("ノクターンエコー - Anime Size", "Demo Synth"), null);

  // E2E /search: BitChord sends English-only `q` + bilingual `title` ("CJK - Latin") + `artist`.
  const origFetch = globalThis.fetch;
  const seenNeteaseQueries = [];
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const parsedUrl = new URL(u);
        const s = parsedUrl.searchParams.get("s") || "";
        seenNeteaseQueries.push(s);
        if (s.includes("ノクターンエコー")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 2,
                songs: [
                  {
                    id: 900101,
                    name: "ノクターンエコー",
                    ar: [{ name: "Demo Synth" }],
                    al: { name: "ノクターンエコー" },
                    dt: 225000,
                  },
                  {
                    id: 900102,
                    name: "ノクターンエコー (Off Vocal)",
                    ar: [{ name: "Demo Synth" }],
                    al: { name: "ノクターンエコー" },
                    dt: 226000,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 200, result: { songCount: 0, songs: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const parsedUrl = new URL(u);
        if ((parsedUrl.searchParams.get("all") || "").includes("ノクターンエコー")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'900201','NAME':'ノクターンエコー','ARTIST':'Demo&nbsp;Synth','ALBUM':'ノクターンエコー','DURATION':'226','FORMATS':'HIRFLAC','MINFO':'format:flac,size:26.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };

    const req = new Request(
      `https://example.workers.dev/search?q=${encodeURIComponent("nocturne echo demo synth")}&title=${encodeURIComponent("ノクターンエコー - Nocturne Echo")}&artist=${encodeURIComponent("Demo Synth")}`,
    );
    const res = await worker.fetch(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(seenNeteaseQueries.some((s) => s.includes("ノクターンエコー")));
    assert.equal(body.tracks[0].title, "ノクターンエコー - Nocturne Echo");
    assert.equal(body.tracks[0].artist, "Demo Synth");
    assert.equal(body.tracks[0].duration, 225);
    assert.deepEqual(
      decodeId(body.tracks[0].id).fb.map((f) => f.s),
      ["kw"],
    );
    // Off Vocal take must NEVER be rewritten to look like the vocal studio cut!
    const offVocal = body.tracks.find((t) => t.title.includes("Off Vocal"));
    assert.ok(offVocal);
    assert.equal(offVocal.title, "ノクターンエコー (Off Vocal)");

    // E2E q-only client (no title/artist params): falls back to iTunes JP when Latin search has no full-token match!
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 777111, trackName: "ノクターンエコー (Off Vocal)", artistName: "Demo Synth", trackTimeMillis: 226000 },
              { trackId: 777112, trackName: "ノクターンエコー", artistName: "Demo Synth", trackTimeMillis: 225000 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("ノクターンエコー")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 900105, name: "ノクターンエコー", ar: [{ name: "Demo Synth" }], al: { name: "ノクターンエコー" }, dt: 225000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 900999, name: "Echo Only", ar: [{ name: "Other Act" }], al: { name: "Other" }, dt: 300000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const qOnlyRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("nocturne echo demo synth")}`),
    );
    assert.equal(qOnlyRes.status, 200);
    const qOnlyBody = await qOnlyRes.json();
    assert.equal(qOnlyBody.tracks[0].title, "ノクターンエコー - nocturne echo");
    assert.equal(qOnlyBody.tracks[0].artist, "Demo Synth");
    assert.equal(qOnlyBody.tracks[0].duration, 225);

    // E2E q-only client when iTunes JP returns 403/rate-limited: extracts CJK bridge directly from Kuwo's #1 hit!
    let itunesHitOnKuwoBridge = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com")) {
        itunesHitOnKuwoBridge = true;
        return new Response(null, { status: 403 });
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        // Kuwo strips "(Off Vocal)" from NAME while keeping it in SONGNAME — smaller-kbps Off Vocal MUST NOT overwrite vocal!
        return new Response(
          "{'abslist':[{'DC_TARGETID':'900301','NAME':'エコーテーマ','SONGNAME':'エコーテーマ-《Demo》TV动画片尾曲','ARTIST':'Demo&nbsp;Synth','ALBUM':'エコーテーマ','DURATION':'226','FORMATS':'ALFLAC','MINFO':'format:flac,size:27.5Mb'},{'DC_TARGETID':'900309','NAME':'エコーテーマ','SONGNAME':'エコーテーマ&nbsp;(Off&nbsp;Vocal)','ARTIST':'Demo&nbsp;Synth','ALBUM':'エコーテーマ','DURATION':'226','FORMATS':'ALFLAC','MINFO':'format:flac,size:25.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("エコーテーマ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 900302, name: "エコーテーマ", ar: [{ name: "Demo Synth" }], al: { name: "エコーテーマ" }, dt: 225000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 900399, name: "Theme Only", ar: [{ name: "Other Act" }], al: { name: "Other" }, dt: 300000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const kwBridgeRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("echo theme demo synth")}`),
    );
    assert.equal(kwBridgeRes.status, 200);
    const kwBridgeBody = await kwBridgeRes.json();
    assert.equal(itunesHitOnKuwoBridge, false);
    assert.equal(kwBridgeBody.tracks[0].title, "エコーテーマ - echo theme");
    assert.equal(kwBridgeBody.tracks[0].artist, "Demo Synth");
    assert.equal(kwBridgeBody.tracks[0].duration, 225);
    assert.deepEqual(
      decodeId(kwBridgeBody.tracks[0].id).fb.map((f) => `${f.s}:${f.i}`),
      ["kw:900301"],
    );
    const kwOffVocal = kwBridgeBody.tracks.find((t) => decodeId(t.id).i === "900309");
    assert.ok(kwOffVocal);
    assert.equal(kwOffVocal.title, "エコーテーマ (Off Vocal)");

    // Title-only q (no artist) where Latin results are only subtitle covers (rel=70): bridges via iTunes JP+US!
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [{ trackId: 888111, trackName: "ミストテーマ", artistName: "Demo Synth", trackTimeMillis: 225000 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/lookup?id=888111")) {
        return new Response(
          JSON.stringify({
            results: [{ trackId: 888111, trackName: "Mist Theme", artistName: "Demo Synth", trackTimeMillis: 225000 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("ミストテーマ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 900401, name: "ミストテーマ", ar: [{ name: "Demo Synth" }], al: { name: "ミストテーマ" }, dt: 225000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 900499, name: "Mist Theme (Piano Cover)", ar: [{ name: "Cover Pianist" }], al: { name: "Covers" }, dt: 140000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const titleOnlyRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("mist theme")}`),
    );
    assert.equal(titleOnlyRes.status, 200);
    const titleOnlyBody = await titleOnlyRes.json();
    assert.equal(titleOnlyBody.tracks[0].title, "ミストテーマ - Mist Theme");
    assert.equal(titleOnlyBody.tracks[0].artist, "Demo Synth");

    // Failed bridge on topInitialRel < 70 must NOT poison search cache: immediate retry succeeds when Kuwo recovers!
    let attemptNum = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("search.kuwo.cn/r.s")) {
        if (attemptNum === 1) return new Response(null, { status: 503 });
        return new Response(
          "{'abslist':[{'DC_TARGETID':'900501','NAME':'パルスライト','SONGNAME':'パルスライト','ARTIST':'Demo&nbsp;Synth','ALBUM':'パルスライト','DURATION':'210','FORMATS':'ALFLAC','MINFO':'format:flac,size:25.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("パルスライト")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 900502, name: "パルスライト", ar: [{ name: "Demo Synth" }], al: { name: "パルスライト" }, dt: 210000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 900599, name: "Pulse Only", ar: [{ name: "Unrelated Band" }], al: { name: "Other" }, dt: 290000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    attemptNum = 1;
    const firstTry = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("pulse light demo synth")}`),
    );
    assert.equal(firstTry.status, 200);
    assert.equal((await firstTry.json()).tracks[0].artist, "Unrelated Band");
    attemptNum = 2;
    const secondTry = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("pulse light demo synth")}`),
    );
    assert.equal(secondTry.status, 200);
    const secondBody = await secondTry.json();
    assert.equal(secondBody.tracks[0].title, "パルスライト - pulse light");
    assert.equal(secondBody.tracks[0].artist, "Demo Synth");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("cross-script hardening: Kuwo take preservation, Deezer JA+EN ISRC/B-side guards, karaoke penalty, and cache safety", async () => {
  resetSourceMetrics();

  // 1. cleanKuwoTitle preserves variant/take tags inside or after promo suffixes without harming normal titles.
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》TV动画片尾曲"), "エコーテーマ");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》TV动画片尾曲 (Off Vocal)"), "エコーテーマ (Off Vocal)");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》TV动画片尾曲 (TV Size)"), "エコーテーマ (TV Size)");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》TV动画片尾曲 (Inst.)"), "エコーテーマ (Inst.)");
  assert.equal(cleanKuwoTitle("エコーテーマ（TV动画片尾曲 伴奏）"), "エコーテーマ (伴奏)");

  // 2. extractBilingualTitle rejects multi-word variant suffixes and CJK penalty tags.
  assert.equal(extractBilingualTitle("ノクターン - TV Size Ver.", "Demo Synth"), null);
  assert.equal(extractBilingualTitle("ノクターン - Inst. Ver.", "Demo Synth"), null);
  assert.equal(extractBilingualTitle("ノクターン - 2024 Remaster", "Demo Synth"), null);
  assert.equal(extractBilingualTitle("ノクターン伴奏 - Nocturne", "Demo Synth"), null);

  // 3. Hard karaoke/tribute penalty + spaceless compact token matching keeps vocal tracks ahead of karaoke.
  const karaokeRanked = rankAndFilterTracks(
    [
      {
        id: encodeId({ s: "gd", i: "k-1", d: 182 }),
        title: "Blue Wave (Originally Performed by DemoBand) (Karaoke Version)",
        artist: "CoverKaraoke",
        duration: 182,
        format: "flac",
        _source: "gd",
        _tier: 2,
        _kbps: 950,
      },
      {
        id: encodeId({ s: "gd", i: "v-1", d: 91 }),
        title: "Blue Wave",
        artist: "Demo Band",
        duration: 91,
        format: "flac",
        _source: "gd",
        _tier: 2,
        _kbps: 1000,
      },
    ],
    { q: "blue wave demoband" },
  );
  assert.equal(decodeId(karaokeRanked[0].id).i, "v-1");

  const origFetch = globalThis.fetch;
  try {
    // 4. Deezer JA+EN skips Off Vocal, B-side ("Side Track"), and non-East-Asian ISRC; bridges CJK artist + upgrades <120s cut!
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const lang = String(opts.headers?.["accept-language"] || "");
        if (lang.startsWith("ja")) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 10, isrc: "USUM70000001", title: "ウェーブソング", artist: { name: "Demo Band" } },
                { id: 11, isrc: "JPDM02600001", title: "ウェーブソング (Off Vocal)", artist: { name: "デモバンド" } },
                { id: 12, isrc: "JPDM02600002", title: "暗闘デモ", artist: { name: "デモバンド" } },
                { id: 13, isrc: "JPDM02600003", title: "ウェーブソング", artist: { name: "デモバンド" } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: 10, isrc: "USUM70000001", title: "Wave Song", artist: { name: "Demo Band" } },
              { id: 11, isrc: "JPDM02600001", title: "Wave Song (Off Vocal)", artist: { name: "DemoBand" } },
              { id: 12, isrc: "JPDM02600002", title: "Side Track", artist: { name: "DemoBand" } },
              { id: 13, isrc: "JPDM02600003", title: "Wave Song", artist: { name: "DemoBand" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("ウェーブソング")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 2,
                songs: [
                  { id: 910101, name: "ウェーブソング", ar: [{ name: "DemoBand" }], al: { name: "ウェーブソング" }, dt: 218000 },
                  { id: 910102, name: "ウェーブソング", ar: [{ name: "デモバンド" }], al: { name: "Instrumental Collection" }, dt: 218000 },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 910199, name: "Wave Song", ar: [{ name: "Demo Band" }], al: { name: "Short Cut" }, dt: 91000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const shortUpgradeRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("wave song demoband")}`),
    );
    assert.equal(shortUpgradeRes.status, 200);
    const shortUpgradeBody = await shortUpgradeRes.json();
    // Full 218s vocal track (credited in Latin) bridges cleanly and beats the 91s cut; Instrumental album track is NOT bridged.
    assert.equal(shortUpgradeBody.tracks[0].title, "ウェーブソング - Wave Song");
    assert.equal(shortUpgradeBody.tracks[0].artist, "DemoBand");
    assert.equal(shortUpgradeBody.tracks[0].duration, 218);
    const instAlbumTrack = shortUpgradeBody.tracks.find((t) => decodeId(t.id).i === "910102");
    if (instAlbumTrack) {
      assert.equal(instAlbumTrack.title, "ウェーブソング");
    }

    // 5. Cover-subtitle hit on gd still triggers cross-script bridge and promotes canonical CJK gd hit!
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const lang = String(opts.headers?.["accept-language"] || "");
        const title = lang.startsWith("ja") ? "紅蓮デモ" : "Crimson Lotus";
        return new Response(
          JSON.stringify({ data: [{ id: 20, isrc: "JPDM02600020", title, artist: { name: "Demo Vocalist" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("紅蓮デモ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 920201, name: "紅蓮デモ", ar: [{ name: "Demo Vocalist" }], al: { name: "紅蓮デモ" }, dt: 236000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [
                {
                  id: 920299,
                  name: 'Crimson Lotus (by "Demo Vocalist")',
                  ar: [{ name: "Cover Singer" }],
                  al: { name: "Covers" },
                  dt: 236000,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const coverBridgeRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("crimson lotus demo vocalist")}`),
    );
    assert.equal(coverBridgeRes.status, 200);
    const coverBridgeBody = await coverBridgeRes.json();
    assert.equal(decodeId(coverBridgeBody.tracks[0].id).s, "gd");
    assert.equal(coverBridgeBody.tracks[0].title, "紅蓮デモ - Crimson Lotus");

    // 6. Wave 2 all-fail must NOT clobber Wave 1 or poison search cache; Wave 1 empty + failed bridge must NOT set emptyCacheKey!
    let emptyAttempt = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        if (emptyAttempt === 1) return new Response(null, { status: 503 });
        const lang = String(opts.headers?.["accept-language"] || "");
        const title = lang.startsWith("ja") ? "空のテーマ" : "Empty Retry";
        return new Response(
          JSON.stringify({ data: [{ id: 30, isrc: "JPDM02600030", title, artist: { name: "Demo Artist" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (emptyAttempt === 2 && s.includes("空のテーマ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 930301, name: "空のテーマ", ar: [{ name: "Demo Artist" }], al: { name: "空のテーマ" }, dt: 200000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 200, result: { songCount: 0, songs: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };
    emptyAttempt = 1;
    const emptyFirst = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("empty retry demo artist")}`),
    );
    assert.deepEqual((await emptyFirst.json()).tracks, []);
    emptyAttempt = 2;
    const emptySecond = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("empty retry demo artist")}`),
    );
    const emptySecondBody = await emptySecond.json();
    assert.equal(emptySecondBody.tracks[0].title, "空のテーマ - Empty Retry");

    // 7. Wave 2 all-fail when settledKw held unrelated Latin rows must NOT wipe Wave 1 or poison search cache!
    let wave2Attempt = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const lang = String(opts.headers?.["accept-language"] || "");
        const title = lang.startsWith("ja") ? "星光テーマ" : "Starlight Echo";
        return new Response(
          JSON.stringify({ data: [{ id: 40, isrc: "JPDM02600040", title, artist: { name: "Demo Solo" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("星光テーマ")) {
          if (wave2Attempt === 1) return new Response(null, { status: 503 });
          return new Response(
            "{'abslist':[{'DC_TARGETID':'940401','NAME':'星光テーマ','SONGNAME':'星光テーマ','ARTIST':'Demo&nbsp;Solo','ALBUM':'星光テーマ','DURATION':'215','FORMATS':'ALFLAC','MINFO':'format:flac,size:25.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
        // Wave 1 unrelated Latin row on Kuwo
        return new Response(
          "{'abslist':[{'DC_TARGETID':'940499','NAME':'Starlight Only','SONGNAME':'Starlight Only','ARTIST':'Other Act','ALBUM':'Other','DURATION':'200','FORMATS':'ALFLAC','MINFO':'format:flac,size:22.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("星光テーマ")) {
          if (wave2Attempt === 1) return new Response(null, { status: 503 });
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 940402, name: "星光テーマ", ar: [{ name: "Demo Solo" }], al: { name: "星光テーマ" }, dt: 215000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 940498, name: "Starlight Only", ar: [{ name: "Other Act" }], al: { name: "Other" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    wave2Attempt = 1;
    const w2First = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("starlight echo demo solo")}`),
    );
    const w2FirstBody = await w2First.json();
    // Wave 1 hit preserved (not wiped to []!) and not cached.
    assert.equal(w2FirstBody.tracks.length > 0, true);
    assert.equal(w2FirstBody.tracks[0].artist, "Other Act");
    wave2Attempt = 2;
    const w2Second = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("starlight echo demo solo")}`),
    );
    const w2SecondBody = await w2Second.json();
    assert.equal(w2SecondBody.tracks[0].title, "星光テーマ - Starlight Echo");
    assert.equal(w2SecondBody.tracks[0].artist, "Demo Solo");

    // 8. Western rel=70 track with subtitle is NOT overridden by katakana iTunes JP; pure-CJK "(オフボーカル)" rejected!
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 666001, trackName: "エコーリッジ (オフボーカル)", artistName: "The Westerners" },
              { trackId: 666002, trackName: "エコーリッジ", artistName: "Westerners" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/lookup?id=666002")) {
        return new Response(
          JSON.stringify({ results: [{ trackId: 666002, trackName: "Echo Ridge", artistName: "The Westerners" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [
                { id: 950501, name: "Echo Ridge (2011 Remaster)", ar: [{ name: "The Westerners" }], al: { name: "Greatest Hits" }, dt: 240000 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const westernRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("echo ridge westerners")}`),
    );
    const westernBody = await westernRes.json();
    assert.equal(westernBody.tracks[0].title, "Echo Ridge (2011 Remaster)");
    assert.equal(westernBody.tracks[0].artist, "The Westerners");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("katakana safe words, Kuwo promo boundaries, bridge artist guards, and Deezer 200 quota", async () => {
  resetSourceMetrics();

  // Legitimate katakana song titles containing ショート / インスト substrings must NOT trigger penalty tags.
  assert.deepEqual(extractBilingualTitle("ショートケーキ - Shortcake", "Demo Artist"), {
    cjk: "ショートケーキ",
    latin: "Shortcake",
    cjkCore: "ショトケキ",
  });
  assert.deepEqual(extractBilingualTitle("アンインストール - Uninstall", "Demo Artist"), {
    cjk: "アンインストール",
    latin: "Uninstall",
    cjkCore: "アンインストル",
  });
  assert.equal(extractBilingualTitle("ノクターン (ショートver.) - Nocturne", "Demo Artist"), null);
  assert.equal(extractBilingualTitle("ノクターン - Short Version", "Demo Artist"), null);
  assert.equal(
    relevanceScore({ title: "アンインストール", artist: "Demo Artist" }, "アンインストール", "Demo Artist", "uninstall"),
    100,
  );
  assert.equal(cleanKuwoTitle("Song-《ショートケーキ》TV动画片尾曲"), "Song");
  assert.equal(cleanKuwoTitle("Song-《アンインストール》TV动画片尾曲"), "Song");

  // Kuwo word-boundary preservation and deduplication (ignore show titles inside 《...》, keep real take tags).
  assert.equal(cleanKuwoTitle("Instinct-《Demo》TV动画片尾曲 (Inst)"), "Instinct (Inst)");
  assert.equal(cleanKuwoTitle("Nocturne-《Fearless Vocalist》TV动画片尾曲"), "Nocturne");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo Live!》TV动画片尾曲"), "エコーテーマ");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Movie Minus One》电影主题曲"), "エコーテーマ");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》TV动画片尾曲 (Live)"), "エコーテーマ (Live)");
  assert.equal(cleanKuwoTitle("エコーテーマ-《Demo》主题曲 (翻自)"), "エコーテーマ (翻自)");
  assert.equal(cleanKuwoTitle("エコーテーマ (tv版)-《Demo》TV动画片尾曲 (TV版)"), "エコーテーマ (tv版)");

  const origFetch = globalThis.fetch;
  try {
    // Deezer rejects wrong-title same-artist matches, artist-word leakage, 2-char substring collisions, and bilingual Off Vocal.
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const q = new URL(u).searchParams.get("q") || "";
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        if (q.includes("blue sky")) {
          return new Response(
            JSON.stringify({
              data: [{ id: 101, isrc: "JPDM02600101", title: isJa ? "ブルームーン" : "Blue Moon", artist: { name: "Demo Band" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (q.includes("dawn demo")) {
          return new Response(
            JSON.stringify({
              data: [{ id: 102, isrc: "JPDM02600102", title: isJa ? "デモソング" : "Demo Song", artist: { name: "Demo Synth Trio" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (q.includes("in the dark")) {
          return new Response(
            JSON.stringify({
              data: [{ id: 103, isrc: "JPDM02600103", title: isJa ? "ザレイン" : "The Rain", artist: { name: "Demo Band" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (q.includes("bilingual off")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 104,
                  isrc: "JPDM02600104",
                  title: isJa ? "ノクターンエコー" : "ノクターンエコー (Off Vocal)",
                  artist: { name: "Demo Synth" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    for (const badQ of [
      "blue sky demo band",
      "dawn demo synth trio",
      "in the dark demo band",
      "bilingual off demo synth",
    ]) {
      const res = await worker.fetch(
        new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent(badQ)}`),
      );
      assert.deepEqual((await res.json()).tracks, []);
    }

    // iTunes JP artist-strip fallback must NOT hijack a real Latin track already returned by the same artist.
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 201, trackName: "Silver Sky", artistName: "Demo Band" },
              { trackId: 202, trackName: "別の曲", artistName: "Demo Band" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'kw-201','SONGNAME':'Silver Sky','ARTIST':'Demo Band','ALBUM':'Silver','DURATION':'210','FORMATS':'ALFLAC','MINFO':'format:flac,size:24.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("別の曲")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 960001, name: "別の曲", ar: [{ name: "Demo Band" }], al: { name: "別の曲" }, dt: 220000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const noHijackRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("silver sky demo band")}`),
    );
    const noHijackBody = await noHijackRes.json();
    assert.equal(noHijackBody.tracks[0].title, "Silver Sky");
    assert.equal(decodeId(noHijackBody.tracks[0].id).s, "kw");

    // Deezer HTTP 200 quota error + iTunes 403 must NOT cache degraded Wave 1 result; immediate retry bridges cleanly.
    let quotaTry = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        if (quotaTry === 1) {
          return new Response(
            JSON.stringify({ error: { type: "Exception", message: "Quota limit exceeded", code: 4 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [{ id: 301, isrc: "JPDM02600301", title: isJa ? "クオータテーマ" : "Quota Retry", artist: { name: "Demo Band" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com")) {
        return new Response(null, { status: 403 });
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("クオータテーマ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 970101, name: "クオータテーマ", ar: [{ name: "Demo Band" }], al: { name: "クオータテーマ" }, dt: 222000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 970199, name: "Quota Retry", ar: [{ name: "Demo Band" }], al: { name: "TV" }, dt: 91000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    quotaTry = 1;
    const quotaFirst = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("quota retry demo band")}`),
    );
    assert.equal((await quotaFirst.json()).tracks[0].duration, 91);
    quotaTry = 2;
    const quotaSecond = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("quota retry demo band")}`),
    );
    const quotaSecondBody = await quotaSecond.json();
    assert.equal(quotaSecondBody.tracks[0].title, "クオータテーマ - Quota Retry");
    assert.equal(quotaSecondBody.tracks[0].duration, 222);

    // Pre-rank bridging unifies mixed-script gd/kw artist credits into fb chains AND lets full bKw beat a Wave 1 91s gd cut!
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 401,
                isrc: "JPDM02600401",
                title: isJa ? "ユニファイテーマ" : "Unify Theme",
                artist: { name: isJa ? "ユニファイバンド" : "UnifyBand" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("ユニファイテーマ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 980101, name: "ユニファイテーマ", ar: [{ name: "UnifyBand" }], al: { name: "ユニファイテーマ" }, dt: 218000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 980199, name: "Unify Theme", ar: [{ name: "Unify Band" }], al: { name: "Short" }, dt: 91000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("ユニファイテーマ")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'980201','NAME':'ユニファイテーマ','SONGNAME':'ユニファイテーマ','ARTIST':'ユニファイバンド','ALBUM':'ユニファイテーマ','DURATION':'218','FORMATS':'ALFLAC','MINFO':'format:flac,size:26.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const unifiedRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("unify theme unifyband")}`),
    );
    const unifiedBody = await unifiedRes.json();
    assert.equal(unifiedBody.tracks[0].title, "ユニファイテーマ - Unify Theme");
    assert.equal(unifiedBody.tracks[0].artist, "UnifyBand");
    assert.equal(unifiedBody.tracks[0].duration, 218);
    assert.deepEqual(
      decodeId(unifiedBody.tracks[0].id).fb.map((f) => `${f.s}:${f.i}`),
      ["kw:980201"],
    );

    // When Wave 2 bGd misses and only bKw returns full-length 218s, bKw beats a Wave 1 91s gd short cut!
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [{ id: 402, isrc: "JPDM02600402", title: isJa ? "フルレングス" : "Full Length", artist: { name: "Demo Band" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("フルレングス")) {
          return new Response(JSON.stringify({ code: 200, result: { songCount: 0, songs: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 981199, name: "Full Length", ar: [{ name: "Demo Band" }], al: { name: "Short" }, dt: 91000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("フルレングス")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'981201','NAME':'フルレングス','SONGNAME':'フルレングス','ARTIST':'Demo&nbsp;Band','ALBUM':'フルレングス','DURATION':'218','FORMATS':'ALFLAC','MINFO':'format:flac,size:26.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const kwBeatsShortGdRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("full length demo band")}`),
    );
    const kwBeatsShortGdBody = await kwBeatsShortGdRes.json();
    assert.equal(decodeId(kwBeatsShortGdBody.tracks[0].id).s, "kw");
    assert.equal(kwBeatsShortGdBody.tracks[0].title, "フルレングス - Full Length");
    assert.equal(kwBeatsShortGdBody.tracks[0].duration, 218);

    // Wave 2 returning ONLY Off Vocal must NOT satisfy hasValidBridgedHit (preserves Wave 1, skips cache).
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [{ id: 501, isrc: "JPDM02600501", title: isJa ? "オフオンリー" : "Off Only", artist: { name: "Demo Solo" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("オフオンリー")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 990101, name: "オフオンリー (Off Vocal)", ar: [{ name: "Demo Solo" }], al: { name: "Single" }, dt: 220000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 990199, name: "Off Only (Cover)", ar: [{ name: "Cover Band" }], al: { name: "Covers" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const offOnlyRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("off only demo solo")}`),
    );
    const offOnlyBody = await offOnlyRes.json();
    assert.equal(offOnlyBody.tracks[0].title, "Off Only (Cover)");

    // "The ..." bands (omitted "The") and multi-artist credits ("Artist, Guest") still pass Deezer title matching!
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const q = new URL(u).searchParams.get("q") || "";
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        if (q.includes("harbor light")) {
          return new Response(
            JSON.stringify({
              data: [{ id: 601, isrc: "JPDM02600601", title: isJa ? "ハーバーライト" : "Harbor Light", artist: { name: "The Demo Band" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (q.includes("velvet sky")) {
          return new Response(
            JSON.stringify({
              data: [{ id: 602, isrc: "JPDM02600602", title: isJa ? "ベルベットスカイ" : "Velvet Sky", artist: { name: "Demo Band, Guest" } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("ハーバーライト")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 991001, name: "ハーバーライト", ar: [{ name: "The Demo Band" }], al: { name: "Single" }, dt: 215000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (s.includes("ベルベットスカイ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 991002, name: "ベルベットスカイ", ar: [{ name: "Demo Band, Guest" }], al: { name: "Single" }, dt: 215000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const theBandRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("harbor light demo band")}`),
    );
    assert.equal((await theBandRes.json()).tracks[0].title, "ハーバーライト - Harbor Light");
    const guestBandRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("velvet sky demo band")}`),
    );
    assert.equal((await guestBandRes.json()).tracks[0].title, "ベルベットスカイ - Velvet Sky");

    // Wave 2 returning ONLY an Instrumental-album track must NOT satisfy hasValidBridgedHit!
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [{ id: 603, isrc: "JPDM02600603", title: isJa ? "アルバム伴奏" : "Album Inst", artist: { name: "Demo Solo" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("アルバム伴奏")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 992001, name: "アルバム伴奏", ar: [{ name: "Demo Solo" }], al: { name: "Instrumental Collection" }, dt: 220000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 992099, name: "Album Inst (Cover)", ar: [{ name: "Cover Band" }], al: { name: "Covers" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const albumInstOnlyRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("album inst demo solo")}`),
    );
    assert.equal((await albumInstOnlyRes.json()).tracks[0].title, "Album Inst (Cover)");

    // Fast gd noise row (rel=0) must NOT cut off valid slower kg hits or poison L1 emptyCacheKey
    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 993001, name: "Completely Unrelated", ar: [{ name: "Noise" }], al: { name: "Noise" }, dt: 180000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "aa99330011223344556677889900aabb",
                  sqhash: "bb99330011223344556677889900aabb",
                  sqfilesize: 25_000_000,
                  duration: 212,
                  songname: "星光ノクターン",
                  singername: "Demo Solo",
                  album_name: "星光",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const noiseGdRes = await worker.fetch(
      new Request(`https://example.workers.dev/search?quality=lossless&q=${encodeURIComponent("星光ノクターン")}`),
    );
    const noiseGdBody = await noiseGdRes.json();
    assert.equal(noiseGdBody.tracks[0].title, "星光ノクターン");
    assert.equal(decodeId(noiseGdBody.tracks[0].id).s, "kg");

    // 1s duration rounding diff preserves speed-first source order in fb chains (gd ahead of kg in kw's fb)
    resetSourceMetrics();
    const speedOrderRanked = rankAndFilterTracks(
      [
        { id: encodeId({ s: "gd", i: "gd-225", d: 225 }), title: "Nocturne Echo", artist: "Demo Synth", duration: 225, format: "flac", audioQuality: "LOSSLESS", _source: "gd", _tier: 2, _kbps: 1700 },
        { id: encodeId({ s: "kw", i: "kw-226", d: 226 }), title: "Nocturne Echo", artist: "Demo Synth", duration: 226, format: "flac", audioQuality: "LOSSLESS", _source: "kw", _tier: 2, _kbps: 1000 },
        { id: encodeId({ s: "kg", i: "kg-226", d: 226 }), title: "Nocturne Echo", artist: "Demo Synth", duration: 226, format: "flac", audioQuality: "HI_RES_LOSSLESS", _source: "kg", _tier: 2, _kbps: 2400 },
      ],
      { q: "nocturne echo demo synth", title: "Nocturne Echo", artist: "Demo Synth" },
    );
    const gdRow = speedOrderRanked.find((t) => decodeId(t.id).i === "gd-225");
    const kwRow = speedOrderRanked.find((t) => decodeId(t.id).i === "kw-226");
    assert.deepEqual(decodeId(gdRow.id).fb.map((f) => `${f.s}:${f.i}`), ["kw:kw-226", "kg:kg-226"]);
    assert.deepEqual(decodeId(kwRow.id).fb.map((f) => `${f.s}:${f.i}`), ["gd:gd-225", "kg:kg-226"]);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("per-mirror health cooldown, hedged racing loser-abort, broken-404 circuit trip, and /benchmark mirrors", async () => {
  resetSourceMetrics();
  resetMirrorMetrics();

  // 1. Per-mirror cooldown & half-open decay
  const tNow = Date.now();
  recordMirrorResult("gd", "kxwa", 4000, false, 502, { now: tNow });
  assert.equal(isMirrorCoolingDown("gd", "kxwa", tNow), false);
  recordMirrorResult("gd", "kxwa", 4000, false, 502, { now: tNow });
  assert.equal(isMirrorCoolingDown("gd", "kxwa", tNow), true);
  assert.equal(isMirrorCoolingDown("gd", "kxwa", tNow + 95_000), false);
  // Broken endpoint cools down immediately on the first hit
  recordMirrorResult("kw", "nxinxz", 120, false, 404, { endpointBroken: true, now: tNow });
  assert.equal(isMirrorCoolingDown("kw", "nxinxz", tNow), true);
  const snap = getMirrorSnapshot(tNow);
  assert.equal(snap.kw.find((m) => m.mirror === "nxinxz")?.endpointBroken, true);
  assert.equal(snap.kw[snap.kw.length - 1].mirror, "nxinxz");

  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 210 });

    // 2. Hedged race: slow primary kxwa (>1500ms) triggers hedge on bileizhen at 450ms ->
    //    bileizhen wins immediately, aborts kxwa, and does NOT falsely penalize kxwa!
    resetSourceMetrics();
    let kxwaAborted = false;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener("abort", () => {
            kxwaAborted = true;
            rej(new Error("aborted"));
          });
        });
      }
      if (u.includes("api.bileizhen.top")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://m801.music.126.net/hedged/win.flac" },
        });
      }
      if (u === "https://m801.music.126.net/hedged/win.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/25000000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const tStart = Date.now();
    const hedgeId = encodeId({ s: "gd", i: "hedge-1", d: 210 });
    const hedgeRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${hedgeId}`));
    const elapsed = Date.now() - tStart;
    assert.equal(hedgeRes.status, 200);
    assert.equal((await hedgeRes.json()).url, "https://m801.music.126.net/hedged/win.flac");
    assert.equal(kxwaAborted, true);
    assert.ok(elapsed < 1500, `Hedged race took too long: ${elapsed}ms`);
    assert.equal(getMirrorSnapshot().gd.find((m) => m.mirror === "kxwa")?.failures, 0);

    // 3. Endpoint-broken 404 ("接口不存在") across all Kuwo mirrors immediately cools down every mirror
    //    AND trips kw's source circuit breaker (instead of masking as a healthy catalog miss)!
    resetSourceMetrics();
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 404, message: "接口不存在" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    for (let i = 0; i < 2; i += 1) {
      const deadKwId = encodeId({ s: "kw", i: `dead-kw-${i}`, d: 210 });
      assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${deadKwId}`))).status, 404);
    }
    assert.equal(isCircuitOpen("kw"), true);
    const kwMirrors = getMirrorSnapshot().kw;
    assert.ok(kwMirrors.every((m) => m.coolingDown && m.endpointBroken));

    // 4. Subsequent request skips a cooled-down primary mirror completely (0 calls to dead kxwa)
    resetSourceMetrics();
    recordMirrorResult("kw", "kxwa", 150, false, 404, { endpointBroken: true });
    let kxwaCalledAfterCooldown = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        kxwaCalledAfterCooldown = true;
        return new Response(null, { status: 500 });
      }
      if (u.includes("musicapi.haitangw.net")) {
        return new Response(
          JSON.stringify({ code: 200, data: { url: "https://car-lv.kuwo.cn/fast/skip-dead.flac" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://car-lv.kuwo.cn/fast/skip-dead.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/25000000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const skipDeadId = encodeId({ s: "kw", i: "skip-dead-1", d: 210 });
    const skipDeadRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${skipDeadId}`));
    assert.equal(skipDeadRes.status, 200);
    assert.equal((await skipDeadRes.json()).url, "https://car-lv.kuwo.cn/fast/skip-dead.flac");
    assert.equal(kxwaCalledAfterCooldown, false);

    // 5. Audit regressions: HTTP 200 {"code":429} fails mirror & trips circuit; "Song not found" is NOT endpointBroken;
    //    highest-bitrate bestLossy (320k) beats earlier 128k; expired broken cooldown decays effectiveScoreMs.
    resetSourceMetrics();
    const tDecay = Date.now();
    recordMirrorResult("kw", "nxinxz", 120, false, 404, { endpointBroken: true, now: tDecay });
    const scoreDuring = getMirrorSnapshot(tDecay).kw.find((m) => m.mirror === "nxinxz").effectiveScoreMs;
    const snapAfter = getMirrorSnapshot(tDecay + 200_000).kw.find((m) => m.mirror === "nxinxz");
    assert.equal(snapAfter.coolingDown, false);
    assert.equal(snapAfter.endpointBroken, false);
    assert.ok(snapAfter.effectiveScoreMs < scoreDuring - 5000);

    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Response(JSON.stringify({ code: 429, msg: "rate limited" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("musicapi.haitangw.net")) {
        return new Response(JSON.stringify({ code: 404, msg: "Song not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("music.nxinxz.com")) {
        return new Response(JSON.stringify({ code: 500, msg: "upstream error" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const mixId = encodeId({ s: "kw", i: "audit-mix-1", d: 200 });
    assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${mixId}`))).status, 404);
    const mixSnap = getMirrorSnapshot().kw;
    assert.equal(mixSnap.find((m) => m.mirror === "kxwa")?.failures, 1);
    assert.equal(mixSnap.find((m) => m.mirror === "nxinxz")?.failures, 1);
    assert.equal(mixSnap.find((m) => m.mirror === "haitangw")?.endpointBroken, false);
    assert.equal(mixSnap.find((m) => m.mirror === "haitangw")?.coolingDown, false);

    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Response(
          JSON.stringify({ code: 200, br: 128000, url: "https://m701.music.126.net/lossy/128.mp3" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.bileizhen.top")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://m701.music.126.net/lossy/320.mp3" },
        });
      }
      return new Response(JSON.stringify({ code: 200, url: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const bestLossyId = encodeId({ s: "gd", i: "best-lossy-1", d: 200 });
    const bestLossyRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${bestLossyId}`));
    assert.equal(bestLossyRes.status, 200);
    const bestLossyJson = await bestLossyRes.json();
    assert.equal(bestLossyJson.url, "https://m701.music.126.net/lossy/320.mp3");
    assert.equal(bestLossyJson.bitrate, 320);

    // 6. Auto quality tier mapping, Kuwo album artwork, and top-2 distinct fast-source prewarming
    assert.deepEqual(parseQualityMode("auto", "HI_RES_LOSSLESS"), { preferFastCd: false, strictOnly: false });
    assert.deepEqual(parseQualityMode("auto", "LOSSLESS"), { preferFastCd: true, strictOnly: false });
    assert.deepEqual(parseQualityMode("", "HI_RES_LOSSLESS"), { preferFastCd: false, strictOnly: false });
    assert.deepEqual(parseQualityMode("lossless", "HI_RES_LOSSLESS"), { preferFastCd: true, strictOnly: false });
    const manifestJson = await (await worker.fetch(new Request("https://example.workers.dev/manifest.json"))).json();
    assert.equal(manifestJson.settings[0].default, "auto");
    assert.equal(manifestJson.settings[0].options[0].value, "auto");

    resetSourceMetrics();
    const seenTierQualities = [];
    const prewarmedHosts = new Set();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 980101, name: "Aurora Prelude", ar: [{ name: "Demo Ensemble" }], al: { name: "Aurora" }, dt: 210000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'980201','SONGNAME':'Aurora Prelude','ARTIST':'Demo Ensemble','ALBUM':'Aurora','DURATION':'210','FORMATS':'ALFLAC','MINFO':'format:flac,size:24.0Mb','web_albumpic_short':'120/s4s12/34/980201.jpg'},{'DC_TARGETID':'980202','SONGNAME':'Aurora Prelude (Acoustic)','ARTIST':'Demo Ensemble','ALBUM':'Aurora','DURATION':'215','FORMATS':'ALFLAC','MINFO':'format:flac,size:24.0Mb','web_albumpic_short':'../evil.jpg'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=wy")) {
        const qParam = new URL(u).searchParams.get("quality");
        seenTierQualities.push(qParam);
        prewarmedHosts.add("gd");
        return new Response(
          JSON.stringify({ code: 200, url: `https://m801.music.126.net/prewarm/${qParam}.flac` }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw")) {
        prewarmedHosts.add("kw");
        return new Response(
          JSON.stringify({ code: 200, url: "https://bd-lv.kuwo.cn/prewarm/980201.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.126.net/prewarm/") || u.includes("bd-lv.kuwo.cn/prewarm/")) {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const pendingBg = [];
    const bgCtx = { waitUntil: (p) => pendingBg.push(p) };
    const autoSearchRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=aurora+prelude+demo+ensemble&quality=auto&tier=HI_RES_LOSSLESS"),
      {},
      bgCtx,
    );
    await Promise.allSettled(pendingBg);
    const autoSearchJson = await autoSearchRes.json();
    const kwHit = autoSearchJson.tracks.find((t) => decodeId(t.id).i === "980201");
    const kwBadPic = autoSearchJson.tracks.find((t) => decodeId(t.id).i === "980202");
    assert.equal(kwHit?.artworkURL, "https://img4.kuwo.cn/star/albumcover/300/s4s12/34/980201.jpg");
    assert.equal(kwBadPic?.artworkURL, undefined);
    assert.equal(prewarmedHosts.has("gd"), true);
    assert.equal(prewarmedHosts.has("kw"), true);
    assert.ok(seenTierQualities.includes("hires"));

    // 7. Second-pass audit regressions: redirect mirror HTTP 200 {"status":"error","code":429} fails mirror;
    //    degenerate Kuwo pic "/" rejected with fallback to hts_MVPIC; prewarm caps mirrors to top 2.
    resetSourceMetrics();
    let jfjtHitDuringPrewarm = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("api.bileizhen.top")) {
        return new Response(JSON.stringify({ status: "error", code: 429 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("dm.jfjt.cc")) {
        jfjtHitDuringPrewarm = true;
        return new Response(null, { status: 500 });
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'980301','SONGNAME':'Solstice Waltz','ARTIST':'Demo Trio','ALBUM':'Solstice','DURATION':'200','FORMATS':'ALFLAC','MINFO':'format:flac,size:22.0Mb','web_albumpic_short':'///','hts_MVPIC':'https://img4.kuwo.cn/star/albumcover/300/s1/2/980301.jpg'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 980302, name: "Solstice Waltz", ar: [{ name: "Demo Trio" }], al: { name: "Solstice" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 500 });
    };
    const bg2 = [];
    const audit2Search = await worker.fetch(
      new Request("https://example.workers.dev/search?q=solstice+waltz+demo+trio"),
      {},
      { waitUntil: (p) => bg2.push(p) },
    );
    await Promise.allSettled(bg2);
    const audit2Json = await audit2Search.json();
    const kwFallbackArt = audit2Json.tracks.find((t) => decodeId(t.id).i === "980301");
    assert.equal(kwFallbackArt?.artworkURL, "https://img4.kuwo.cn/star/albumcover/300/s1/2/980301.jpg");
    assert.equal(jfjtHitDuringPrewarm, false);
    assert.equal(getMirrorSnapshot().gd.find((m) => m.mirror === "bileizhen")?.failures, 1);

    // 8. Late-settled Kuwo Latin track (past kwGraceMs) retained when gd has wrong-artist match;
    //    Kugou CJK bridge rescues short-cut JP queries when Kuwo/Deezer/iTunes miss and unifies kg into fb.
    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("スカイウィング")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 2,
                songs: [
                  { id: 981101, name: "スカイウィング", ar: [{ name: "デモトリオ" }], al: { name: "スカイウィング" }, dt: 218000 },
                  { id: 981102, name: "スカイウィング", ar: [{ name: "別の歌手" }], al: { name: "Other" }, dt: 140000 },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (s.includes("sky wing")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 981199, name: "Sky Wing", ar: [{ name: "Demo Trio" }], al: { name: "Short" }, dt: 91000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 981299, name: "Bright Day", ar: [{ name: "Wrong Artist" }], al: { name: "Other" }, dt: 207000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song") && u.includes("sky")) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "kg981000000000000000000000000001",
                  sqhash: "sq981000000000000000000000000001",
                  sqfilesize: 26_000_000,
                  duration: 218,
                  songname: "スカイウィング",
                  singername: "Demo Trio",
                  album_name: "スカイウィング",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s") && u.includes("bright")) {
        await new Promise((r) => setTimeout(r, 1700));
        return new Response(
          "{'abslist':[{'DC_TARGETID':'981201','SONGNAME':'Bright Day (Explicit)','ARTIST':'D.E.M.','ALBUM':'Demo EP','DURATION':'176','FORMATS':'ALFLAC','MINFO':'format:flac,size:19.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      return new Response(null, { status: 403 });
    };
    const kgBridgeRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=sky+wing+demo+trio&quality=auto&tier=LOSSLESS"),
    );
    const kgBridgeJson = await kgBridgeRes.json();
    assert.equal(decodeId(kgBridgeJson.tracks[0].id).s, "gd");
    assert.equal(decodeId(kgBridgeJson.tracks[0].id).i, "981101");
    assert.equal(kgBridgeJson.tracks[0].title, "スカイウィング - sky wing");
    assert.equal(kgBridgeJson.tracks[0].artist, "Demo Trio");
    assert.equal(kgBridgeJson.tracks[0].duration, 218);
    assert.deepEqual(decodeId(kgBridgeJson.tracks[0].id).fb.map((f) => f.s), ["kg"]);
    const unrelatedCjk = kgBridgeJson.tracks.find((t) => decodeId(t.id).i === "981102");
    if (unrelatedCjk) {
      assert.equal(unrelatedCjk.title, "スカイウィング");
    }

    const lateKwRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=bright+day+d.e.m.&quality=auto&tier=LOSSLESS"),
    );
    const lateKwJson = await lateKwRes.json();
    assert.equal(decodeId(lateKwJson.tracks[0].id).s, "kw");
    assert.equal(lateKwJson.tracks[0].title, "Bright Day (Explicit)");
    assert.equal(lateKwJson.tracks[0].artist, "D.E.M.");

    // 9. Bilingual title+artist params: native-kana gd/kw rows unify with
    //    romaji-artist kg rows BEFORE ranking so fast gd wins slot #0 with fb=[kw, kg].
    resetSourceMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 2,
              songs: [
                { id: 982101, name: "スターウェイブ", ar: [{ name: "デモトリオ" }], al: { name: "スターウェイブ" }, dt: 218000 },
                { id: 982102, name: "スターウェイブ", ar: [{ name: "デモトリオ" }], al: { name: "Live Tour" }, dt: 229000 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'982201','SONGNAME':'スターウェイブ','ARTIST':'デモトリオ','ALBUM':'スターウェイブ','DURATION':'218','FORMATS':'ALFLAC','MINFO':'format:flac,size:26.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "kg982000000000000000000000000001",
                  sqhash: "sq982000000000000000000000000001",
                  sqfilesize: 26_000_000,
                  duration: 216,
                  songname: "スターウェイブ",
                  singername: "Demo Trio",
                  album_name: "スターウェイブ",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const biExactRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?q=${encodeURIComponent("star wave demo trio")}&title=${encodeURIComponent("スターウェイブ - Star Wave")}&artist=${encodeURIComponent("Demo Trio")}&quality=auto&tier=LOSSLESS`,
      ),
    );
    const biExactJson = await biExactRes.json();
    assert.equal(decodeId(biExactJson.tracks[0].id).s, "gd");
    assert.equal(decodeId(biExactJson.tracks[0].id).i, "982101");
    assert.equal(biExactJson.tracks[0].title, "スターウェイブ - Star Wave");
    assert.equal(biExactJson.tracks[0].artist, "Demo Trio");
    assert.deepEqual(decodeId(biExactJson.tracks[0].id).fb.map((f) => f.s), ["kw", "kg"]);

    const biRevRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?q=${encodeURIComponent("star wave demo trio")}&title=${encodeURIComponent("Star Wave (スターウェイブ)")}&artist=${encodeURIComponent("Demo Trio")}&quality=auto&tier=LOSSLESS`,
      ),
    );
    const biRevJson = await biRevRes.json();
    assert.equal(decodeId(biRevJson.tracks[0].id).i, "982101");
    assert.equal(biRevJson.tracks[0].title, "スターウェイブ - Star Wave");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("Kugou search, hires->flac retry, .kgm rejection, 403 cooldown, selective prewarm, and removed-source rejection", async () => {
  resetSourceMetrics();
  assert.equal(cleanKugouArtist("Soloist A、Ensemble B &amp; Friends"), "Soloist A, Ensemble B & Friends");
  assert.equal(isValidSourceRef({ s: "kg", i: "abcdef0123456789abcdef0123456789", d: 210 }), true);
  assert.equal(isValidSourceRef({ s: "kg", i: "../bad" }), false);

  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 210 });
    const flac24 = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 210 });
    const seenUrls = [];

    globalThis.fetch = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        // Must use %20 encoding, never '+' for spaces!
        assert.equal(u.includes("keyword=amber%20horizon%20demo%20duo"), true);
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "aa11bb22cc33dd44ee55ff6677889900",
                  sqhash: "11223344556677889900aabbccddeeff",
                  sqfilesize: 26_250_000,
                  duration: 210,
                  songname: "Amber Horizon - 《Demo Drama》主题曲",
                  singername: "Demo Duo、Guest Violin",
                  album_name: "Amber Suite",
                  trans_param: {
                    union_cover: "http://imge.kugou.com/stdmusic/{size}/20260101/cover.jpg",
                  },
                },
                {
                  // MP3-only row (empty sqhash) must be filtered out!
                  hash: "00001111222233334444555566667777",
                  sqhash: "",
                  sqfilesize: 0,
                  duration: 210,
                  songname: "Amber Horizon",
                  singername: "Demo Duo",
                  album_name: "Lossy Single",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=aa11bb22cc33dd44ee55ff6677889900&quality=hires")) {
        // Simulate kxwa silent downgrade to 128k MP3 when track only has 16-bit FLAC.
        return new Response(
          JSON.stringify({
            code: 200,
            format: "mp3",
            quality: "hires",
            br: 128,
            url: "https://fsandroid.tx.kugou.com/down/fallback128.mp3",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=aa11bb22cc33dd44ee55ff6677889900&quality=flac")) {
        return new Response(
          JSON.stringify({
            code: 200,
            format: "flac",
            quality: "flac",
            br: 980,
            url: "https://fsandroid.tx.kugou.com/down/amber_16.flac",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://fsandroid.tx.kugou.com/down/amber_16.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/26250000" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=hr99887766554433221100ffeeddccbb&quality=hires")) {
        return new Response(
          JSON.stringify({
            code: 200,
            format: "flac",
            quality: "hires",
            br: 2800,
            url: "https://fsandroid.tx.kugou.com/down/amber_24.flac",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://fsandroid.tx.kugou.com/down/amber_24.flac") {
        return new Response(flac24, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/73500000" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=authgated403hash0000000000000000")) {
        return new Response(JSON.stringify({ code: 403, message: "该音源仅对认证用户开放" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };

    // 1. Removed source IDs return 404 on /stream and make zero upstream requests.
    const monoDisabledStream = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "mono", i: "m-disabled", d: 200 })}`),
    );
    assert.equal(monoDisabledStream.status, 404);
    assert.equal(seenUrls.some((u) => u.includes("monochrome")), false);

    // 2. Kugou search returns sqhash-gated track with 400px HTTPS artwork and prewarms when rank #0.
    const waitTasks = [];
    const ctx = { waitUntil: (p) => waitTasks.push(p) };
    const kgSearchRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=amber+horizon+demo+duo&quality=auto&tier=LOSSLESS"),
      {},
      ctx,
    );
    assert.equal(kgSearchRes.status, 200);
    const kgSearchJson = await kgSearchRes.json();
    await Promise.allSettled(waitTasks);
    assert.equal(seenUrls.some((u) => u.includes("monochrome")), false);
    assert.equal(kgSearchJson.tracks.length, 1);
    assert.equal(decodeId(kgSearchJson.tracks[0].id).s, "kg");
    assert.equal(kgSearchJson.tracks[0].title, "Amber Horizon");
    assert.equal(kgSearchJson.tracks[0].artist, "Demo Duo, Guest Violin");
    assert.equal(kgSearchJson.tracks[0].artworkURL, "https://imge.kugou.com/stdmusic/400/20260101/cover.jpg");
    // Prewarmed rank #0 kg track in auto/LOSSLESS mode using quality=flac directly!
    assert.equal(
      seenUrls.some((u) => u.includes("source=kg&songmid=aa11bb22cc33dd44ee55ff6677889900&quality=flac")),
      true,
    );

    // 3. quality=hires retries quality=flac when kxwa silently downgrades to 128k MP3.
    const kgHiresFallbackId = encodeId({ s: "kg", i: "aa11bb22cc33dd44ee55ff6677889900", d: 210 });
    const kgFallbackRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kgHiresFallbackId}?quality=hires`),
    );
    assert.equal(kgFallbackRes.status, 200);
    const kgFallbackJson = await kgFallbackRes.json();
    assert.equal(kgFallbackJson.url, "https://fsandroid.tx.kugou.com/down/amber_16.flac");
    assert.equal(kgFallbackJson.codec, "flac");
    assert.equal(kgFallbackJson.bitDepth, 16);

    // 4. True 24-bit/96kHz Hi-Res stream resolves directly on quality=hires.
    const kgHiResId = encodeId({ s: "kg", i: "hr99887766554433221100ffeeddccbb", d: 210 });
    const kgHiResRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kgHiResId}?quality=hires`),
    );
    assert.equal(kgHiResRes.status, 200);
    const kgHiResJson = await kgHiResRes.json();
    assert.equal(kgHiResJson.url, "https://fsandroid.tx.kugou.com/down/amber_24.flac");
    assert.equal(kgHiResJson.bitDepth, 24);
    assert.equal(kgHiResJson.sampleRate, 96000);

    // 5. Selective prewarm: when gd wins rank #0 and kg is #2, kg MUST NOT be prewarmed (preserves kxwa QPS).
    resetSourceMetrics();
    const seenPrewarm = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      seenPrewarm.push(u);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 977001, name: "Velvet Echo", ar: [{ name: "Demo Quintet" }], al: { name: "Velvet" }, dt: 210000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "cc99887766554433221100aabbccddee",
                  sqhash: "dd00112233445566778899aabbccddee",
                  sqfilesize: 25_000_000,
                  duration: 210,
                  songname: "Velvet Echo",
                  singername: "Demo Quintet",
                  album_name: "Velvet",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const pwTasks = [];
    const pwRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=velvet+echo+demo+quintet&quality=lossless"),
      {},
      { waitUntil: (p) => pwTasks.push(p) },
    );
    const pwJson = await pwRes.json();
    await Promise.allSettled(pwTasks);
    assert.equal(decodeId(pwJson.tracks[0].id).s, "gd");
    assert.deepEqual(decodeId(pwJson.tracks[0].id).fb.map((f) => f.s), ["kg"]);
    assert.equal(seenPrewarm.some((u) => u.includes("source=kg")), false);

    // 6. Auth-gated 403 on kxwa marks kg:kxwa broken/coolingDown cleanly, and subsequent prewarm skips cooling mirror.
    resetSourceMetrics();
    let kxwaHits = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("source=kg")) {
        kxwaHits += 1;
        return new Response(JSON.stringify({ code: 403, message: "该音源仅对认证用户开放" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                {
                  hash: "cool11223344556677889900aabbccdd",
                  sqhash: "cool99887766554433221100ffeeddcc",
                  sqfilesize: 24_000_000,
                  duration: 210,
                  songname: "Cool Check",
                  singername: "Demo Trio",
                  album_name: "Cool Album",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const gatedId = encodeId({ s: "kg", i: "authgated403hash0000000000000000", d: 210 });
    const gatedRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${gatedId}?quality=lossless`));
    assert.equal(gatedRes.status, 404);
    assert.equal(isMirrorCoolingDown("kg", "kxwa"), true);
    const kgSnap = getMirrorSnapshot().kg[0];
    assert.equal(kgSnap.mirror, "kxwa");
    assert.equal(kgSnap.endpointBroken, true);
    const hitsAfterGate = kxwaHits;
    const coolTasks = [];
    await worker.fetch(
      new Request("https://example.workers.dev/search?q=cool+check+demo+trio&quality=lossless"),
      {},
      { waitUntil: (p) => coolTasks.push(p) },
    );
    await Promise.allSettled(coolTasks);
    assert.equal(kxwaHits, hitsAfterGate);

    // 7. Encrypted .kgm response triggers hires->flac retry (rejected as unplayable, never cached as FLAC),
    //    while 503 server errors in hires mode do NOT fire a redundant flac retry.
    resetSourceMetrics();
    const retryCalls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      retryCalls.push(u);
      if (u.includes("songmid=kgmtest1111111111111111111111111&quality=hires")) {
        return new Response(
          JSON.stringify({ code: 200, format: "kgm", url: "https://fsandroid.tx.kugou.com/down/drm.kgm" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("songmid=kgmtest1111111111111111111111111&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 960, url: "https://fsandroid.tx.kugou.com/down/clean.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://fsandroid.tx.kugou.com/down/clean.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/26250000" },
        });
      }
      if (u.includes("songmid=err503test2222222222222222222222")) {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    };
    const kgmRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/stream/${encodeId({ s: "kg", i: "kgmtest1111111111111111111111111", d: 210 })}?quality=hires`,
      ),
    );
    assert.equal(kgmRes.status, 200);
    assert.equal((await kgmRes.json()).url, "https://fsandroid.tx.kugou.com/down/clean.flac");
    assert.equal(retryCalls.some((u) => u.includes("drm.kgm")), false);

    const before503 = retryCalls.length;
    const err503Res = await worker.fetch(
      new Request(
        `https://example.workers.dev/stream/${encodeId({ s: "kg", i: "err503test2222222222222222222222", d: 210 })}?quality=hires`,
      ),
    );
    assert.equal(err503Res.status, 404);
    const err503Calls = retryCalls.slice(before503);
    assert.equal(err503Calls.length, 1);
    assert.equal(err503Calls[0].includes("quality=hires"), true);

    // 8. Circuit-open failover bypasses open circuits on gd -> kg cleanly.
    resetSourceMetrics();
    recordSourceLatency("gd", 500, false, 500, null, "stream");
    recordSourceLatency("gd", 500, false, 500, null, "stream");
    recordSourceLatency("kg", 500, false, 500, null, "stream");
    recordSourceLatency("kg", 500, false, 500, null, "stream");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("source=kg&songmid=bypasskg333333333333333333333333")) {
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 980, url: "https://fsandroid.tx.kugou.com/down/bypass.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://fsandroid.tx.kugou.com/down/bypass.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/26250000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const bypassChainId = encodeId({
      s: "gd",
      i: "999999",
      d: 210,
      fb: [{ s: "kg", i: "bypasskg333333333333333333333333", d: 210 }],
    });
    const bypassChainRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${bypassChainId}?quality=lossless`),
    );
    assert.equal(bypassChainRes.status, 200);
    assert.equal((await bypassChainRes.json()).url, "https://fsandroid.tx.kugou.com/down/bypass.flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("cross-script CJK artist bridge on Latin titles and acoustic/remix soft penalty", async () => {
  resetSourceMetrics();

  // 1. Acoustic and remix versions are soft-penalized unless explicitly requested.
  const studioScore = relevanceScore(
    { title: "Signal Pulse", artist: "Demo Solo", album: "Signal Pulse" },
    "Signal Pulse",
    "Demo Solo",
    "signal pulse demo solo",
  );
  const acousticScore = relevanceScore(
    { title: "Signal Pulse (Acoustic Version)", artist: "Demo Solo", album: "Signal Pulse (Acoustic)" },
    "Signal Pulse",
    "Demo Solo",
    "signal pulse demo solo",
  );
  const remixScore = relevanceScore(
    { title: "Signal Pulse (Club Remix)", artist: "Demo Solo", album: "Remixes" },
    "Signal Pulse",
    "Demo Solo",
    "signal pulse demo solo",
  );
  assert.ok(studioScore > acousticScore);
  assert.ok(studioScore > remixScore);
  const explicitAcousticScore = relevanceScore(
    { title: "Signal Pulse (Acoustic Version)", artist: "Demo Solo", album: "Signal Pulse (Acoustic)" },
    "",
    "",
    "signal pulse acoustic demo solo",
  );
  assert.ok(explicitAcousticScore > acousticScore);

  const origFetch = globalThis.fetch;
  try {
    // 2. Deezer JA+EN bridges Latin-title + CJK-artist (mixed Latin+CJK artist) on q-only and title+artist queries,
    // skipping Deezer Remix results and ranking the studio original #1 above Acoustic/Remix cuts.
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 501,
                isrc: "JPDM02600501",
                title: isJa ? "Glass Horizon (Test Remix)" : "Glass Horizon (Test Remix)",
                artist: { name: isJa ? "AB from 硝子楽団" : "AB from Garasu Gakudan" },
                duration: 230,
              },
              {
                id: 502,
                isrc: "JPDM02600502",
                title: isJa ? "glass horizon" : "Glass Horizon",
                artist: { name: isJa ? "AB from 硝子楽団" : "AB from Garasu Gakudan" },
                duration: 240,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 5,
              songs: [
                { id: 77101, name: "Glass Horizon (Acoustic Version)", ar: [{ name: "AB from 硝子楽団" }], al: { name: "Acoustic EP" }, dt: 228000 },
                { id: 77102, name: "Glass Horizon", ar: [{ name: "AB from 硝子楽団" }], al: { name: "Glass World" }, dt: 240000 },
                { id: 77103, name: "Glass Horizon (Club Remix)", ar: [{ name: "AB from 硝子楽団" }], al: { name: "Remix EP" }, dt: 232000 },
                { id: 77104, name: "Glass Horizon", ar: [{ name: "AI硝子楽団翻唱" }], al: { name: "Cover" }, dt: 240000 },
                { id: 77105, name: "Glass Horizon", ar: [{ name: "硝子楽団" }], al: { name: "Group Album" }, dt: 240000 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          JSON.stringify({
            abslist: [
              { MUSICRID: "MUSIC_88102", SONGNAME: "Glass Horizon", ARTIST: "AB from 硝子楽団", ALBUM: "Glass World", DURATION: "240" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const qOnlyRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&tier=LOSSLESS&q=${encodeURIComponent("glass horizon ab from garasu gakudan")}`,
      ),
    );
    assert.equal(qOnlyRes.status, 200);
    const qOnlyBody = await qOnlyRes.json();
    assert.equal(qOnlyBody.tracks[0].title, "Glass Horizon");
    assert.equal(qOnlyBody.tracks[0].artist, "AB from Garasu Gakudan");
    assert.equal(qOnlyBody.tracks[0].duration, 240);
    // Cover/AI uploader and parent group must NOT be rewritten to the solo Latin artist.
    assert.equal(
      qOnlyBody.tracks.some((t) => t.album === "Cover" && t.artist === "AB from Garasu Gakudan"),
      false,
    );
    assert.equal(
      qOnlyBody.tracks.some((t) => t.album === "Group Album" && t.artist === "AB from Garasu Gakudan"),
      false,
    );

    // Also works for title+artist clients even when partial Latin tokens ("AB") raise Wave 1 relevance.
    const taRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&tier=LOSSLESS&title=${encodeURIComponent("Glass Horizon")}&artist=${encodeURIComponent("AB from Garasu Gakudan")}`,
      ),
    );
    assert.equal(taRes.status, 200);
    const taBody = await taRes.json();
    assert.equal(taBody.tracks[0].title, "Glass Horizon");
    assert.equal(taBody.tracks[0].artist, "AB from Garasu Gakudan");

    // 3. iTunes JP+US fallback bridges pure-kanji artist when Deezer fails, even if a later row has a CJK title
    // and Wave 1 returns empty before Wave 2 hits with the bridged CJK artist query.
    let sawWave2CjkArtist = false;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 882000, trackName: "Unrelated Track", artistName: "架空歌手", trackTimeMillis: 200000 },
              { trackId: 882001, trackName: "NIGHT DRIVE", artistName: "架空歌手", trackTimeMillis: 194000 },
              { trackId: 882002, trackName: "別の曲", artistName: "架空歌手", trackTimeMillis: 210000 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/lookup?id=882002")) {
        return new Response(
          JSON.stringify({
            results: [{ trackId: 882002, trackName: "Other Song", artistName: "Kakuu Kashu" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/lookup?id=882001")) {
        return new Response(
          JSON.stringify({
            results: [{ trackId: 882001, trackName: "NIGHT DRIVE", artistName: "Kakuu Kashu" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const decoded = decodeURIComponent(`${u} ${String(opts?.body || "")}`);
        if (decoded.includes("架空歌手")) {
          sawWave2CjkArtist = true;
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 77201, name: "NIGHT DRIVE", ar: [{ name: "架空歌手" }], al: { name: "NIGHT DRIVE" }, dt: 194000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 200, result: { songCount: 0, songs: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const itRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&tier=LOSSLESS&q=${encodeURIComponent("night drive kakuu kashu")}`,
      ),
    );
    assert.equal(itRes.status, 200);
    const itBody = await itRes.json();
    assert.equal(sawWave2CjkArtist, true);
    assert.equal(itBody.tracks[0].title, "NIGHT DRIVE");
    assert.equal(itBody.tracks[0].artist, "Kakuu Kashu");
    assert.equal(itBody.tracks[0].duration, 194);

    // 4. Transient bridge failure on unmatched CJK artist (title+artist with partial Latin token) must NOT be cached.
    let bridgeAttempt = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        if (bridgeAttempt === 1) return new Response(null, { status: 503 });
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 509,
                isrc: "JPDM02600509",
                title: "Neon Pulse",
                artist: { name: isJa ? "XY from 仮想団" : "XY from Kasou Dan" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/search")) {
        return new Response(null, { status: 503 });
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 77301, name: "Neon Pulse", ar: [{ name: "XY from 仮想団" }], al: { name: "Neon" }, dt: 215000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    bridgeAttempt = 1;
    const retry1 = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&tier=LOSSLESS&title=${encodeURIComponent("Neon Pulse")}&artist=${encodeURIComponent("XY from Kasou Dan")}`,
      ),
    );
    const retry1Body = await retry1.json();
    assert.equal(retry1Body.tracks[0].artist, "XY from 仮想団");
    bridgeAttempt = 2;
    const retry2 = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&tier=LOSSLESS&title=${encodeURIComponent("Neon Pulse")}&artist=${encodeURIComponent("XY from Kasou Dan")}`,
      ),
    );
    const retry2Body = await retry2.json();
    assert.equal(retry2Body.tracks[0].artist, "XY from Kasou Dan");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("soundtrack packaging, multi-artist matching, scientific bitrates, 403 CDN eviction, hires->flac NetEase retry, and consensus drift", async () => {
  resetSourceMetrics();

  // 1. stripPackagingAsides & cleanSearchQuery strip soundtrack/from/packaging while preserving real takes & CJK.
  assert.equal(
    stripPackagingAsides("Good Life (Original Motion Picture Soundtrack)"),
    "Good Life",
  );
  assert.equal(
    stripPackagingAsides('Good Life (From "The Fate of the Furious: The Album")'),
    "Good Life",
  );
  assert.equal(
    cleanSearchQuery("Good Life (Original Motion Picture Soundtrack) G-Eazy & Kehlani"),
    "Good Life G-Eazy Kehlani",
  );
  assert.equal(
    stripPackagingAsides("Signal Pulse (Acoustic Version)"),
    "Signal Pulse (Acoustic Version)",
  );
  assert.equal(
    stripPackagingAsides("Signal Pulse (Club Remix)"),
    "Signal Pulse (Club Remix)",
  );
  assert.equal(
    stripPackagingAsides("Nocturne Echo (ノクターンエコー)"),
    "Nocturne Echo (ノクターンエコー)",
  );

  // 2. Scientific notation & numeric bitrate parsing.
  assert.equal(parseBitrateKbps("1.525274e+06"), 1525);
  assert.equal(parseBitrateKbps("3.197814e+06"), 3198);
  assert.equal(parseBitrateKbps(934470), 934);
  assert.equal(parseBitrateKbps("320kbps"), 320);

  // 3. Packaging-stripped targetTitle + order-independent/conjunction multi-artist scoring.
  assert.equal(
    relevanceScore(
      { title: "Good Life", artist: "G-Eazy, Kehlani" },
      "Good Life (Original Motion Picture Soundtrack)",
      "G-Eazy & Kehlani",
      "good life g-eazy",
    ),
    100,
  );
  assert.equal(
    relevanceScore(
      { title: "Good Life", artist: "Kehlani, G-Eazy" },
      "Good Life (Original Motion Picture Soundtrack)",
      "G-Eazy & Kehlani",
      "good life g-eazy",
    ),
    100,
  );
  assert.equal(
    relevanceScore(
      { title: "Good Life", artist: "G-Eazy, Kehlani" },
      "Good Life",
      "G-Eazy and Kehlani",
      "good life g-eazy",
    ),
    100,
  );

  // 4. Consensus duration drift tie-breaks same-source soundtrack compilation (216s) below studio album (214s),
  //    and non-dotted requested artist aligns dotted-initials catalog credit.
  const driftRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "gd-ost-216", d: 216 }), title: "All The Things She Said", artist: "t.A.T.u.", album: "Movie OST", duration: 216, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-alb-214", d: 214 }), title: "All The Things She Said", artist: "t.A.T.u.", album: "200 KM/H", duration: 214, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "kw", i: "kw-alb-213", d: 213 }), title: "All The Things She Said", artist: "t.A.T.u.", album: "200 KM/H", duration: 213, format: "flac", _source: "kw", _tier: 2, _kbps: 988 },
      { id: encodeId({ s: "kg", i: "kg-alb-213", d: 213 }), title: "All The Things She Said", artist: "t.A.T.u.", album: "200 KM/H", duration: 213, format: "flac", _source: "kg", _tier: 2, _kbps: 988 },
    ],
    { q: "all the things she said t.a.t.u.", title: "All The Things She Said", artist: "t.A.T.u." },
  );
  assert.equal(decodeId(driftRanked[0].id).i, "gd-alb-214");
  assert.equal(driftRanked[0].artist, "t.A.T.u.");

  const plainTatuRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "gd-alb-214", d: 214 }), title: "All The Things She Said", artist: "t.A.T.u.", album: "200 KM/H", duration: 214, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "all the things she said tatu", title: "All The Things She Said", artist: "tATu" },
  );
  assert.equal(plainTatuRanked[0].artist, "tATu");

  // 4b. Client-leaked packaging version/part tokens (e.g. BitChord sending q="good life version g-eazy"
  //     for "Good Life (The Fate of the Furious Soundtrack Version)") are cleaned from the query and the
  //     packaging aside is preserved on exact-matching studio rows so TrackMatcher version checks pass.
  assert.deepEqual(
    extractLeakedPackagingAsides("Good Life (The Fate of the Furious Soundtrack Version)"),
    { asides: ["(The Fate of the Furious Soundtrack Version)"], leakedWords: ["version"] },
  );
  assert.deepEqual(
    extractLeakedPackagingAsides("Good Life (Album Version)"),
    { asides: [], leakedWords: [] },
  );
  assert.deepEqual(
    extractLeakedPackagingAsides("Good Life (Acoustic Version)"),
    { asides: [], leakedWords: [] },
  );
  assert.equal(
    stripLeakedPackagingWords(
      "good life version g-eazy",
      "Good Life (The Fate of the Furious Soundtrack Version)",
      "G-Eazy, Kehlani",
    ),
    "good life g-eazy",
  );
  assert.equal(
    stripLeakedPackagingWords(
      "part of me version katy perry",
      'Part of Me (From "Film: Part Two" Soundtrack Version)',
      "Katy Perry",
    ),
    "part of me katy perry",
  );
  const soundtrackVersionRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "gd-gl", d: 226 }), title: "Good Life", artist: "G-Eazy, Kehlani", album: "Good Life", duration: 226, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-or", d: 253 }), title: "Good Life", artist: "OneRepublic", album: "Waking Up", duration: 253, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-vib", d: 210 }), title: "Good Life VERSION", artist: "Vibronics", album: "UK Dubumentary 4", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    {
      q: "good life g-eazy",
      title: "Good Life (The Fate of the Furious Soundtrack Version)",
      artist: "G-Eazy, Kehlani",
    },
  );
  assert.equal(soundtrackVersionRanked[0].title, "Good Life (The Fate of the Furious Soundtrack Version)");
  assert.equal(soundtrackVersionRanked[0].artist, "G-Eazy, Kehlani");
  assert.equal(soundtrackVersionRanked.find((t) => t.artist === "OneRepublic")?.title, "Good Life");
  assert.equal(soundtrackVersionRanked.find((t) => t.artist === "Vibronics")?.title, "Good Life VERSION");

  // 5. Expired/forbidden 403 FLAC CDN URL must NOT return unverified rank-3 FLAC; fails over cleanly to fb and evicts cache.
  //    NetEase kxwa hires->flac retry recovers 16-bit FLAC when hires downgrades to MP3.
  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 214 });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=expired-403")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://m701.music.126.net/expired/track.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m701.music.126.net/expired/track.flac") {
        return new Response("Forbidden", { status: 403 });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=kw-good-214")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://bd-lv.kuwo.cn/good/214.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/good/214.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/26000000" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=ne-hires-downgrade&quality=hires")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://m701.music.126.net/down/320.mp3", br: 320 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=ne-hires-downgrade&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://m701.music.126.net/down/16bit.flac", br: "1.05e+06" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m701.music.126.net/down/16bit.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/26000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const expiredId = encodeId({
      s: "gd",
      i: "expired-403",
      d: 214,
      fb: [{ s: "kw", i: "kw-good-214", d: 214 }],
    });
    const failoverRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${expiredId}?quality=lossless`));
    assert.equal(failoverRes.status, 200);
    const failoverJson = await failoverRes.json();
    assert.equal(failoverJson.url, "https://bd-lv.kuwo.cn/good/214.flac");
    assert.equal(isCircuitOpen("gd"), false);

    // Without fb, dead 403 URL must return 404 (never serve 403 URL as unverified FLAC).
    const deadOnlyId = encodeId({ s: "gd", i: "expired-403", d: 214 });
    const deadOnlyRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${deadOnlyId}?quality=lossless`));
    assert.equal(deadOnlyRes.status, 404);

    // NetEase hires->flac retry on kxwa recovers 16-bit FLAC when hires returns MP3.
    const hiresRetryId = encodeId({ s: "gd", i: "ne-hires-downgrade", d: 214 });
    const hiresRetryRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${hiresRetryId}?quality=hires`));
    assert.equal(hiresRetryRes.status, 200);
    const hiresRetryJson = await hiresRetryRes.json();
    assert.equal(hiresRetryJson.url, "https://m701.music.126.net/down/16bit.flac");
    assert.equal(hiresRetryJson.codec, "flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});
