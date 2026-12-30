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
    assert.equal(keepJson.bitrate, 320000);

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
    assert.equal(m4aJson.bitrate, 320000);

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
    assert.equal(bestLossyJson.bitrate, 320000);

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
    const kxwa503Calls = err503Calls.filter((u) => u.includes("yy.kxwa.top"));
    const backup503Calls = err503Calls.filter((u) => u.includes("yy1.zddyr.top"));
    assert.equal(kxwa503Calls.length, 1);
    assert.equal(kxwa503Calls[0].includes("quality=hires"), true);
    assert.equal(backup503Calls.length, 1);
    assert.equal(backup503Calls[0].includes("quality=flac"), true);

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
  assert.equal(stripPackagingAsides("Song (Explicit)"), "Song");
  assert.equal(stripPackagingAsides("Song - Explicit"), "Song");
  assert.equal(stripPackagingAsides("Song Explicit"), "Song");
  assert.equal(stripPackagingAsides("Song (Explicit) (Live)"), "Song (Live)");
  assert.equal(stripPackagingAsides("Explicit"), "Explicit");
  assert.equal(
    cleanSearchQuery("The Monster Explicit Eminem"),
    "The Monster Eminem",
  );
  assert.equal(
    cleanSearchQuery("God's Plan - Explicit Version Drake"),
    "God's Plan Drake",
  );
  assert.equal(
    relevanceScore(
      { title: "Song", artist: "Artist" },
      "Song - Explicit",
      "Artist",
      "song explicit",
    ),
    100,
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

test("Phase 1: mirrorStats Edge Cache persistence, singleflight coalescing, VIP 30s preview mirror retry, Hi-Res bps bitrate, and structured logs", async () => {
  resetSourceMetrics();

  // 1. Per-request singleflight (ctx.inFlight) deduplicates within a request without sharing cross-request I/O Promises.
  let loadCalls = 0;
  const loader = async () => {
    loadCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, n: loadCalls };
  };
  const sharedReqCtx = { inFlight: new Map() };
  const [a, b, c] = await Promise.all([
    cached("sf-test-key", 60_000, loader, { ctx: sharedReqCtx, edgeCacheEnabled: false }),
    cached("sf-test-key", 60_000, loader, { ctx: sharedReqCtx, edgeCacheEnabled: false }),
    cached("sf-test-key", 60_000, loader, { ctx: sharedReqCtx, edgeCacheEnabled: false }),
  ]);
  assert.equal(loadCalls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);

  // Separate requests (different ctx.inFlight) never share active I/O Promises across workerd request boundaries.
  let crossCalls = 0;
  const crossLoader = async () => {
    crossCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { req: crossCalls };
  };
  await Promise.all([
    cached("sf-cross-req-key", 60_000, crossLoader, { ctx: { inFlight: new Map() }, edgeCacheEnabled: false }),
    cached("sf-cross-req-key", 60_000, crossLoader, { ctx: { inFlight: new Map() }, edgeCacheEnabled: false }),
  ]);
  assert.equal(crossCalls, 2);

  let swrCalls = 0;
  const swrLoader = async () => {
    swrCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return [`item-${swrCalls}`];
  };
  const swrReqCtx = { inFlight: new Map() };
  const [s1, s2] = await Promise.all([
    cachedSwr("sf-swr-key", 10_000, 60_000, swrLoader, { ctx: swrReqCtx, edgeCacheEnabled: false }),
    cachedSwr("sf-swr-key", 10_000, 60_000, swrLoader, { ctx: swrReqCtx, edgeCacheEnabled: false }),
  ]);
  assert.equal(swrCalls, 1);
  assert.deepEqual(s1, s2);

  // 2. mirrorStats persists under its own Edge Cache key (never clobbered by /search-only sourceStats writes).
  const edgeStore = new Map();
  const origCaches = globalThis.caches;
  try {
    globalThis.caches = {
      default: {
        async match(req) {
          const v = edgeStore.get(String(req));
          return v ? new Response(v, { headers: { "content-type": "application/json" } }) : undefined;
        },
        async put(req, res) {
          edgeStore.set(String(req), await res.text());
        },
        async delete(req) {
          edgeStore.delete(String(req));
          return true;
        },
      },
    };
    const pending = [];
    const mockCtx = { waitUntil: (p) => pending.push(p), edgeCacheEnabled: true };
    recordMirrorResult("gd", "gdstudio", 4000, false, 404, { endpointBroken: true, ctx: mockCtx });
    await Promise.all(pending);
    assert.equal(isMirrorCoolingDown("gd", "gdstudio"), true);

    // Simulate a /search-only isolate with empty mirrorStats persisting sourceStats — must NOT wipe mirror cooldowns!
    resetSourceMetrics();
    const searchPending = [];
    recordSourceLatency("gd", 220, true, 200, { waitUntil: (p) => searchPending.push(p), edgeCacheEnabled: true }, "search");
    await Promise.all(searchPending);

    // Cold isolate rehydrates both sourceStats and mirrorStats cleanly.
    resetSourceMetrics();
    assert.equal(isMirrorCoolingDown("gd", "gdstudio"), false);
    await hydrateSourceMetrics(true);
    assert.equal(isMirrorCoolingDown("gd", "gdstudio"), true);
    const snap = getMirrorSnapshot();
    const gds = snap.gd.find((m) => m.mirror === "gdstudio");
    assert.equal(gds.endpointBroken, true);
    assert.equal(gds.coolingDown, true);
  } finally {
    globalThis.caches = origCaches;
    resetSourceMetrics();
  }

  // 3. NetEase 30s VIP preview on mirror #1 (kxwa) evicts cache and retries mirror #2 (bileizhen) for full 226s Hi-Res FLAC (>3000 kbps emitted as bps).
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  const logs = [];
  try {
    console.log = (line) => logs.push(String(line));
    const flac30s = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 30 });
    const flacHiRes226s = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 226 });
    let kxwaHits = 0;
    let bileizhenHits = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=vip-preview-226")) {
        kxwaHits += 1;
        return new Response(
          JSON.stringify({ code: 200, url: "https://m701.music.126.net/vip/30s-preview.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m701.music.126.net/vip/30s-preview.flac") {
        return new Response(flac30s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/3500000" },
        });
      }
      if (u.includes("api.bileizhen.top/api/netease?id=vip-preview-226")) {
        bileizhenHits += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://m801.music.126.net/full/226s-hires.flac" },
        });
      }
      if (u === "https://m801.music.126.net/full/226s-hires.flac") {
        // 90,343,500 bytes over 226s ~= 3198 kbps -> must emit 3,198,000 bps so BitChord (>3000 rule) reads 3198 kbps!
        return new Response(flacHiRes226s, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/90343500" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const vipId = encodeId({ s: "gd", i: "vip-preview-226", d: 226 });
    const res = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${vipId}?quality=hires`),
      { ENABLE_LOGS: "1" },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.url, "https://m801.music.126.net/full/226s-hires.flac");
    assert.equal(body.bitDepth, 24);
    assert.equal(body.sampleRate, 96000);
    assert.equal(body.bitrate, 3198000);
    assert.ok(kxwaHits >= 1 && bileizhenHits >= 1);
    // Second call uses newly cached full-length bileizhen URL (no extra kxwa preview hit).
    const prevKxwaHits = kxwaHits;
    const res2 = await worker.fetch(new Request(`https://example.workers.dev/stream/${vipId}?quality=hires`));
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).url, "https://m801.music.126.net/full/226s-hires.flac");
    assert.equal(kxwaHits, prevKxwaHits);
    // Structured JSON log emitted when ENABLE_LOGS="1".
    const parsedLogs = logs.map((l) => JSON.parse(l));
    assert.ok(parsedLogs.some((e) => e.event === "stream" && e.status === 200 && e.mirror === "bileizhen"));
  } finally {
    console.log = origLog;
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("search-time Hi-Res detection across gd/kw/kg, Hi-Res-first ranking in 24-bit mode, and Kuwo kxwa hires->flac fallback", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const flac96 = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 210 });
    const flac48 = buildFlacHeader({ sampleRate: 48000, channels: 2, bitDepth: 24, totalSamples: 48000 * 210 });

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("prism")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 2,
                songs: [
                  {
                    id: 700001,
                    name: "Prism Light",
                    ar: [{ name: "Demo Artist" }],
                    al: { name: "Prism" },
                    dt: 210000,
                    hr: null,
                    sq: { br: 934470, sr: 44100 },
                  },
                  {
                    id: 700002,
                    name: "Prism Light (24-44)",
                    ar: [{ name: "Demo Artist" }],
                    al: { name: "Prism" },
                    dt: 210000,
                    hr: null,
                    sq: { br: 1654000, sr: 44100 },
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (s.includes("nebula")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [
                  {
                    id: 700003,
                    name: "Nebula Echo",
                    ar: [{ name: "Demo Artist" }],
                    al: { name: "Nebula" },
                    dt: 210000,
                    hr: { br: 3200000, sr: 96000 },
                    sq: { br: 980000, sr: 44100 },
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        if (u.includes("prism")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'710001','SONGNAME':'Prism Light','ARTIST':'Demo Artist','ALBUM':'Prism','DURATION':'210','FORMATS':'ALFLAC','MINFO':'level:ff,bitrate:2000,format:flac,size:38.94Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
        if (u.includes("nebula")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'710003','SONGNAME':'Nebula Echo','ARTIST':'Demo Artist','ALBUM':'Nebula','DURATION':'210','FORMATS':'HIRFLAC|ALFLAC','MINFO':'level:ff,bitrate:2000,format:flac,size:40.0Mb','N_MINFO':'level:hr,bitrate:4000,format:flac,size:82.0Mb;level:ff,bitrate:2000,format:flac,size:40.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        if (u.includes("prism")) {
          return new Response(
            JSON.stringify({
              status: 1,
              data: {
                info: [
                  {
                    hash: "aa0011223344556677889900aabbcc01",
                    sqhash: "sq0011223344556677889900aabbcc01",
                    sqfilesize: 24_000_000,
                    duration: 210,
                    songname: "Prism Light",
                    singername: "Demo Artist",
                    album_name: "Prism",
                    trans_param: { qualitymap: { attr1: 0x78230000 } }, // bit 28 (24/96) + 0x00030000
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("nebula")) {
          return new Response(
            JSON.stringify({
              status: 1,
              data: {
                info: [
                  {
                    hash: "aa0011223344556677889900aabbcc03",
                    sqhash: "sq0011223344556677889900aabbcc03",
                    sqfilesize: 24_000_000,
                    duration: 210,
                    songname: "Nebula Echo",
                    singername: "Demo Artist",
                    album_name: "Nebula",
                    trans_param: { qualitymap: { attr1: 0x68200000 } }, // 16-bit only
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=710003&quality=hires")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://bd-lv.kuwo.cn/hr/710003_24_96.flac", br: 3200 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/hr/710003_24_96.flac") {
        return new Response(flac96, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/84000000" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=710001&quality=hires")) {
        // Kuwo track without HIRFLAC returns encrypted Atmos on quality=hires -> must fall back to quality=flac!
        return new Response(
          JSON.stringify({
            code: 200,
            quality: "atmos",
            format: "mflac",
            encrypted: 1,
            url: "https://yy.kxwa.top/lx/api/kwdec.php?mid=710001",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=710001&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://bd-lv.kuwo.cn/hr/710001_24_48.flac", br: 1850 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/hr/710001_24_48.flac") {
        return new Response(flac48, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/48000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    // 1. Hi-Res mode: kg (24/96) > kw (24/44.1 via ff>=1400k) > gd (16/44.1), and _hiresRank is stripped from wire output.
    const hiresSearch = await worker.fetch(
      new Request("https://example.workers.dev/search?q=prism+light+demo+artist&title=Prism+Light&artist=Demo+Artist&quality=hires"),
    );
    assert.equal(hiresSearch.status, 200);
    const hiresTracks = (await hiresSearch.json()).tracks;
    assert.equal(decodeId(hiresTracks[0].id).s, "kg");
    assert.equal(hiresTracks[0].audioQuality, "HI_RES_LOSSLESS");
    assert.equal("_hiresRank" in hiresTracks[0], false);
    assert.deepEqual(decodeId(hiresTracks[0].id).fb.map((f) => f.s), ["kw", "gd"]);
    const gd2444 = hiresTracks.find((t) => decodeId(t.id).i === "700002");
    assert.equal(gd2444?.audioQuality, "HI_RES_LOSSLESS");

    // 2. Lossless (16-bit) mode on same track: fastest gd wins #0 despite kg/kw having 24-bit!
    const cdSearch = await worker.fetch(
      new Request("https://example.workers.dev/search?q=prism+light+demo+artist&title=Prism+Light&artist=Demo+Artist&quality=lossless"),
    );
    assert.equal(cdSearch.status, 200);
    const cdTracks = (await cdSearch.json()).tracks;
    assert.equal(decodeId(cdTracks[0].id).s, "gd");
    assert.equal(cdTracks[0].audioQuality, "LOSSLESS");

    // 3. When gd and kw both have 24/96 (hiresRank tie), faster gd wins #0 while 16-bit kg stays below.
    const tieSearch = await worker.fetch(
      new Request("https://example.workers.dev/search?q=nebula+echo+demo+artist&title=Nebula+Echo&artist=Demo+Artist&quality=auto&tier=HI_RES_LOSSLESS"),
    );
    assert.equal(tieSearch.status, 200);
    const tieTracks = (await tieSearch.json()).tracks;
    assert.equal(decodeId(tieTracks[0].id).s, "gd");
    assert.equal(tieTracks[0].audioQuality, "HI_RES_LOSSLESS");
    assert.deepEqual(decodeId(tieTracks[0].id).fb.map((f) => f.s), ["kw", "kg"]);
    const kg16 = tieTracks.find((t) => decodeId(t.id).s === "kg");
    assert.equal(kg16?.audioQuality, "LOSSLESS");

    // 4. Kuwo kxwa quality=hires unlocks 24/96 directly on HIRFLAC track.
    const kw96Id = encodeId({ s: "kw", i: "710003", d: 210 });
    const kw96Res = await worker.fetch(new Request(`https://example.workers.dev/stream/${kw96Id}?quality=hires`));
    assert.equal(kw96Res.status, 200);
    const kw96Json = await kw96Res.json();
    assert.equal(kw96Json.url, "https://bd-lv.kuwo.cn/hr/710003_24_96.flac");
    assert.equal(kw96Json.bitDepth, 24);
    assert.equal(kw96Json.sampleRate, 96000);

    // 5. Kuwo kxwa quality=hires encrypted Atmos response falls back cleanly to quality=flac (24/48).
    const kwFallbackId = encodeId({ s: "kw", i: "710001", d: 210 });
    const kwFallbackRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${kwFallbackId}?quality=hires`));
    assert.equal(kwFallbackRes.status, 200);
    const kwFallbackJson = await kwFallbackRes.json();
    assert.equal(kwFallbackJson.url, "https://bd-lv.kuwo.cn/hr/710001_24_48.flac");
    assert.equal(kwFallbackJson.bitDepth, 24);
    assert.equal(kwFallbackJson.sampleRate, 48000);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("Hi-Res audit hardening: corroboration/fine-rel guards, _cdKbps CD dedup, NetEase privilege/stub, Kuwo MINFO/mp3, and Kugou attr1=-1", async () => {
  resetSourceMetrics();

  // 1. Single-source outlier cut (120s, hiresRank=2) must NOT hijack corroborated studio cut (195s, hiresRank=0).
  const outlierGuard = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-195", d: 195 }), title: "Starlight", artist: "Demo Artist", duration: 195, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "k-195", d: 195 }), title: "Starlight", artist: "Demo Artist", duration: 195, format: "flac", _source: "kw", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kg", i: "c-120", d: 120 }), title: "Starlight", artist: "Demo Artist", duration: 120, format: "flac", _source: "kg", _tier: 2, _kbps: 3200, _cdKbps: 950, _hiresRank: 2 },
    ],
    { q: "starlight demo artist", title: "Starlight", artist: "Demo Artist", preferFastCd: false },
  );
  assert.equal(decodeId(outlierGuard[0].id).i, "g-195");
  assert.equal("_cdKbps" in outlierGuard[0], false);

  // 2. Exact-title collab (rel=96, hiresRank=0) must NOT lose to rel=80 substring variant (hiresRank=2) in Hi-Res mode.
  const fineRelGuard = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-canon", d: 210 }), title: "Starlight", artist: "Demo Artist, Guest", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kg", i: "c-variant", d: 210 }), title: "Starlight (Piano Cover)", artist: "Demo Artist", duration: 210, format: "flac", _source: "kg", _tier: 2, _kbps: 3200, _cdKbps: 950, _hiresRank: 2 },
    ],
    { q: "starlight demo artist", title: "Starlight", artist: "Demo Artist", preferFastCd: false },
  );
  assert.equal(decodeId(fineRelGuard[0].id).i, "g-canon");

  // 3. In CD mode (preferFastCd=true), canonical album row with hr (_kbps=3200, _cdKbps=910) must NOT be overwritten by a 950k compilation.
  const cdDedup = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "g-album-hr", d: 210 }), title: "Starlight", artist: "Demo Artist", album: "Original Album", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 3200, _cdKbps: 910, _hiresRank: 2 },
      { id: encodeId({ s: "gd", i: "g-comp-cd", d: 210 }), title: "Starlight", artist: "Demo Artist", album: "Hits Compilation", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
    ],
    { q: "starlight demo artist", title: "Starlight", artist: "Demo Artist", preferFastCd: true },
  );
  assert.equal(cdDedup.length, 1);
  assert.equal(decodeId(cdDedup[0].id).i, "g-album-hr");

  // 4. NetEase stub/privilege guards, Kuwo level:ff + size:0Mb + format:mp3 fallback, and Kugou attr1=-1 sentinel.
  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 210 });
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 3,
              songs: [
                {
                  id: 720001,
                  name: "Edge Audit",
                  ar: [{ name: "Demo Artist" }],
                  al: { name: "Stub HR" },
                  dt: 210000,
                  hr: { br: 0, sr: 44100, size: 0 },
                  sq: { br: 940000, sr: 44100 },
                  privilege: { maxBrLevel: "lossless", maxbr: 999000, st: 0 },
                },
                {
                  id: 720002,
                  name: "Edge Audit Blocked",
                  ar: [{ name: "Demo Artist" }],
                  al: { name: "Blocked Priv" },
                  dt: 210000,
                  hr: { br: 3200000, sr: 96000, size: 80000000 },
                  sq: { br: 1650000, sr: 44100 },
                  privilege: { maxBrLevel: "exhigh", maxbr: 320000, st: 0 },
                },
                {
                  id: 720003,
                  name: "Edge Audit 2444",
                  ar: [{ name: "Demo Artist" }],
                  al: { name: "Real SQ 24/44.1" },
                  dt: 210000,
                  hr: null,
                  sq: { br: 1650000, sr: 44100 },
                  privilege: { maxBrLevel: "lossless", maxbr: 999000, st: -100 },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        return new Response(
          "{'abslist':[{'DC_TARGETID':'721001','SONGNAME':'Edge Audit','ARTIST':'Demo Artist','ALBUM':'Zero HR','DURATION':'210','FORMATS':'HIRFLAC|ALFLAC','MINFO':'level:zp,bitrate:20000,format:flac,size:130.0Mb;level:ff,bitrate:2000,format:flac,size:24.0Mb','N_MINFO':'level:hr,bitrate:4000,format:flac,size:0Mb;level:ff,bitrate:2000,format:flac,size:24.0Mb'}]}",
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
                  hash: "ff0011223344556677889900aabbcc99",
                  sqhash: "sq0011223344556677889900aabbcc99",
                  sqfilesize: 24_000_000,
                  duration: 210,
                  songname: "Edge Audit",
                  singername: "Demo Artist",
                  album_name: "Sentinel",
                  trans_param: { qualitymap: { attr1: -1 } },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=721001&quality=hires")) {
        return new Response(
          JSON.stringify({ code: 200, format: "mp3", url: "https://yy.kxwa.top/lx/api/kwplay.php?mid=721001&q=mp3" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=721001&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 980, url: "https://bd-lv.kuwo.cn/edge/721001.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/edge/721001.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const edgeRes = await worker.fetch(
      new Request("https://example.workers.dev/search?q=edge+audit+demo+artist&quality=hires"),
    );
    assert.equal(edgeRes.status, 200);
    const edgeTracks = (await edgeRes.json()).tracks;
    assert.equal(edgeTracks.find((t) => decodeId(t.id).i === "720001")?.audioQuality, "LOSSLESS");
    assert.equal(edgeTracks.find((t) => decodeId(t.id).i === "720002")?.audioQuality, "LOSSLESS");
    assert.equal(edgeTracks.find((t) => decodeId(t.id).i === "720003")?.audioQuality, "HI_RES_LOSSLESS");
    assert.equal(edgeTracks.find((t) => decodeId(t.id).i === "721001")?.audioQuality, "LOSSLESS");
    assert.equal(edgeTracks.find((t) => decodeId(t.id).s === "kg")?.audioQuality, "LOSSLESS");

    const kwMp3Fallback = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "kw", i: "721001", d: 210 })}?quality=hires`),
    );
    assert.equal(kwMp3Fallback.status, 200);
    assert.equal((await kwMp3Fallback.json()).url, "https://bd-lv.kuwo.cn/edge/721001.flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("DJ compilation albums and single-entry duration outliers never outrank canonical studio cuts in CD mode", () => {
  resetSourceMetrics();

  // 1. X-Mix DJ compilation (319s, lower _cdKbps=992) must be penalized below canonical studio cut (250s, _cdKbps=1023).
  const xmixRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "247192233", d: 319 }), title: "The Monster", artist: "Eminem, Rihanna", album: "X-Mix Chartbusters 100", duration: 319, format: "flac", _source: "kw", _tier: 2, _kbps: 992, _cdKbps: 992, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "22845634", d: 250 }), title: "The Monster", artist: "Eminem, Rihanna", album: "The Monster", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 1023, _cdKbps: 1023, _hiresRank: 0 },
    ],
    { q: "the monster eminem", preferFastCd: true },
  );
  assert.equal(decodeId(xmixRanked[0].id).i, "22845634");

  // 2. Even without a DJ album tag, a lone 319s outlier (992 kbps) must not outrank a canonical 250s cut backed by multiple releases (1023/1027 kbps).
  const consensusRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "outlier-319", d: 319 }), title: "The Monster", artist: "Eminem, Rihanna", album: "Greatest Hits", duration: 319, format: "flac", _source: "kw", _tier: 2, _kbps: 992, _cdKbps: 992, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "canon-250-a", d: 250 }), title: "The Monster", artist: "Eminem, Rihanna", album: "The Monster", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 1023, _cdKbps: 1023, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "canon-250-b", d: 250 }), title: "The Monster (Explicit)", artist: "Eminem, Rihanna", album: "The Marshall Mathers LP2", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 1027, _cdKbps: 1027, _hiresRank: 0 },
    ],
    { q: "the monster eminem", preferFastCd: true },
  );
  assert.equal(decodeId(consensusRanked[0].id).i, "canon-250-a");
  // (Explicit) variant shares baseTitle & duration, so it attaches as a fallback on plain title.
  assert.deepEqual(
    (decodeId(consensusRanked[0].id).fb || []).map((f) => f.i),
    ["canon-250-b"],
  );

  // 3. Clean vs Explicit must not cross-pair as fallback, and higher rel (96) must beat lower rel (80) even with fewer entries.
  const relOverEntries = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "exact-1", d: 210 }), title: "Starlight", artist: "Demo Artist, Guest", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "gd", i: "var-a", d: 210 }), title: "Starlight Express", artist: "Demo Artist", album: "Album A", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "gd", i: "var-b", d: 210 }), title: "Starlight Express", artist: "Demo Artist", album: "Album B", duration: 210, format: "flac", _source: "gd", _tier: 2, _kbps: 940, _cdKbps: 940, _hiresRank: 0 },
    ],
    { q: "starlight demo artist", title: "Starlight", artist: "Demo Artist", preferFastCd: true },
  );
  assert.equal(decodeId(relOverEntries[0].id).i, "exact-1");

  const cleanVsExplicit = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "exp-1", d: 250 }), title: "The Monster (Explicit)", artist: "Eminem", duration: 250, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "cln-1", d: 250 }), title: "The Monster (Clean)", artist: "Eminem", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
    ],
    { q: "the monster eminem", title: "The Monster", artist: "Eminem", preferFastCd: true },
  );
  assert.equal(decodeId(cleanVsExplicit[0].id).fb, undefined);

  // 4. (2013 Remaster) studio track matches exact title and beats single-source 422s concert cut.
  const remasterRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "live-422", d: 422 }), title: "Hotel California", artist: "Eagles", album: "The Summit, Houston, 1976", duration: 422, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "gd", i: "studio-391", d: 391 }), title: "Hotel California (2013 Remaster)", artist: "Eagles", album: "Hotel California (2013 Remaster)", duration: 391, format: "flac", _source: "gd", _tier: 2, _kbps: 980, _cdKbps: 980, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "kw-391", d: 391 }), title: "Hotel California", artist: "Eagles", album: "Hotel California", duration: 391, format: "flac", _source: "kw", _tier: 2, _kbps: 980, _cdKbps: 980, _hiresRank: 0 },
    ],
    { q: "hotel california eagles", title: "Hotel California", artist: "Eagles", preferFastCd: true },
  );
  assert.equal(decodeId(remasterRanked[0].id).i, "studio-391");

  // 5. Cross-field seam must NOT trigger club mix penalty on title="In Da Club" + album="Mix 2003", while DJ版 & Ru's Piano are penalized.
  const seamScore = relevanceScore(
    { title: "In Da Club", artist: "50 Cent", album: "Mix 2003" },
    "In Da Club",
    "50 Cent",
    "in da club 50 cent",
  );
  assert.equal(seamScore, 100);
  assert.ok(
    relevanceScore({ title: "APT. (DJ版)", artist: "ROSÉ, Bruno Mars", album: "" }, "APT.", "ROSÉ, Bruno Mars", "apt") <
      relevanceScore({ title: "APT.", artist: "ROSÉ, Bruno Mars", album: "rosie" }, "APT.", "ROSÉ, Bruno Mars", "apt"),
  );
  assert.ok(
    relevanceScore({ title: "KICK BACK (Kenshi Yonezu)", artist: "Ru's Piano", album: "Anime Piano" }, "", "", "KICK BACK Kenshi Yonezu") < 70,
  );
  // Explicitly requested artist containing "Piano" must NOT be penalized.
  assert.equal(
    relevanceScore({ title: "A Thousand Years", artist: "The Piano Guys", album: "The Piano Guys" }, "A Thousand Years", "The Piano Guys", "A Thousand Years"),
    100,
  );

  // 6. Songs with "Clean" in the real title ("So Fresh, So Clean (Explicit)") must still attach cross-source fallbacks.
  const titleWithClean = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "outkast-gd", d: 240 }), title: "So Fresh, So Clean (Explicit)", artist: "OutKast", duration: 240, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "outkast-kw", d: 240 }), title: "So Fresh, So Clean (Explicit)", artist: "OutKast", duration: 240, format: "flac", _source: "kw", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
    ],
    { q: "so fresh so clean outkast", title: "So Fresh, So Clean", artist: "OutKast", preferFastCd: true },
  );
  assert.deepEqual(
    (decodeId(titleWithClean[0].id).fb || []).map((f) => f.i),
    ["outkast-kw"],
  );

  // 7. Penalized exact-title X-Mix track must NOT steal fallback slot from clean studio remaster, and unrequested (Clean)/(Radio Edit) stay below plain cut.
  const fbCleanFirst = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "hc-gd", d: 391 }), title: "Hotel California", artist: "Eagles", album: "Hotel California", duration: 391, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "hc-kw-xmix", d: 391 }), title: "Hotel California", artist: "Eagles", album: "X-Mix Classics", duration: 391, format: "flac", _source: "kw", _tier: 2, _kbps: 940, _cdKbps: 940, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "hc-kw-remaster", d: 391 }), title: "Hotel California (2013 Remaster)", artist: "Eagles", album: "Hotel California", duration: 391, format: "flac", _source: "kw", _tier: 2, _kbps: 980, _cdKbps: 980, _hiresRank: 0 },
    ],
    { q: "hotel california eagles", title: "Hotel California", artist: "Eagles", preferFastCd: true },
  );
  assert.deepEqual(
    (decodeId(fbCleanFirst[0].id).fb || []).map((f) => f.i),
    ["hc-kw-remaster"],
  );

  const cleanBelowPlain = rankAndFilterTracks(
    [
      { id: encodeId({ s: "kw", i: "tm-clean", d: 250 }), title: "The Monster (Clean)", artist: "Eminem, Rihanna", album: "The Monster", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "tm-plain", d: 250 }), title: "The Monster", artist: "Eminem, Rihanna", album: "The Monster", duration: 250, format: "flac", _source: "kw", _tier: 2, _kbps: 1023, _cdKbps: 1023, _hiresRank: 0 },
    ],
    { q: "the monster eminem", title: "The Monster", artist: "Eminem, Rihanna", preferFastCd: true },
  );
  assert.equal(decodeId(cleanBelowPlain[0].id).i, "tm-plain");

  // 8. THE FIRST TAKE, *pella (Mochapella), and Lo-Fi cover artists are penalized and excluded from clean fallbacks.
  const firstTakeRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "ft-1", d: 170 }), title: "Bling-Bang-Bang-Born (From THE FIRST TAKE)", artist: "Creepy Nuts", duration: 170, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "gd", i: "studio-1", d: 168 }), title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts", duration: 168, format: "flac", _source: "gd", _tier: 2, _kbps: 1020, _cdKbps: 1020, _hiresRank: 0 },
    ],
    { q: "bling bang bang born creepy nuts", title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts", preferFastCd: true },
  );
  assert.equal(decodeId(firstTakeRanked[0].id).i, "studio-1");
  assert.equal(decodeId(firstTakeRanked[0].id).fb, undefined);

  const pellaRanked = rankAndFilterTracks(
    [
      { id: encodeId({ s: "gd", i: "esp-gd", d: 175 }), title: "Espresso", artist: "Sabrina Carpenter", duration: 175, format: "flac", _source: "gd", _tier: 2, _kbps: 950, _cdKbps: 950, _hiresRank: 0 },
      { id: encodeId({ s: "kg", i: "esp-pella", d: 175 }), title: "Espresso (Mochapella Version|Explicit)", artist: "Sabrina Carpenter", duration: 175, format: "flac", _source: "kg", _tier: 2, _kbps: 920, _cdKbps: 920, _hiresRank: 0 },
      { id: encodeId({ s: "kw", i: "esp-kw", d: 175 }), title: "Espresso (Explicit)", artist: "Sabrina Carpenter", duration: 175, format: "flac", _source: "kw", _tier: 2, _kbps: 1000, _cdKbps: 1000, _hiresRank: 0 },
    ],
    { q: "espresso sabrina carpenter", title: "Espresso", artist: "Sabrina Carpenter", preferFastCd: true },
  );
  assert.deepEqual(
    (decodeId(pellaRanked[0].id).fb || []).map((f) => f.i),
    ["esp-kw"],
  );
  assert.ok(
    relevanceScore({ title: "Gurenge", artist: "Lofi Fruits Music, Lisa", album: "Anime Lofi" }, "Gurenge", "LiSA", "gurenge lisa") < 70,
  );
});

