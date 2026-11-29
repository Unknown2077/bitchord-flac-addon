import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  cachedSwr,
  cleanKuwoArtist,
  cleanKuwoTitle,
  cleanSearchQuery,
  cleanTrackTitle,
  createAlignedHealingStream,
  decodeId,
  detectMp4Codec,
  durationSeconds,
  encodeId,
  estimateKbps,
  extractBilingualTitle,
  getBenchmarkSnapshot,
  getBlockBounds,
  getSourceScore,
  isBadHost,
  isCircuitOpen,
  isEdgeCacheAvailable,
  isMp4Header,
  isSafeUpstreamUrl,
  isValidSourceRef,
  matchRoute,
  mediaUrl,
  openFirstSegment,
  parseContentRangeHeader,
  parseFlacHeader,
  parseKuwoJson,
  parseQualityMode,
  parseRangeHeader,
  probeMedia,
  rankAndFilterTracks,
  recordSourceLatency,
  relevanceScore,
  resetBadHosts,
  resetSourceMetrics,
  safeFetch,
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

test("Lossy / 404 catalog probes on Monochrome must NOT open its circuit breaker", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    // Serve a 128kbps lossy MP4 response for 3 consecutive probes
    const lossyMp4 = new TextEncoder().encode("....ftypM4A ....moov....mp4a....");
    globalThis.fetch = async () =>
      new Response(lossyMp4, {
        status: 206,
        headers: { "content-type": "audio/mp4", "content-range": "bytes 0-31/3200000" },
      });
    for (let i = 0; i < 3; i += 1) {
      const id = encodeId({ s: "mono", i: `lossy-${i}`, d: 200 });
      const res = await worker.fetch(new Request(`https://example.workers.dev/stream/${id}`));
      assert.equal(res.status, 404);
    }
    assert.equal(isCircuitOpen("mono"), false);
    const snap = getBenchmarkSnapshot().find((s) => s.source === "mono");
    assert.equal(snap.streamFailures, 0);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("5-block pipelined stream fetches each block exactly once (no double-fetch leak)", async () => {
  const total = 200;
  const fullData = new Uint8Array(total);
  fullData.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < total; i += 1) fullData[i] = i % 251;

  const requestedRanges = [];
  const blockStore = new Map();
  const mockFetch = async (_url, opts) => {
    requestedRanges.push(opts.headers.range);
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);
    return new Response(fullData.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/${total}` },
    });
  };

  const first = await openFirstSegment({
    initialDoc: { url: "https://ok.example/file.flac" },
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "multi5",
    refreshDoc: async () => ({ url: "https://ok.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: async (id, idx) => blockStore.get(`${id}:b${idx}`) || null,
    firstBlockBytes: 40,
    blockBytes: 40,
    maxCachedBlocks: 6,
  });

  const stream = createAlignedHealingStream({
    firstSegment: first,
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "multi5",
    refreshDoc: async () => ({ url: "https://ok.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: async (id, idx) => blockStore.get(`${id}:b${idx}`) || null,
    putCachedBlock: (id, idx, bytes) => blockStore.set(`${id}:b${idx}`, bytes.slice()),
    firstBlockBytes: 40,
    blockBytes: 40,
    maxCachedBlocks: 6,
  });

  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  assert.deepEqual(out, fullData);
  // 5 blocks of 40 bytes = EXACTLY 5 upstream fetches (0 duplicate fetches!).
  assert.deepEqual(requestedRanges, [
    "bytes=0-39",
    "bytes=40-79",
    "bytes=80-119",
    "bytes=120-159",
    "bytes=160-199",
  ]);
  assert.equal(blockStore.size, 5);
});

test("mid-block failure during prefetched block caches 100% intact bytes (no zero-prefix corruption)", async () => {
  const total = 120;
  const fullData = new Uint8Array(total);
  fullData.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < total; i += 1) fullData[i] = i + 1;

  const blockStore = new Map();
  let rotated = 0;

  const mockFetch = async (url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);

    // Block 1 (40..79) from node-1 delivers 12 bytes then errors mid-block!
    if (url.includes("node-1") && s === 40) {
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(fullData.subarray(40, 52));
            c.error(new Error("Mid-block drop on prefetched block"));
          },
        }),
        { status: 206, headers: { "content-range": `bytes 40-79/${total}` } },
      );
    }
    return new Response(fullData.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/${total}` },
    });
  };

  const first = await openFirstSegment({
    initialDoc: { url: "https://node-1.example/file.flac" },
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "corrupt-check",
    refreshDoc: async () => {
      rotated += 1;
      return { url: "https://node-2.example/file.flac" };
    },
    fetchFn: mockFetch,
    getCachedBlock: async (id, idx) => blockStore.get(`${id}:b${idx}`) || null,
    firstBlockBytes: 40,
    blockBytes: 40,
    maxCachedBlocks: 6,
  });

  const stream = createAlignedHealingStream({
    firstSegment: first,
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "corrupt-check",
    refreshDoc: async () => {
      rotated += 1;
      return { url: "https://node-2.example/file.flac" };
    },
    fetchFn: mockFetch,
    getCachedBlock: async (id, idx) => blockStore.get(`${id}:b${idx}`) || null,
    putCachedBlock: (id, idx, bytes) => blockStore.set(`${id}:b${idx}`, bytes.slice()),
    firstBlockBytes: 40,
    blockBytes: 40,
    maxCachedBlocks: 6,
  });

  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  assert.deepEqual(out, fullData);
  assert.ok(rotated >= 1);
  // Cached block 1 MUST match fullData[40..79] byte-for-byte (NOT zero-prefixed!).
  assert.deepEqual(blockStore.get("corrupt-check:b1"), fullData.subarray(40, 80));
});

test("blocks beyond MAX_CACHED_BLOCKS (4) or maxCachedBlocks=0 stream in a single tail fetch", () => {
  const huge = 200 * 1024 * 1024; // 200 MiB Hi-Res track
  assert.deepEqual(getBlockBounds(0, huge), {
    blockIdx: 0,
    blockStart: 0,
    blockEnd: 512 * 1024 - 1,
    cacheable: true,
  });
  // Block 3 is the last cached block (0..3 = 4 blocks = 12.5 MiB)
  const b3Start = 512 * 1024 + 2 * (4 * 1024 * 1024);
  assert.equal(getBlockBounds(b3Start, huge).cacheable, true);
  // Offset past 12.5 MiB switches to single pass-through tail span up to EOF!
  const tailStart = 512 * 1024 + 3 * (4 * 1024 * 1024);
  assert.deepEqual(getBlockBounds(tailStart, huge), {
    blockIdx: -1,
    blockStart: tailStart,
    blockEnd: huge - 1,
    cacheable: false,
  });
  // maxCachedBlocks=0 (*.workers.dev fast path) streams whole Range in 1 fetch from byte 0
  assert.deepEqual(getBlockBounds(0, huge, 512 * 1024, 4 * 1024 * 1024, 0), {
    blockIdx: -1,
    blockStart: 0,
    blockEnd: huge - 1,
    cacheable: false,
  });
});

