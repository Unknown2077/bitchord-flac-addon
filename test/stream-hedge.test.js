import test from "node:test";
import assert from "node:assert/strict";
import worker, { encodeId, recordMirrorResult, resetMirrorMetrics, resetSourceMetrics } from "../src/index.js";
import { buildFlacHeader } from "./helpers.js";

test("hedged cross-source /stream failover aborts losing branch, honors STREAM_HEDGE_DELAY_MS=0, and supports Kugou backup mirror", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 200 });
    let primaryAborted = false;
    let kwHits = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      // Primary source (gd) stalls for 500ms on every mirror; honor AbortSignal.
      if (u.includes("songmid=slow-primary") || u.includes("id=slow-primary")) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          init?.signal?.addEventListener(
            "abort",
            () => {
              primaryAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(null, { status: 404 });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=no-hedge-primary")) {
        await new Promise((r) => setTimeout(r, 120));
        return new Response(
          JSON.stringify({ code: 200, url: "https://m801.music.126.net/no-hedge.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m801.music.126.net/no-hedge.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      // Fallback source (kw) answers immediately with verified 16-bit FLAC.
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=fast-hedge-kw")) {
        kwHits += 1;
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kuwo.cn/fast-hedge.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kuwo.cn/fast-hedge.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      // Kugou primary fails 503, optional KUGOU_BACKUP_KXWA_BASE succeeds.
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=kg-backup-hash")) {
        return new Response("down", { status: 503 });
      }
      if (u.includes("backup-kg.example.com/?source=kg&songmid=kg-backup-hash")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn.kugou.com/backup-ok.flac", br: 960 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kugou.com/backup-ok.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const hedgedId = encodeId({
      s: "gd",
      i: "slow-primary",
      d: 200,
      fb: [{ s: "kw", i: "fast-hedge-kw", d: 200 }],
    });
    const t0 = Date.now();
    const pending = [];
    const res = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${hedgedId}?quality=lossless`),
      { STREAM_HEDGE_DELAY_MS: "60" },
      { waitUntil: (p) => pending.push(p) },
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.url, "https://cdn.kuwo.cn/fast-hedge.flac");
    assert.ok(elapsed < 450, `Expected hedged fallback to beat 500ms primary stall, took ${elapsed}ms`);
    await Promise.allSettled(pending);
    assert.equal(primaryAborted, true, "Expected losing hedged primary source to be aborted");

    // STREAM_HEDGE_DELAY_MS="0" disables hedging cleanly (never triggers fallback while primary succeeds).
    const kwBefore = kwHits;
    const noHedgeId = encodeId({
      s: "gd",
      i: "no-hedge-primary",
      d: 200,
      fb: [{ s: "kw", i: "fast-hedge-kw", d: 200 }],
    });
    const noHedgeRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${noHedgeId}?quality=lossless`),
      { STREAM_HEDGE_DELAY_MS: "0" },
    );
    assert.equal(noHedgeRes.status, 200);
    assert.equal((await noHedgeRes.json()).url, "https://m801.music.126.net/no-hedge.flac");
    assert.equal(kwHits, kwBefore);

    // Optional KUGOU_BACKUP_KXWA_BASE recovers when primary kxwa returns 503.
    const kgId = encodeId({ s: "kg", i: "kg-backup-hash", d: 200 });
    const kgRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kgId}?quality=lossless`),
      { KUGOU_BACKUP_KXWA_BASE: "https://backup-kg.example.com" },
    );
    assert.equal(kgRes.status, 200);
    assert.equal((await kgRes.json()).url, "https://cdn.kugou.com/backup-ok.flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("Default yy1.zddyr.top (kg/kw) and music.haitangw.cc (kw) backup mirrors recover when primary mirrors fail", async () => {
  resetSourceMetrics();
  resetMirrorMetrics();
  const origFetch = globalThis.fetch;
  const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 200 });
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) return new Response("down", { status: 503 });
      if (u.includes("musicapi.haitangw.net")) return new Response("down", { status: 503 });
      if (u.includes("yy1.zddyr.top/lx/api/?source=kg&songmid=kg-zddyr-1&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, url: "http://fsandroid.tx.kugou.com/zddyr-kg.flac", br: 980 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://fsandroid.tx.kugou.com/zddyr-kg.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      if (u.includes("yy1.zddyr.top/lx/api/?source=kw&songmid=kw-zddyr-1&quality=flac")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://yy1.zddyr.top/kwplay.php?id=kw-zddyr-1", br: 950 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://yy1.zddyr.top/kwplay.php?id=kw-zddyr-1") {
        return new Response(null, { status: 302, headers: { location: "https://car-lv.kuwo.cn/zddyr-kw.flac" } });
      }
      if (u === "https://car-lv.kuwo.cn/zddyr-kw.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      if (u.includes("yy1.zddyr.top/lx/api/?source=kw&songmid=kw-htcc-1")) {
        return new Response("down", { status: 503 });
      }
      if (u.includes("music.haitangw.cc/music/kw.php?id=kw-htcc-1")) {
        return new Response(
          JSON.stringify({ code: 200, data: { url: "https://car-lv.kuwo.cn/htcc-kw.flac", br: 950 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://car-lv.kuwo.cn/htcc-kw.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const kgRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "kg", i: "kg-zddyr-1", d: 200 })}?quality=hires`),
    );
    assert.equal(kgRes.status, 200);
    assert.equal((await kgRes.json()).url, "https://fsandroid.tx.kugou.com/zddyr-kg.flac");

    const kwZddyrRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "kw", i: "kw-zddyr-1", d: 200 })}?quality=hires`),
    );
    assert.equal(kwZddyrRes.status, 200);
    assert.equal((await kwZddyrRes.json()).url, "https://car-lv.kuwo.cn/zddyr-kw.flac");

    const kwHtccRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "kw", i: "kw-htcc-1", d: 200 })}?quality=lossless`),
    );
    assert.equal(kwHtccRes.status, 200);
    assert.equal((await kwHtccRes.json()).url, "https://car-lv.kuwo.cn/htcc-kw.flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
    resetMirrorMetrics();
  }
});

