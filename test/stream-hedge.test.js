import test from "node:test";
import assert from "node:assert/strict";
import worker, { encodeId, resetSourceMetrics } from "../src/index.js";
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