test("slow final trailing block does NOT trigger inverted Range 416", async () => {
  const fullData = new Uint8Array(50);
  fullData.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < 50; i += 1) fullData[i] = i;

  const mockFetch = async (_url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);
    assert.ok(s <= e, `Inverted range requested: ${opts.headers.range}`);
    if (s === 40) {
      // Simulate final 10-byte trailing block taking 50ms (exceeds 20ms grace, < 10KB/s)
      await new Promise((r) => setTimeout(r, 50));
    }
    return new Response(fullData.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/50` },
    });
  };

  const first = await openFirstSegment({
    initialDoc: { url: "https://ok.example/file.flac" },
    start: 0,
    end: 49,
    totalSize: 50,
    trackId: "tail-ok",
    refreshDoc: async () => ({ url: "https://ok.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: async () => null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });

  const stream = createAlignedHealingStream({
    firstSegment: first,
    start: 0,
    end: 49,
    totalSize: 50,
    trackId: "tail-ok",
    refreshDoc: async () => ({ url: "https://ok.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: async () => null,
    putCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
    minBytesPerSec: 100_000,
    throughputGraceMs: 20,
  });

  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  assert.deepEqual(out, fullData);
});

test("validation, secret prefix, path traversal, empty relevance, and 3h Archive duration", async () => {
  // #6: Crafted fb: [null] and huge id return 404 (not HTTP 500)
  const badFbId = encodeId({ s: "gd", i: "", fb: [null, { s: "mono" }] });
  const rBad = await worker.fetch(new Request(`https://example.workers.dev/stream/${badFbId}`));
  assert.equal(rBad.status, 404);
  assert.equal(rBad.headers.get("access-control-allow-origin"), "*");
  assert.equal(isValidSourceRef(null), false);
  assert.equal(isValidSourceRef({ s: "gd", i: "123" }), true);
  assert.equal(isValidSourceRef({ s: "ia", i: "abc", f: "track.flac" }), true);
  assert.equal(isValidSourceRef({ s: "ia", i: "abc" }), false);

  // #14: Enforced ADDON_SECRET rejects wrong/missing prefix and accepts exact prefix
  const envWithSecret = { ADDON_SECRET: "my-secret-42" };
  const denied = await worker.fetch(new Request("https://example.workers.dev/manifest.json"), envWithSecret);
  assert.equal(denied.status, 404);
  const allowed = await worker.fetch(
    new Request("https://example.workers.dev/my-secret-42/manifest.json"),
    envWithSecret,
  );
  assert.equal(allowed.status, 200);

  // #18: Archive path traversal blocked
  assert.equal(mediaUrl("..", "file.flac"), null);
  assert.equal(mediaUrl("valid-item", "../secret.flac"), null);
  assert.equal(
    mediaUrl("valid-item", "disc 1/01.flac"),
    "https://archive.org/download/valid-item/disc%201/01.flac",
  );

  // Empty normalized title/artist must not score +40/+28
  assert.equal(relevanceScore({ title: "Official Audio", artist: "???" }, "Moonlight Sonata", "Beethoven", "moonlight sonata"), 0);

  // #20: 3-hour Archive concert (10800s) stays 10800s when isMs: false
  assert.equal(durationSeconds(10800, { isMs: false }), 10800);
  assert.equal(durationSeconds(240000, { isMs: true }), 240);

  // #22: Multi-range falls back to full 200 OK per RFC 9110
  assert.deepEqual(parseRangeHeader("bytes=0-10, 20-30", 100), { partial: false, openEnded: true, start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader("bytes=10-", 100), { partial: true, openEnded: true, start: 10, end: 99 });
  assert.deepEqual(parseRangeHeader("bytes=10-20", 100), { partial: true, openEnded: false, start: 10, end: 20 });
  assert.deepEqual(parseContentRangeHeader("bytes 100-199/500"), { start: 100, end: 199, total: 500 });

  // #26: HEAD /search returns 405; HEAD /manifest.json returns 200 with no body
  const headSearch = await worker.fetch(new Request("https://example.workers.dev/search?q=test", { method: "HEAD" }));
  assert.equal(headSearch.status, 405);
  const headMan = await worker.fetch(new Request("https://example.workers.dev/manifest.json", { method: "HEAD" }));
  assert.equal(headMan.status, 200);
  assert.equal(await headMan.text(), "");
});

test("v1.1.1 manifest ETag 304, unknown stream 404, and FLAC-first source ranking", async () => {
  resetSourceMetrics();
  const manRes = await worker.fetch(new Request("https://example.workers.dev/manifest.json"));
  const etag = manRes.headers.get("etag");
  assert.equal(etag, '"v1.1.1"');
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

  // Source ranking prioritizes unthrottled direct FLAC CDNs: gd < kw < ia < mono < pm
  assert.ok(getSourceScore("gd") < getSourceScore("kw"));
  assert.ok(getSourceScore("kw") < getSourceScore("ia"));
  assert.ok(getSourceScore("ia") < getSourceScore("mono"));
  assert.ok(getSourceScore("mono") < getSourceScore("pm"));
});

test("cachedSwr, rankAndFilterTracks with Archive fb, slow-trickle rotation, and hung-206 rotation", async () => {
  resetSourceMetrics();
  // Archive (`s: "ia"`) participates in cross-source fb chain!
  const ranked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "ia", i: "item1", f: "sonata.flac", d: 369 }), title: "Moonlight Sonata", artist: "Beethoven", duration: 369, format: "flac", _source: "ia", _tier: 3, _kbps: 900 },
      { id: encodeId({ s: "gd", i: "g1" }), title: "Moonlight Sonata", artist: "Beethoven", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "beethoven moonlight sonata", title: "Moonlight Sonata", artist: "Beethoven" },
  );
  assert.equal(decodeId(ranked[0].id).s, "gd");
  assert.deepEqual(decodeId(ranked[0].id).fb.map((f) => f.s), ["ia"]);

  // SWR stale hit + background refresh
  let clock = 1_000_000;
  let calls = 0;
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v1");
  clock += 1500;
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v1");
  await Promise.all(pending);
  assert.equal(await cachedSwr("swr2", 1000, 5000, async () => `v${++calls}`, { ctx, now: () => clock }), "v2");

  // Hung 206 stream (headers only, 0 bytes) rotates cleanly
  let rotated = 0;
  const res = await openFirstSegment({
    initialDoc: { url: "https://hung.example/file.flac" },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "hung2",
    firstBlockBytes: 40,
    blockBytes: 40,
    attemptBudgetMs: 80,
    refreshDoc: async () => {
      rotated += 1;
      return { url: "https://healthy.example/file.flac" };
    },
    fetchFn: async (url) => {
      if (url.includes("hung.example")) {
        return new Response(new ReadableStream({ start() {} }), { status: 206 });
      }
      return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
        status: 206,
        headers: { "content-range": "bytes 0-39/100" },
      });
    },
    getCachedBlock: async () => null,
  });
  assert.equal(res.ok, true);
  assert.equal(rotated, 1);
  await res.reader.cancel().catch(() => {});

  // Slow-trickle throughput watchdog rotates off sluggish node mid-block
  const trickleData = new Uint8Array(100);
  trickleData.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < 100; i += 1) trickleData[i] = i;

  let trickleRotations = 0;
  const trickleFetch = async (url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (url.includes("slow.example") && s === 40) {
      return new Response(
        new ReadableStream({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 35));
            c.enqueue(trickleData.subarray(40, 44));
            await new Promise((r) => setTimeout(r, 35));
            c.enqueue(trickleData.subarray(44, 48));
            c.close();
          },
        }),
        { status: 206, headers: { "content-range": "bytes 40-79/100" } },
      );
    }
    return new Response(trickleData.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/100` },
    });
  };
  const trickleFirst = await openFirstSegment({
    initialDoc: { url: "https://slow.example/file.flac" },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "trickle-test",
    refreshDoc: async () => {
      trickleRotations += 1;
      return { url: "https://fast.example/file.flac" };
    },
    fetchFn: trickleFetch,
    getCachedBlock: async () => null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  const trickleStream = createAlignedHealingStream({
    firstSegment: trickleFirst,
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "trickle-test",
    refreshDoc: async () => {
      trickleRotations += 1;
      return { url: "https://fast.example/file.flac" };
    },
    fetchFn: trickleFetch,
    getCachedBlock: async () => null,
    putCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
    minBytesPerSec: 50_000,
    throughputGraceMs: 25,
  });
  const trickleOut = new Uint8Array(await new Response(trickleStream).arrayBuffer());
  assert.deepEqual(trickleOut, trickleData);
  assert.ok(trickleRotations >= 1);

  // Miscellaneous helper checks
  assert.deepEqual(parseQualityMode("strict"), { preferFastCd: false, strictOnly: true });
  assert.equal(cleanTrackTitle("02. Moonlight Sonata.flac"), "Moonlight Sonata");
  assert.equal(estimateKbps(44_903_048, 200), 1796);
  assert.deepEqual(matchRoute("/secret/play/pm/xyz"), { route: "play_pm", id: "xyz", prefix: "/secret" });
});

test("chunk-by-chunk backpressure and pause never trip throughput watchdog", async () => {
  const total = 120;
  const fullData = new Uint8Array(total);
  fullData.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < total; i += 1) fullData[i] = i;

  let chunksEmittedByUpstream = 0;
  const mockFetch = async () => {
    let pos = 0;
    return new Response(
      new ReadableStream({
        pull(c) {
          if (pos >= total) {
            c.close();
            return;
          }
          chunksEmittedByUpstream += 1;
          c.enqueue(fullData.subarray(pos, Math.min(total, pos + 20)));
          pos += 20;
        },
      }),
      { status: 206, headers: { "content-range": `bytes 0-${total - 1}/${total}` } },
    );
  };

  const first = await openFirstSegment({
    initialDoc: { url: "https://cdn.example/file.flac" },
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "bp-test",
    refreshDoc: async () => ({ url: "https://cdn.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: null,
    firstBlockBytes: total,
    blockBytes: total,
    maxCachedBlocks: 0, // pass-through tail mode
  });

  const stream = createAlignedHealingStream({
    firstSegment: first,
    start: 0,
    end: total - 1,
    totalSize: total,
    trackId: "bp-test",
    refreshDoc: async () => ({ url: "https://cdn.example/file.flac" }),
    fetchFn: mockFetch,
    getCachedBlock: null,
    putCachedBlock: null,
    firstBlockBytes: total,
    blockBytes: total,
    maxCachedBlocks: 0,
    minBytesPerSec: 100_000,
    throughputGraceMs: 30,
  });

  const reader = stream.getReader();
  const c1 = await reader.read();
  assert.equal(c1.done, false);
  // Simulate user pausing playback for 80ms (> 30ms throughputGraceMs):
  // upstream must NOT drain remaining chunks AND watchdog must NOT trip!
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(chunksEmittedByUpstream < 5, `Upstream drained without backpressure: ${chunksEmittedByUpstream}`);

  const collected = [c1.value];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    collected.push(value);
  }
  const merged = new Uint8Array(collected.reduce((a, b) => a + b.byteLength, 0));
  let off = 0;
  for (const ch of collected) {
    merged.set(ch, off);
    off += ch.byteLength;
  }
  assert.deepEqual(merged, fullData);
});

test("client cancel (mid-stream and pre-pull) never poisons badHosts or pm circuit and aborts upstream", async () => {
  resetSourceMetrics();
  resetBadHosts();
  const hostUrl = "https://healthy-node.example/audio.flac";

  // Pre-pull cancel (H3): aborts pendingFirst.controller and cancels reader!
  let preAborted = false;
  let preCancelled = false;
  const ctrl = new AbortController();
  ctrl.signal.addEventListener("abort", () => {
    preAborted = true;
  });
  const preStream = createAlignedHealingStream({
    firstSegment: {
      ok: true,
      reader: {
        cancel: async () => {
          preCancelled = true;
        },
        read: async () => new Promise(() => {}),
      },
      firstBytes: new Uint8Array([1, 2, 3, 4]),
      controller: ctrl,
      sourceUrl: hostUrl,
      segEnd: 99,
      upstreamEnd: 99,
      blockIdx: 0,
      blockStart: 0,
      blockEnd: 99,
      cacheable: false,
      totalSize: 100,
      doc: { url: hostUrl },
    },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h3-cancel",
    refreshDoc: async () => ({ url: hostUrl }),
    getCachedBlock: null,
    putCachedBlock: null,
  });
  await preStream.cancel();
  assert.equal(preAborted, true);
  assert.equal(preCancelled, true);

  // Mid-stream cancel x3 (C2): must NOT mark healthy node bad or increment pm streamFailures!
  for (let i = 0; i < 3; i += 1) {
    const mockFetch = async (_u, opts) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]));
          },
          pull() {
            return new Promise((_res, rej) => {
              opts.signal?.addEventListener("abort", () => rej(new Error("aborted")));
            });
          },
        }),
        { status: 206, headers: { "content-range": "bytes 0-99/100" } },
      );

    const first = await openFirstSegment({
      initialDoc: { url: hostUrl },
      start: 0,
      end: 99,
      totalSize: 100,
      trackId: `c2-${i}`,
      refreshDoc: async () => ({ url: hostUrl }),
      fetchFn: mockFetch,
      getCachedBlock: null,
      firstBlockBytes: 100,
      blockBytes: 100,
    });
    const st = createAlignedHealingStream({
      firstSegment: first,
      start: 0,
      end: 99,
      totalSize: 100,
      trackId: `c2-${i}`,
      refreshDoc: async () => ({ url: hostUrl }),
      fetchFn: mockFetch,
      getCachedBlock: null,
      putCachedBlock: null,
      firstBlockBytes: 100,
      blockBytes: 100,
    });
    const rdr = st.getReader();
    await rdr.read(); // first chunk
    const pendingRead = rdr.read().catch(() => {});
    await rdr.cancel();
    await pendingRead;
  }

  assert.equal(isBadHost(hostUrl), false);
  assert.equal(isCircuitOpen("pm"), false);
  const pmSnap = getBenchmarkSnapshot().find((s) => s.source === "pm");
  assert.equal(pmSnap.streamFailures, 0);
  resetSourceMetrics();
  resetBadHosts();
});

test("verifiedTotal > reportedSize, early EOF on prefetch rotates, and shortened Content-Range continues cleanly", async () => {
  resetSourceMetrics();
  resetBadHosts();

  // M2: Upstream caps each Range reply to 30 bytes (cr.end < segEnd) -> must succeed with 0 failures & 0 rotations!
  const full = new Uint8Array(100);
  full.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < 100; i += 1) full[i] = i;

  let m2Rotations = 0;
  const m2Fetch = async (_u, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Math.min(Number(m[2]), s + 29, 99);
    return new Response(full.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/100` },
    });
  };
  // H1: reportedSize=60 < verifiedTotal=100 with openEnded=true!
  const first = await openFirstSegment({
    initialDoc: { url: "https://cap.example/file.flac" },
    start: 0,
    end: 59,
    openEnded: true,
    totalSize: 60,
    trackId: "h1-m2",
    refreshDoc: async () => {
      m2Rotations += 1;
      return { url: "https://cap.example/file.flac" };
    },
    fetchFn: m2Fetch,
    getCachedBlock: null,
    firstBlockBytes: 100,
    blockBytes: 100,
  });
  assert.equal(first.ok, true);
  assert.equal(first.totalSize, 100);
  assert.equal(first.segEnd, 99);

  const st = createAlignedHealingStream({
    firstSegment: first,
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h1-m2",
    refreshDoc: async () => {
      m2Rotations += 1;
      return { url: "https://cap.example/file.flac" };
    },
    fetchFn: m2Fetch,
    getCachedBlock: null,
    putCachedBlock: null,
    firstBlockBytes: 100,
    blockBytes: 100,
  });
  const out = new Uint8Array(await new Response(st).arrayBuffer());
  assert.deepEqual(out, full);
  assert.equal(m2Rotations, 0);
  assert.equal(isBadHost("https://cap.example/file.flac"), false);

  // H2: Clean early EOF on prefetched Block 1 MUST mark dead host bad and rotate!
  let h2Rotations = 0;
  const h2Fetch = async (url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (url.includes("dead-pre.example") && s === 40) {
      // Clean EOF after 10 bytes (no error thrown)
      return new Response(full.subarray(40, 50), {
        status: 206,
        headers: { "content-range": "bytes 40-79/100" },
      });
    }
    return new Response(full.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/100` },
    });
  };
  const h2First = await openFirstSegment({
    initialDoc: { url: "https://dead-pre.example/file.flac" },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h2-eof",
    refreshDoc: async () => {
      h2Rotations += 1;
      return { url: "https://good-pre.example/file.flac" };
    },
    fetchFn: h2Fetch,
    getCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  const h2Stream = createAlignedHealingStream({
    firstSegment: h2First,
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h2-eof",
    refreshDoc: async () => {
      h2Rotations += 1;
      return { url: "https://good-pre.example/file.flac" };
    },
    fetchFn: h2Fetch,
    getCachedBlock: null,
    putCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  const h2Out = new Uint8Array(await new Response(h2Stream).arrayBuffer());
  assert.deepEqual(h2Out, full);
  assert.ok(h2Rotations >= 1);
  assert.equal(isBadHost("https://dead-pre.example/file.flac"), true);
  resetSourceMetrics();
  resetBadHosts();
});

test("security guards, ID3v2 FLAC, ALAC MP4 tail, word-boundary live penalty, circuit reset, and workers.dev cache", async () => {
  resetSourceMetrics();

  // H4: Invalid ref.d rejected
  assert.equal(isValidSourceRef({ s: "mono", i: "1", d: 0.01 }), false);
  assert.equal(isValidSourceRef({ s: "mono", i: "1", d: 999999 }), false);
  assert.equal(isValidSourceRef({ s: "mono", i: "1", d: 210 }), true);

  // H5: SSRF / private IP / non-HTTP blocked
  assert.equal(isSafeUpstreamUrl("https://cdn.example/song.flac"), true);
  assert.equal(isSafeUpstreamUrl("http://127.0.0.1/secret"), false);
  assert.equal(isSafeUpstreamUrl("http://169.254.169.254/latest/meta-data/"), false);
  assert.equal(isSafeUpstreamUrl("http://10.0.0.5/internal"), false);
  assert.equal(isSafeUpstreamUrl("http://[::1]/x"), false);
  assert.equal(isSafeUpstreamUrl("file:///etc/passwd"), false);

  // M3: ID3v2-tagged FLAC parses cleanly
  const flacCore = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
  const id3Flac = new Uint8Array(10 + 16 + flacCore.length);
  id3Flac.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 16], 0);
  id3Flac.set(flacCore, 26);
  const parsedId3 = parseFlacHeader(id3Flac, 20_000_000);
  assert.equal(parsedId3?.codec, "flac");
  assert.equal(parsedId3?.bitDepth, 16);

  // M3: MP4 32 KiB tail probe returning 429/503 returns rate_limited/error (NOT mp4_lossy/hq_lossy!)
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

    // H3: 429 on tail probe MUST return rate_limited (not mp4_lossy)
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

  // "Alive", "Believe", "Oblivion" must NOT get penalized by "live"
  assert.equal(relevanceScore({ title: "Alive", artist: "Demo Band" }, "Alive", "Demo Band", "demo band alive"), 100);
  assert.equal(relevanceScore({ title: "Alive (Live at Studio)", artist: "Demo Band" }, "Alive", "Demo Band", "demo band alive"), 58);

  // M6: workers.dev bypasses no-op caches.default
  assert.equal(isEdgeCacheAvailable("my-addon.example.workers.dev"), false);

  // M7: Stream success resets streamFailures from 3 -> 0 so 1 search timeout doesn't re-open circuit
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
      { id: encodeId({ s: "ia", i: "item1", f: "alive.flac", d: 600 }), title: "Alive", artist: "Demo Band", duration: 600, format: "flac", _source: "ia", _tier: 3, _kbps: 900 },
    ],
    { q: "demo band alive", title: "Alive", artist: "Demo Band" },
  );
  assert.equal(decodeId(durRanked[0].id).fb, undefined);
});

test("E2E worker.fetch for OPTIONS, POST 405, /benchmark, /play/pm (HTML guard + 206 + 416), and pm->fb failover", async () => {
  resetSourceMetrics();
  resetBadHosts();

  // OPTIONS & POST 405 & /benchmark
  const opt = await worker.fetch(new Request("https://example.workers.dev/search", { method: "OPTIONS" }));
  assert.equal(opt.status, 204);
  const post = await worker.fetch(new Request("https://example.workers.dev/search", { method: "POST" }));
  assert.equal(post.status, 405);
  const bench = await worker.fetch(new Request("https://example.workers.dev/benchmark"));
  assert.equal(bench.status, 200);
  const benchJson = await bench.json();
  assert.equal(benchJson.version, "1.1.1");
  assert.equal(benchJson.ranking.length, 5);

  const origFetch = globalThis.fetch;
  try {
    const flacBytes = new Uint8Array(64);
    flacBytes.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 }), 0);

    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      // H5 pass-through XSS test: pm track with size=0 serving text/html MUST be rejected with 502!
      if (u.includes("/stream/xss-id")) {
        return new Response(JSON.stringify({ url: "https://evil.example/page", size: 0, format: "flac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u === "https://evil.example/page") {
        return new Response("<script>alert(1)</script>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      // M4: pm returns 320 kbps MP3, but fb has valid FLAC on mono -> MUST fail over to mono FLAC!
      if (u.includes("/stream/pm-mp3-id")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/song.mp3", format: "mp3", kbps: 320, size: 8_000_000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("tracks.monochrome.st/track/mono-flac-1")) {
        return new Response(flacBytes, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-63/20000000" },
        });
      }
      // E2E /play/pm 206 + 416
      if (u.includes("/stream/pm-ok-id")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/ok.flac", format: "flac", size: 64, mimeType: "audio/flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.example/ok.flac") {
        const m = /bytes=(\d+)-(\d+)/.exec(opts?.headers?.range || "bytes=0-63");
        const s = Number(m[1]);
        const e = Number(m[2]);
        return new Response(flacBytes.subarray(s, e + 1), {
          status: 206,
          headers: { "content-range": `bytes ${s}-${e}/64` },
        });
      }
      return new Response(null, { status: 404 });
    };

    const pmEnv = { PENCARI_BASE: "https://pm.example/music" };

    // Unset PENCARI_BASE disables pm cleanly (404 without tripping pm circuit)
    const noPmRes = await worker.fetch(new Request("https://example.workers.dev/play/pm/pm-ok-id"));
    assert.equal(noPmRes.status, 404);
    assert.equal(isCircuitOpen("pm"), false);

    // H5: HTML pass-through rejected (502)
    const xssRes = await worker.fetch(new Request("https://example.workers.dev/play/pm/xss-id"), pmEnv);
    assert.equal(xssRes.status, 502);

    // M4: pm MP3 fails over to mono FLAC in one /stream call
    const m4Id = encodeId({ s: "pm", i: "pm-mp3-id", fb: [{ s: "mono", i: "mono-flac-1", d: 180 }] });
    const m4Res = await worker.fetch(new Request(`https://example.workers.dev/stream/${m4Id}`), pmEnv);
    assert.equal(m4Res.status, 200);
    const m4Json = await m4Res.json();
    assert.equal(m4Json.codec, "flac");
    assert.equal(m4Json.isLossless, true);

    // /play/pm 206 + exact Content-Length + 416
    const ok206 = await worker.fetch(
      new Request("https://example.workers.dev/play/pm/pm-ok-id", { headers: { range: "bytes=10-39" } }),
      pmEnv,
    );
    assert.equal(ok206.status, 206);
    assert.equal(ok206.headers.get("content-length"), "30");
    assert.equal(ok206.headers.get("content-range"), "bytes 10-39/64");
    assert.equal(ok206.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(new Uint8Array(await ok206.arrayBuffer()), flacBytes.subarray(10, 40));

    const bad416 = await worker.fetch(
      new Request("https://example.workers.dev/play/pm/pm-ok-id", { headers: { range: "bytes=999-1000" } }),
      pmEnv,
    );
    assert.equal(bad416.status, 416);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
    resetBadHosts();
  }
});

