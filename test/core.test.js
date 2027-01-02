import test from "node:test";
import assert from "node:assert/strict";
import worker, {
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
import { buildFlacHeader } from "./helpers.js";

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

test("manifest ETag 304, unknown stream 404, and FLAC-first source ranking", async () => {
  resetSourceMetrics();
  const manRes = await worker.fetch(new Request("https://example.workers.dev/manifest.json"));
  const etag = manRes.headers.get("etag");
  assert.equal(etag, `"v${MANIFEST.version}"`);
  const manJson = await manRes.json();
  assert.equal(manJson.name, "UNK77 Hi-Fi");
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
  const prevCaches = globalThis.caches;
  const cachedPutUrls = [];
  globalThis.caches = {
    default: {
      match: async () => undefined,
      put: async (req) => {
        cachedPutUrls.push(String(req));
      },
      delete: async () => true,
    },
  };
  try {
    assert.equal(isEdgeCacheAvailable(""), false);
    assert.equal(isEdgeCacheAvailable("127.0.0.2"), false);
    assert.equal(isEdgeCacheAvailable("0.0.0.0"), false);
    assert.equal(isEdgeCacheAvailable("::"), false);
    assert.equal(isEdgeCacheAvailable("[::1]:8787"), false);
    assert.equal(isEdgeCacheAvailable("::ffff:7f00:2"), false);
    assert.equal(isEdgeCacheAvailable("addon.internal"), false);
    assert.equal(isEdgeCacheAvailable("localhost"), false);
    assert.equal(isEdgeCacheAvailable("addon.example.com"), true);
    assert.equal(isEdgeCacheAvailable("addon.example.com."), true);
    const origFetchCache = globalThis.fetch;
    try {
      globalThis.fetch = async (url) => {
        if (String(url).includes("music.163.com/api/cloudsearch/pc")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: { songs: [{ id: 777001, name: "Zone Cache Song", ar: [{ name: "Demo" }], dt: 200000 }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (String(url).includes("search.kuwo.cn/r.s")) {
          return new Response(JSON.stringify({ abslist: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (String(url).includes("mobiles.kugou.com/api/v3/search/song")) {
          return new Response(JSON.stringify({ status: 1, data: { info: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(null, { status: 404 });
      };
      const bg = [];
      const res = await worker.fetch(
        new Request("https://addon.example.com./search?q=zone+cache+song&quality=lossless"),
        {},
        { waitUntil: (p) => bg.push(p) },
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "private, max-age=600");
      await Promise.allSettled(bg);
      assert.ok(cachedPutUrls.length > 0, "Expected Edge Cache puts on custom domain");
      assert.ok(
        cachedPutUrls.every((u) => u.startsWith("https://addon.example.com/__addon_cache/")),
        `Expected cache keys scoped to https://addon.example.com/__addon_cache/, got ${cachedPutUrls.join(", ")}`,
      );

      // scheduled() must skip Edge Cache when EDGE_CACHE_ORIGIN is unset or non-HTTPS, and use normalized HTTPS origin when set.
      const { deleteL1 } = await import("../src/cache.js");
      cachedPutUrls.length = 0;
      deleteL1("benchmark:active:v3");
      const sBg1 = [];
      await worker.scheduled({}, {}, { waitUntil: (p) => sBg1.push(p) });
      await Promise.allSettled(sBg1);
      assert.equal(cachedPutUrls.length, 0, "Expected scheduled() with unset EDGE_CACHE_ORIGIN to skip Edge Cache");

      deleteL1("benchmark:active:v3");
      const sBg2 = [];
      await worker.scheduled({}, { EDGE_CACHE_ORIGIN: "http://addon.example.com" }, { waitUntil: (p) => sBg2.push(p) });
      await Promise.allSettled(sBg2);
      assert.equal(cachedPutUrls.length, 0, "Expected scheduled() with http:// origin to skip Edge Cache");

      deleteL1("benchmark:active:v3");
      const sBg3 = [];
      await worker.scheduled({}, { EDGE_CACHE_ORIGIN: "https://addon.example.com." }, { waitUntil: (p) => sBg3.push(p) });
      await Promise.allSettled(sBg3);
      assert.ok(cachedPutUrls.length > 0, "Expected scheduled() with https:// EDGE_CACHE_ORIGIN to persist Edge Cache");
      assert.ok(
        cachedPutUrls.every((u) => u.startsWith("https://addon.example.com/__addon_cache/")),
        `Expected scheduled() cache keys scoped to https://addon.example.com/__addon_cache/, got ${cachedPutUrls.join(", ")}`,
      );
    } finally {
      globalThis.fetch = origFetchCache;
    }
  } finally {
    globalThis.caches = prevCaches;
  }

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
  assert.equal(benchJson.version, MANIFEST.version);
  assert.equal(benchJson.ranking.length, 3);
  assert.ok(Array.isArray(benchJson.mirrors?.gd) && benchJson.mirrors.gd.length === 6);
  assert.ok(Array.isArray(benchJson.mirrors?.kw) && benchJson.mirrors.kw.length === 5);
  assert.ok(Array.isArray(benchJson.mirrors?.kg) && benchJson.mirrors.kg.length === 2);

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