test("Hi-Res stream hedge does not let fast 16-bit fallback abort slow 24-bit primary, and Kuwo hires gives kxwa headroom before haitangw", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const flac16 = buildFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 200 });
    const flac24 = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 200 });
    let kwChain3Hits = 0;
    let haitangwHits = 0;

    globalThis.fetch = async (url, init) => {
      const u = String(url);
      // 1. Primary kg 24/96 takes 180ms (past 60ms hedge), fallback gd 16/44.1 responds immediately -> kg 24/96 must still win!
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=kg-slow-24bit&quality=hires")) {
        await new Promise((r) => setTimeout(r, 180));
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 3200, url: "https://cdn.kugou.com/slow-24-96.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kugou.com/slow-24-96.flac") {
        return new Response(flac24, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/80000000" },
        });
      }
      if (u.includes("yy.kxwa.top/lx/api/?source=wy&songmid=gd-fast-16bit")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://m801.music.126.net/fast-16.flac", br: 960 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://m801.music.126.net/fast-16.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      // 2. Primary kg stalls 150ms then 404s; held 16-bit fallback gd wins cleanly without hitting chain[2] (kw).
      if (u.includes("yy.kxwa.top/lx/api/?source=kg&songmid=kg-slow-404")) {
        await new Promise((r) => setTimeout(r, 150));
        return new Response(null, { status: 404 });
      }
      if (u.includes("songmid=kw-chain-3")) {
        kwChain3Hits += 1;
        return new Response(null, { status: 404 });
      }
      // 3. Kuwo hires: kxwa takes 600ms (>450ms CD hedge) and returns 24/96; haitangw must NOT abort it at 450ms!
      if (u.includes("yy.kxwa.top/lx/api/?source=kw&songmid=kw-hr-600ms&quality=hires")) {
        await new Promise((r) => setTimeout(r, 600));
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 3200, url: "https://bd-lv.kuwo.cn/kw-24-96.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://bd-lv.kuwo.cn/kw-24-96.flac") {
        return new Response(flac24, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/80000000" },
        });
      }
      if (u.includes("musicapi.haitangw.net/music/kw.php") && u.includes("id=kw-hr-600ms")) {
        haitangwHits += 1;
        return new Response(
          JSON.stringify({ code: 200, data: { url: "https://car-lv.kuwo.cn/haitangw-16.flac", br: 980 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://car-lv.kuwo.cn/haitangw-16.flac") {
        return new Response(flac16, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/24000000" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const hrHedgeId = encodeId({
      s: "kg",
      i: "kg-slow-24bit",
      d: 200,
      fb: [{ s: "gd", i: "gd-fast-16bit", d: 200 }],
    });
    const hrHedgeRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${hrHedgeId}?quality=hires`),
      { STREAM_HEDGE_DELAY_MS: "60" },
    );
    assert.equal(hrHedgeRes.status, 200);
    const hrHedgeJson = await hrHedgeRes.json();
    assert.equal(hrHedgeJson.url, "https://cdn.kugou.com/slow-24-96.flac");
    assert.equal(hrHedgeJson.bitDepth, 24);
    assert.equal(hrHedgeJson.sampleRate, 96000);

    const hrFallbackId = encodeId({
      s: "kg",
      i: "kg-slow-404",
      d: 200,
      fb: [
        { s: "gd", i: "gd-fast-16bit", d: 200 },
        { s: "kw", i: "kw-chain-3", d: 200 },
      ],
    });
    const hrFallbackRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${hrFallbackId}?quality=hires`),
      { STREAM_HEDGE_DELAY_MS: "60" },
    );
    assert.equal(hrFallbackRes.status, 200);
    assert.equal((await hrFallbackRes.json()).url, "https://m801.music.126.net/fast-16.flac");
    assert.equal(kwChain3Hits, 0);

    // Even after a slow kxwa hit makes haitangw faster in mirror stats, Hi-Res mode pins healthy kxwa first;
    // when kxwa enters cooldown, pinned turns off and haitangw serves immediately.
    recordMirrorResult("kw", "kxwa", 2400, true, 200);
    recordMirrorResult("kw", "haitangw", 250, true, 200);
    const kwHeadroomId = encodeId({ s: "kw", i: "kw-hr-600ms", d: 200 });
    const kwHeadroomRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kwHeadroomId}?quality=hires`),
    );
    assert.equal(kwHeadroomRes.status, 200);
    const kwHeadroomJson = await kwHeadroomRes.json();
    assert.equal(kwHeadroomJson.url, "https://bd-lv.kuwo.cn/kw-24-96.flac");
    assert.equal(kwHeadroomJson.bitDepth, 24);
    assert.equal(kwHeadroomJson.sampleRate, 96000);
    assert.equal(haitangwHits, 0);

    recordMirrorResult("kw", "kxwa", 200, false, 404, { endpointBroken: true });
    const kwCooldownId = encodeId({ s: "kw", i: "kw-hr-600ms-cool", d: 200 });
    const prevOrig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("id=kw-hr-600ms-cool")) {
        haitangwHits += 1;
        return new Response(
          JSON.stringify({ code: 200, data: { url: "https://car-lv.kuwo.cn/haitangw-16.flac", br: 980 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return prevOrig(url, init);
    };
    const kwCoolRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${kwCooldownId}?quality=hires`),
    );
    assert.equal(kwCoolRes.status, 200);
    assert.equal((await kwCoolRes.json()).url, "https://car-lv.kuwo.cn/haitangw-16.flac");
    assert.equal(haitangwHits, 1);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});