test("SSRF redirect guard, ID3v2 follow-up probe, upstream 416, strict FLAC-only, and FixedLengthStream", async () => {
  resetSourceMetrics();
  resetBadHosts();

  // H1: Trailing-dot FQDNs, IPv4 multicast/broadcast, IPv6 compat/NAT64/6to4/multicast/site-local blocked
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

  // H1: safeFetch rejects 302 redirect to metadata IP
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

  // M5: '.' and '..' rejected on mono/pm and /play/pm/%2e%2e
  assert.equal(isValidSourceRef({ s: "mono", i: ".." }), false);
  assert.equal(isValidSourceRef({ s: "pm", i: "." }), false);
  assert.equal((await worker.fetch(new Request("https://example.workers.dev/play/pm/%2e%2e"))).status, 404);

  // H4: Single non-first-block open failure records streamFailures === 1 (does NOT immediately trip circuit!)
  const full = new Uint8Array(100);
  full.set(buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 10 }), 0);
  for (let i = 26; i < 100; i += 1) full[i] = i;

  let b1Fails = 0;
  const h4Fetch = async (url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (s === 40 && b1Fails === 0) {
      b1Fails += 1;
      return new Response(null, { status: 503 });
    }
    return new Response(full.subarray(s, e + 1), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/100` },
    });
  };
  const h4First = await openFirstSegment({
    initialDoc: { url: "https://h4-a.example/file.flac" },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h4-count",
    refreshDoc: async () => ({ url: "https://h4-b.example/file.flac" }),
    fetchFn: h4Fetch,
    getCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  // Disable prefetch by using blockIdx === -1 for tail (maxCachedBlocks: 0)
  const h4Stream = createAlignedHealingStream({
    firstSegment: { ...h4First, segEnd: 39, upstreamEnd: 39, blockEnd: 39, cacheable: false },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "h4-count",
    refreshDoc: async () => ({ url: "https://h4-b.example/file.flac" }),
    fetchFn: h4Fetch,
    getCachedBlock: null,
    putCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
    maxCachedBlocks: 0,
  });
  const h4Out = new Uint8Array(await new Response(h4Stream).arrayBuffer());
  assert.deepEqual(h4Out, full);
  assert.equal(isCircuitOpen("pm"), false);

  // M3: Upstream 416 returns status: 416 without marking host bad or incrementing streamFailures
  resetSourceMetrics();
  resetBadHosts();
  const r416 = await openFirstSegment({
    initialDoc: { url: "https://real416.example/file.flac" },
    start: 90,
    end: 99,
    totalSize: 100,
    trackId: "m3-416",
    refreshDoc: async () => ({ url: "https://real416.example/file.flac" }),
    fetchFn: async () => new Response(null, { status: 416, headers: { "content-range": "bytes */80" } }),
    getCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  assert.equal(r416.ok, false);
  assert.equal(r416.status, 416);
  assert.equal(r416.totalSize, 80);
  assert.equal(isBadHost("https://real416.example/file.flac"), false);
  assert.equal(getBenchmarkSnapshot().find((s) => s.source === "pm").streamFailures, 0);

  // M1: cancel() while awaiting claimedPrefetch aborts its controller cleanly
  let claimedAborted = false;
  const m1Fetch = async (_u, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.range);
    const s = Number(m[1]);
    if (s === 40) {
      return new Promise((_res, rej) => {
        opts.signal?.addEventListener("abort", () => {
          claimedAborted = true;
          rej(new Error("aborted"));
        });
      });
    }
    return new Response(full.subarray(0, 40), {
      status: 206,
      headers: { "content-range": "bytes 0-39/100" },
    });
  };
  const m1First = await openFirstSegment({
    initialDoc: { url: "https://m1.example/file.flac" },
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "m1-cancel",
    refreshDoc: async () => ({ url: "https://m1.example/file.flac" }),
    fetchFn: m1Fetch,
    getCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  const m1Stream = createAlignedHealingStream({
    firstSegment: m1First,
    start: 0,
    end: 99,
    totalSize: 100,
    trackId: "m1-cancel",
    refreshDoc: async () => ({ url: "https://m1.example/file.flac" }),
    fetchFn: m1Fetch,
    getCachedBlock: null,
    putCachedBlock: null,
    firstBlockBytes: 40,
    blockBytes: 40,
  });
  const m1Rdr = m1Stream.getReader();
  await m1Rdr.read(); // completes Block 0 and starts prefetch for Block 1
  const pendingBlock1 = m1Rdr.read().catch(() => {}); // enters await claimedPrefetch.promise
  await new Promise((r) => setTimeout(r, 15));
  await m1Rdr.cancel();
  await pendingBlock1;
  assert.equal(claimedAborted, true);

  // H2 & strict FLAC-only & mocked FixedLengthStream E2E
  const origFetch = globalThis.fetch;
  const origFLS = globalThis.FixedLengthStream;
  try {
    // Build a 2 KiB ID3v2-tagged FLAC (exceeds 1024-byte initial probe -> triggers H2 follow-up Range!)
    const flacCore = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
    const id3Size = 2048;
    const bigId3Flac = new Uint8Array(10 + id3Size + flacCore.length);
    bigId3Flac.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, (id3Size >> 7) & 0x7f, id3Size & 0x7f], 0);
    bigId3Flac.set(flacCore, 10 + id3Size);

    let flsExpected = 0;
    let flsActual = 0;
    globalThis.FixedLengthStream = class MockFixedLengthStream extends TransformStream {
      constructor(expected) {
        flsExpected = expected;
        flsActual = 0;
        super({
          transform(chunk, ctrl) {
            flsActual += chunk.byteLength;
            ctrl.enqueue(chunk);
          },
          flush() {
            if (flsActual !== flsExpected) {
              throw new Error(`FixedLengthStream mismatch: ${flsActual} !== ${flsExpected}`);
            }
          },
        });
      }
    };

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
      if (u.includes("/stream/pm-alac-only")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/alac.m4a", format: "m4a", kbps: 900, size: 20_000_000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/stream/pm-fls-id")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/fls.flac", format: "flac", size: 100, mimeType: "audio/flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.example/fls.flac") {
        const m = /bytes=(\d+)-(\d+)/.exec(opts?.headers?.range || "bytes=0-99");
        const s = Number(m[1]);
        const e = Number(m[2]);
        return new Response(full.subarray(s, e + 1), {
          status: 206,
          headers: { "content-range": `bytes ${s}-${e}/100` },
        });
      }
      return new Response(null, { status: 404 });
    };

    // H2 E2E: gd track with 2 KiB ID3v2 tag resolves 200 FLAC!
    const gdId3Id = encodeId({ s: "gd", i: "id3-gd-1" });
    const gdRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${gdId3Id}`));
    assert.equal(gdRes.status, 200);
    const gdJson = await gdRes.json();
    assert.equal(gdJson.codec, "flac");
    assert.equal(gdJson.isLossless, true);

    const pmEnv = { PENCARI_BASE: "https://pm.example/music" };

    // Strict FLAC-only mode rejects non-FLAC ALAC m4a so downloads are guaranteed .flac!
    const alacId = encodeId({ s: "pm", i: "pm-alac-only" });
    const strictRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${alacId}?quality=strict`),
      pmEnv,
    );
    assert.equal(strictRes.status, 404);

    // Mocked FixedLengthStream verifies exact byte count through /play/pm!
    const flsRes = await worker.fetch(
      new Request("https://example.workers.dev/play/pm/pm-fls-id", { headers: { range: "bytes=20-79" } }),
      pmEnv,
    );
    assert.equal(flsRes.status, 206);
    const flsOut = new Uint8Array(await flsRes.arrayBuffer());
    assert.equal(flsExpected, 60);
    assert.equal(flsActual, 60);
    assert.deepEqual(flsOut, full.subarray(20, 80));
  } finally {
    globalThis.fetch = origFetch;
    globalThis.FixedLengthStream = origFLS;
    resetSourceMetrics();
    resetBadHosts();
  }

  // L3: Self-generated fb IDs never exceed MAX_TRACK_ID_LENGTH (2048) & H4: 4-source chain embeds all 3 alternates
  const hugeFile = "a".repeat(500) + ".flac";
  const l3Ranked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "ia", i: "item-a-" + "x".repeat(200), f: hugeFile }), title: "Long Song", artist: "Artist", format: "flac", _source: "ia", _tier: 1, _kbps: 900 },
      { id: encodeId({ s: "mono", i: "m-" + "y".repeat(200) }), title: "Long Song", artist: "Artist", format: "flac", _source: "mono", _tier: 1, _kbps: 900 },
      { id: encodeId({ s: "pm", i: "p".repeat(240) }), title: "Long Song", artist: "Artist", format: "flac", _source: "pm", _tier: 1, _kbps: 900 },
    ],
    { q: "artist long song", title: "Long Song", artist: "Artist" },
  );
  for (const tr of l3Ranked) {
    assert.ok(tr.id.length <= 2048, `Generated ID exceeded 2048 chars: ${tr.id.length}`);
  }

  // All 5 sources (gd + 4 fallbacks: kw, ia, mono, pm) fit in fb chain
  const fiveSrc = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g1" }), title: "Symphony No 5", artist: "Beethoven, Orchestra", duration: 338, format: "flac", _source: "gd", _tier: 1, _kbps: 946 },
      { id: encodeId({ s: "kw", i: "k1", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "ia", i: "ia1", f: "s5.flac", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "ia", _tier: 2, _kbps: 900 },
      { id: encodeId({ s: "mono", i: "m1", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "mono", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "pm", i: "p1", d: 338 }), title: "Symphony No 5", artist: "Beethoven", duration: 338, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
    ],
    { q: "beethoven symphony no 5", title: "Symphony No 5", artist: "Beethoven" },
  );
  // Featured artist ties exact artist so top-ranked gd wins #1 with all 4 fallbacks!
  assert.equal(decodeId(fiveSrc[0].id).s, "gd");
  assert.deepEqual(decodeId(fiveSrc[0].id).fb.map((f) => f.s), ["kw", "ia", "mono", "pm"]);
});

test("best-playable retention, strict FLAC-in-MP4 rejection, half-open decay, HTML 206 reject, and matching", async () => {
  resetSourceMetrics();
  resetBadHosts();

  // H3: Expired circuit decays streamFailures -> 1 so 1 subsequent search failure does NOT immediately re-open!
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  recordSourceLatency("gd", 5000, false, 503, null, "stream");
  assert.equal(isCircuitOpen("gd"), true);
  assert.equal(isCircuitOpen("gd", Date.now() + 65_000), false); // cooldown expired -> half-open decay
  recordSourceLatency("gd", 2000, false, 0, null, "search");
  assert.equal(isCircuitOpen("gd"), false);
  resetSourceMetrics();

  const origFetch = globalThis.fetch;
  try {
    const flacInMp4 = new TextEncoder().encode("....ftypM4A ....moov....fLaC....");
    globalThis.fetch = async (url) => {
      const u = String(url);
      // Primary pm has 320k MP3; fallback mono is 404 -> H1 must retain playable pm 320k MP3 (NOT 404!)
      if (u.includes("/stream/pm-hq-keep")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/hq.mp3", format: "mp3", kbps: 320, size: 8_000_000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/stream/pm-xflac")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/t.flac", format: "flac", mimeType: "audio/x-flac", kbps: 950, size: 20_000_000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("tracks.monochrome.st/track/mono-404")) {
        return new Response(null, { status: 404 });
      }
      if (u.includes("tracks.monochrome.st/track/mono-flac-mp4")) {
        return new Response(flacInMp4, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-31/20000000" },
        });
      }
      // M5: HTML 206 on reportedSize > 0 must be rejected!
      if (u.includes("/stream/pm-html206")) {
        return new Response(
          JSON.stringify({ url: "https://cdn.example/html206.flac", format: "flac", size: 100 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.example/html206.flac") {
        return new Response("<html>blocked</html>", {
          status: 206,
          headers: { "content-type": "text/html", "content-range": "bytes 0-19/100" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const pmEnv = { PENCARI_BASE: "https://pm.example/music" };

    // H1: Primary HQ retained when fallback fails (returns 200 MP3 instead of 404!)
    const keepId = encodeId({ s: "pm", i: "pm-hq-keep", fb: [{ s: "mono", i: "mono-404" }] });
    const keepRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${keepId}`), pmEnv);
    assert.equal(keepRes.status, 200);
    const keepJson = await keepRes.json();
    assert.equal(keepJson.codec, "mp3");
    assert.equal(keepJson.bitrate, 320);

    // FLAC-in-MP4 rejected in quality=strict (requires container === "flac"), accepted in lossless
    const mp4FlacId = encodeId({ s: "mono", i: "mono-flac-mp4", d: 200 });
    assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${mp4FlacId}?quality=strict`))).status, 404);
    assert.equal((await worker.fetch(new Request(`https://example.workers.dev/stream/${mp4FlacId}?quality=lossless`))).status, 200);

    // audio/x-flac normalized to audio/flac
    const xflacId = encodeId({ s: "pm", i: "pm-xflac" });
    const xflacRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${xflacId}`), pmEnv);
    assert.equal((await xflacRes.json()).mimeType, "audio/flac");

    // M5: HTML 206 on reportedSize > 0 rejected (503, not 206 HTML!)
    const html206Res = await worker.fetch(
      new Request("https://example.workers.dev/play/pm/pm-html206", { headers: { range: "bytes=0-19" } }),
      pmEnv,
    );
    assert.equal(html206Res.status, 503);

    // Env override check: MONO_BASE routes /stream/{mono} to configured mirror
    const customFlac = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
    const seenUrls = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      seenUrls.push(String(url));
      return new Response(customFlac, {
        status: 206,
        headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/20000000" },
      });
    };
    const customMonoId = encodeId({ s: "mono", i: "env-override-1", d: 180 });
    const customMonoRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${customMonoId}`),
      { MONO_BASE: "https://custom-mono.example/" },
    );
    globalThis.fetch = prevFetch;
    assert.equal(customMonoRes.status, 200);
    assert.equal((await customMonoRes.json()).url, "https://custom-mono.example/track/env-override-1");
    assert.equal(seenUrls[0], "https://custom-mono.example/track/env-override-1");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
    resetBadHosts();
  }

  // BitChord TrackMatcher.withinSeconds compatibility & query noise cleaning
  assert.equal(
    cleanSearchQuery("Demo Artist - Sample Track (feat. Guest) [NCS Release]"),
    "Demo Artist Sample Track",
  );
  assert.equal(
    cleanSearchQuery("Example Band - Starlight Theme (Official Video)"),
    "Example Band Starlight Theme",
  );
  // Track WITH duration must outrank a duration-less track in the same relBand (so BitChord withinSeconds passes!)
  const durPref = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-nodur" }), title: "Starlight Theme", artist: "Example Band", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "mono", i: "m-dur", d: 268 }), title: "Starlight Theme (Different Cut)", artist: "Example Band", duration: 268, format: "flac", _source: "mono", _tier: 3, _kbps: 950 },
    ],
    { q: "example band starlight theme", title: "Starlight Theme", artist: "Example Band" },
  );
  // Same song: gd inherits duration=268 from mono so top-ranked gd stays #1 WITH duration!
  const durInherit = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-inherit" }), title: "Starlight Theme", artist: "Example Band", format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "mono", i: "m-src", d: 268 }), title: "Starlight Theme", artist: "Example Band", duration: 268, format: "flac", _source: "mono", _tier: 3, _kbps: 950 },
    ],
    { q: "example band starlight theme", title: "Starlight Theme", artist: "Example Band" },
  );
  assert.equal(decodeId(durInherit[0].id).s, "gd");
  assert.equal(durInherit[0].duration, 268);
  assert.equal(durInherit[1].duration, 268);
  assert.ok(durPref.length === 2);

  // Dotted initialisms ("A.B.C.d.", "X.Y.Z.") preserved in relevanceScore & 2s dedupe + sibling fb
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

  // 2s duration buckets keep distinct cuts separate AND embed sibling fallback!
  const siblingRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "pm", i: "dead-213", d: 213 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 213, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
      { id: encodeId({ s: "pm", i: "live-212", d: 212 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 212, format: "flac", _source: "pm", _tier: 1, _kbps: 980 },
      { id: encodeId({ s: "mono", i: "m-214", d: 214 }), title: "Signal Pulse", artist: "A.B.C.d.", duration: 214, format: "flac", _source: "mono", _tier: 3, _kbps: 0 },
    ],
    { q: "Signal Pulse A.B.C.d.", title: "Signal Pulse", artist: "A.B.C.d." },
  );
  assert.equal(siblingRanked.length, 3);
  assert.equal(decodeId(siblingRanked[0].id).s, "mono");
  assert.deepEqual(
    decodeId(siblingRanked[0].id).fb.map((f) => `${f.s}:${f.i}`),
    ["pm:dead-213", "pm:live-212"],
  );

  // Two distinct cuts 6s apart (195s soundtrack vs 189s album) must NEVER cross-failover!
  const cutRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "mono", i: "m-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "mono", _tier: 3, _kbps: 0 },
      { id: encodeId({ s: "mono", i: "m-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "mono", _tier: 3, _kbps: 0 },
      { id: encodeId({ s: "gd", i: "g-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "g-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "pm", i: "p-189", d: 189 }), title: "Overture Theme", artist: "Demo Quartet", duration: 189, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
      { id: encodeId({ s: "pm", i: "p-195", d: 195 }), title: "Overture Theme", artist: "Demo Quartet", duration: 195, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
    ],
    { q: "overture theme demo quartet", title: "Overture Theme", artist: "Demo Quartet" },
  );
  const cut195 = cutRanked.find((t) => decodeId(t.id).i === "m-195");
  const cut189 = cutRanked.find((t) => decodeId(t.id).i === "m-189");
  assert.deepEqual(decodeId(cut195.id).fb.map((f) => `${f.s}:${f.i}`), ["gd:g-195", "pm:p-195"]);
  assert.deepEqual(decodeId(cut189.id).fb.map((f) => `${f.s}:${f.i}`), ["gd:g-189", "pm:p-189"]);

  // Probed FLAC whose real STREAMINFO duration differs >5s from advertised parsed.d is rejected in /stream!
  const origFetch2 = globalThis.fetch;
  try {
    const flac30s = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 30 });
    const flac195s = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 195 });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("tracks.monochrome.st/track/m-preview")) {
        return new Response(flac30s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/3500000" },
        });
      }
      if (u.includes("tracks.monochrome.st/track/m-full195")) {
        return new Response(flac195s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/25000000" },
        });
      }
      return new Response(null, { status: 404 });
    };
    const mismatchId = encodeId({
      s: "mono",
      i: "m-preview",
      d: 195,
      fb: [{ s: "mono", i: "m-full195", d: 195 }],
    });
    const resMismatch = await worker.fetch(new Request(`https://example.workers.dev/stream/${mismatchId}`));
    assert.equal(resMismatch.status, 200);
    assert.equal((await resMismatch.json()).url, "https://tracks.monochrome.st/track/m-full195");

    // 429 rate-limit opens shorter 20s circuit (recovers by +25s) and search bypasses open circuits on 0 hits
    resetSourceMetrics();
    recordSourceLatency("mono", 300, false, 429, null, "stream");
    recordSourceLatency("mono", 300, false, 429, null, "stream");
    assert.equal(isCircuitOpen("mono"), true);
    assert.equal(isCircuitOpen("mono", Date.now() + 25_000), false);

    // Total circuit blackout bypass: when mono/gd circuits are open, /search retries them instead of returning []
    resetSourceMetrics();
    recordSourceLatency("mono", 300, false, 429, null, "stream");
    recordSourceLatency("mono", 300, false, 429, null, "stream");
    recordSourceLatency("gd", 500, false, 520, null, "stream");
    recordSourceLatency("gd", 500, false, 520, null, "stream");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("tracks.monochrome.st/search/tracks")) {
        return new Response(
          JSON.stringify({ tracks: [{ id: "m-bypass", title: "Prelude in C", artist: "B.A.C.H.", duration: 204 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ response: { docs: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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

    // 1. NetEase pool: zddyr returns MP3 downgrade -> bileizhen self-redirects ->
    //    kangqi succeeds with 24-bit FLAC (upgraded http->https!)
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("yy.zddyr.top")) {
        return new Response(JSON.stringify({ code: 200, url: "http://m701.music.126.net/demo/low.mp3", br: 320 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("api.bileizhen.top")) {
        assert.equal(opts?.redirect, "manual");
        return new Response(null, { status: 302, headers: { location: "/error-page" } });
      }
      if (u.includes("ncm.kangqiovo.com")) {
        return new Response(
          JSON.stringify({ data: { url: "http://m801.music.126.net/demo/track24.flac" } }),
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
    assert.equal(neJson.url, "https://m801.music.126.net/demo/track24.flac");
    assert.equal(neJson.bitDepth, 24);
    assert.equal(neJson.sampleRate, 96000);
    assert.equal(neJson.mimeType, "audio/flac");

    // 2. HQ fallback: if all NetEase resolvers only have 320k lossy, lossless returns 200 while strict returns 404;
    //    bps bitrates (128000) normalize to 128 kbps and are rejected below the 256 kbps HQ floor.
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.zddyr.top")) {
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
      return new Response(JSON.stringify({ code: 404 }), { status: 404 });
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

    // 3. Healthy 200/404 catalog misses across all NetEase resolvers must not open the gd circuit.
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

    // 4. Kuwo: dummy trailing-dot gitcode host, encrypted ekey/.kwm, and MP3 downgrade rejected;
    //    searchKuwo E2E with real ExecutionContext.waitUntil, DC_TARGETID:"0", and double-escaped \\u0026.
    resetSourceMetrics();
    const seenKwQualities = [];
    let zddKwCalled = false;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'0','MUSICRID':'MUSIC_555002','NAME':'Nocturne No.2','ARTIST':'Demo&nbsp;Band\\\\\\\\u0026Guest','ALBUM':'Demo','DURATION':'225','FORMATS':'HIRFLAC','MINFO':'format:flac,size:26.0Mb'},{'DC_TARGETID':'555003','NAME':'MP3 Only','ARTIST':'Demo','DURATION':'200','FORMATS':'MP3320','MINFO':'format:mp3'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("c.wwwweb.top/music/url")) {
        const body = JSON.parse(opts.body);
        seenKwQualities.push(body.quality);
        if (body.musicId === "555002" && body.quality === "flac24bit") {
          return new Response(
            JSON.stringify({ code: 200, ekey: "  ", url: "https://raw.gitcode.com./dummy/preview.mp3" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.musicId === "555002" && body.quality === "flac") {
          return new Response(
            JSON.stringify({ code: 200, ekey: "", url: "http://car-sycdn.kuwo.cn/demo/555002.flac" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.musicId === "555004" && body.quality === "flac24bit") {
          return new Response(
            JSON.stringify({ code: 200, ekey: "", url: "http://car-sycdn.kuwo.cn/demo/downgraded.mp3" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ code: 200, ekey: "secret-key", url: "http://car-sycdn.kuwo.cn/enc.kwm" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("yy.zddyr.top/lx/api/?source=kw&songmid=555004")) {
        zddKwCalled = true;
        return new Response(
          JSON.stringify({ code: 200, br: 950000, url: "http://car-er.kuwo.cn/demo/555004.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://car-sycdn.kuwo.cn/demo/555002.flac" || u === "https://car-er.kuwo.cn/demo/555004.flac") {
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
    // Reset after search background prewarm (default lossless mode calls flac) before testing hires/strict retry.
    seenKwQualities.length = 0;

    // Retries flac24bit -> flac on wwwweb after dummy trailing-dot gitcode URL is rejected.
    const kwId = encodeId({ s: "kw", i: "555002", d: 225 });
    const kwRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${kwId}?quality=strict`), {}, execCtx);
    assert.equal(kwRes.status, 200);
    const kwJson = await kwRes.json();
    assert.equal(kwJson.url, "https://car-sycdn.kuwo.cn/demo/555002.flac");
    assert.equal(kwJson.codec, "flac");
    assert.equal(kwJson.mimeType, "audio/flac");
    assert.equal(kwJson.bitDepth, 16);
    assert.deepEqual(seenKwQualities, ["flac24bit", "flac"]);

    // Rejects wwwweb MP3 downgrade (flac24bit) and encrypted ekey/.kwm (flac) -> falls over to zddyr kw FLAC.
    const kwFailoverId = encodeId({ s: "kw", i: "555004", d: 225 });
    const kwFailoverRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kwFailoverId}?quality=hires`),
      {},
      execCtx,
    );
    assert.equal(kwFailoverRes.status, 200);
    assert.equal(zddKwCalled, true);
    const kwFailoverJson = await kwFailoverRes.json();
    assert.equal(kwFailoverJson.url, "https://car-er.kuwo.cn/demo/555004.flac");
    assert.equal(kwFailoverJson.codec, "flac");

    // 5. SSRF redirect on third-party resolver (302 -> metadata IP) is blocked cleanly.
    globalThis.fetch = async (url) => {
      if (String(url).includes("yy.zddyr.top")) {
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
      // Single-source concatenated uploads that previously hijacked slot [0] on single-string q searches.
      { id: encodeId({ s: "kw", i: "kw-concat", d: 195 }), title: "Demo Trio - Overture Theme", artist: "Demo Trio", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "pm", i: "pm-concat", d: 195 }), title: "Demo Trio Overture Theme", artist: "Demo Trio", duration: 195, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
      { id: encodeId({ s: "pm", i: "pm-mirror", d: 195 }), title: "Demo Trio Overture Theme", artist: "Demo Trio Overture Theme", duration: 195, format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "kw-comp", d: 195 }), title: "Demo Trio - Overture Theme", artist: "Various Artists", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      // Single-source outlier cut on gd (120s) inserted BEFORE the real 195s studio track.
      { id: encodeId({ s: "gd", i: "gd-cover-120", d: 120 }), title: "Overture Theme", artist: "Demo Trio", duration: 120, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      // Canonical studio entries across 3 sources (195s).
      { id: encodeId({ s: "gd", i: "gd-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "mono", i: "mono-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "mono", _tier: 3, _kbps: 950 },
      { id: encodeId({ s: "kw", i: "kw-canon-195", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
    ],
    { q: "Demo Trio Overture Theme" },
  );

  // Canonical 195s gd entry with cross-source fb wins [0], ahead of the 120s outlier and all concatenated uploads.
  assert.equal(decodeId(ranked[0].id).i, "gd-canon-195");
  assert.deepEqual(
    decodeId(ranked[0].id).fb.map((f) => f.s),
    ["kw", "mono"],
  );
  const topFourIds = ranked.slice(0, 4).map((t) => decodeId(t.id).i);
  assert.deepEqual(topFourIds, ["gd-canon-195", "gd-cover-120", "kw-canon-195", "mono-canon-195"]);
  const concatIds = new Set(["kw-concat", "pm-concat", "pm-mirror", "kw-comp"]);
  for (const row of ranked.slice(0, 4)) {
    assert.equal(concatIds.has(decodeId(row.id).i), false);
  }

  // Legitimate titles sharing a word with the artist name or self-titled edition suffixes must NOT be penalized.
  assert.equal(relevanceScore({ title: "Crimson Crown", artist: "Crown" }, "", "", "Crown Crimson Crown"), 90);
  assert.equal(relevanceScore({ title: "Crimson Crown", artist: "Crown" }, "", "", "Crimson Crown"), 90);
  assert.equal(relevanceScore({ title: "Crown of Dawn", artist: "Crown" }, "", "", "Crown of Dawn"), 90);
  assert.equal(relevanceScore({ title: "Demo Quartet - Remastered", artist: "Demo Quartet" }, "", "", "Demo Quartet"), 90);
  assert.equal(relevanceScore({ title: "Demo Quartet - Live", artist: "Demo Quartet" }, "", "", "Demo Quartet Live"), 90);

  // Duration-less track from another source must NOT falsely corroborate a first-seen 120s outlier cut over 195s studio!
  const outlierDurTest = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "gd-outlier-120", d: 120 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 120, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "pm", i: "pm-nodur" }), title: "Sonata Four", artist: "Demo Ensemble", format: "flac", _source: "pm", _tier: 1, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "gd-real-195", d: 195 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "mono", i: "mono-real-195", d: 195 }), title: "Sonata Four", artist: "Demo Ensemble", duration: 195, format: "flac", _source: "mono", _tier: 3, _kbps: 950 },
    ],
    { q: "Demo Ensemble Sonata Four" },
  );
  assert.equal(decodeId(outlierDurTest[0].id).i, "gd-real-195");

  // Multi-artist compilation upload ("Demo Trio, Soloist - Overture Theme" by "Various Artists") ranks below canonical!
  const multiArtistComp = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "kw-multi-comp", d: 195 }), title: "Demo Trio, Soloist - Overture Theme", artist: "Various Artists", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950 },
      { id: encodeId({ s: "gd", i: "gd-multi-canon", d: 195 }), title: "Overture Theme", artist: "Demo Trio, Soloist", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
    ],
    { q: "Demo Trio Soloist Overture Theme" },
  );
  assert.equal(decodeId(multiArtistComp[0].id).i, "gd-multi-canon");

  // Multi-source self-titled track ("Silver Dawn" by "Silver Dawn") is protected even if ("Dawn" by "Silver") exists.
  const selfTitledProtected = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "obscure-dawn", d: 180 }), title: "Dawn", artist: "Silver", duration: 180, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "gd", i: "gd-self-titled", d: 240 }), title: "Silver Dawn", artist: "Silver Dawn", duration: 240, format: "flac", _source: "gd", _tier: 2, _kbps: 1000 },
      { id: encodeId({ s: "mono", i: "mono-self-titled", d: 240 }), title: "Silver Dawn", artist: "Silver Dawn", duration: 240, format: "flac", _source: "mono", _tier: 3, _kbps: 950 },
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
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});
