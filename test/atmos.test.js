import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  encodeId,
  parseAtmosMode,
  parseMp4DolbyAtmos,
  resetSourceMetrics,
} from "../src/index.js";
import { getL1, setL1 } from "../src/cache.js";
import { buildFlacHeader } from "./helpers.js";

function writeU32BE(buf, offset, value) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function buildDolbyAtmosMp4({
  durationSec = 200,
  timescale = 1000,
  dec3Payload = [0x18, 0x00, 0x20, 0x0f, 0x00, 0x01, 0x10],
  fourcc = "ec-3",
} = {}) {
  const ftyp = new Uint8Array(24);
  writeU32BE(ftyp, 0, 24);
  ftyp.set(new TextEncoder().encode("ftypmp42\x00\x00\x00\x01mp42dby1"), 4);

  const mvhd = new Uint8Array(32);
  writeU32BE(mvhd, 0, 32);
  mvhd.set(new TextEncoder().encode("mvhd"), 4);
  mvhd[8] = 0; // version 0
  writeU32BE(mvhd, 20, timescale);
  writeU32BE(mvhd, 24, durationSec * timescale);

  const dec3Size = 8 + dec3Payload.length;
  const dec3 = new Uint8Array(dec3Size);
  writeU32BE(dec3, 0, dec3Size);
  dec3.set(new TextEncoder().encode("dec3"), 4);
  dec3.set(dec3Payload, 8);

  const sample = new Uint8Array(12 + dec3.length);
  writeU32BE(sample, 0, sample.length);
  sample.set(new TextEncoder().encode(fourcc), 4);
  sample.set(dec3, 12);

  const out = new Uint8Array(ftyp.length + mvhd.length + sample.length);
  out.set(ftyp, 0);
  out.set(mvhd, ftyp.length);
  out.set(sample, ftyp.length + mvhd.length);
  return out;
}

test("parseAtmosMode and parseMp4DolbyAtmos validate JOC Atmos and reject plain E-AC-3 and Audio Vivid", () => {
  assert.equal(parseAtmosMode("auto"), true);
  assert.equal(parseAtmosMode("1"), true);
  assert.equal(parseAtmosMode("true"), true);
  assert.equal(parseAtmosMode(""), false);
  assert.equal(parseAtmosMode(null), false);
  assert.equal(parseAtmosMode("0"), false);
  assert.equal(parseAtmosMode("off"), false);

  // Real NetEase dec3 payload (768 kbps, 48 kHz, 5.1 bed, JOC flag=1, complexity=16).
  const validAtmos = buildDolbyAtmosMp4({ durationSec: 200 });
  const parsed = parseMp4DolbyAtmos(validAtmos, 19_200_000, 200);
  assert.equal(parsed?.codec, "eac3-joc");
  assert.equal(parsed?.container, "mp4");
  assert.equal(parsed?.mimeType, "audio/mp4");
  assert.equal(parsed?.audioMode, "DOLBY_ATMOS");
  assert.deepEqual(parsed?.audioModes, ["DOLBY_ATMOS"]);
  assert.equal(parsed?.sampleRate, 48000);
  assert.equal(parsed?.bitrate, 768);
  assert.equal(parsed?.durationSec, 200);
  assert.equal(parsed?.isLossless, false);

  // Plain E-AC-3 5.1 without JOC extension byte (box size 13) must be rejected.
  const plainEac3 = buildDolbyAtmosMp4({ dec3Payload: [0x18, 0x00, 0x20, 0x0f, 0x00] });
  assert.equal(parseMp4DolbyAtmos(plainEac3), null);

  // E-AC-3 with JOC flag bit cleared (0x00) must be rejected.
  const noJocFlag = buildDolbyAtmosMp4({ dec3Payload: [0x18, 0x00, 0x20, 0x0f, 0x00, 0x00, 0x00] });
  assert.equal(parseMp4DolbyAtmos(noJocFlag), null);

  // Audio Vivid (av3a) must be rejected even inside MP4.
  const audioVivid = buildDolbyAtmosMp4({ fourcc: "av3a" });
  assert.equal(parseMp4DolbyAtmos(audioVivid), null);

  // Wrong bsid (non-16) or zero JOC complexity_index_type_a must be rejected.
  const badBsid = buildDolbyAtmosMp4({ dec3Payload: [0x18, 0x00, 0x10, 0x0f, 0x00, 0x01, 0x10] });
  assert.equal(parseMp4DolbyAtmos(badBsid), null);
  const zeroComplexity = buildDolbyAtmosMp4({ dec3Payload: [0x18, 0x00, 0x20, 0x0f, 0x00, 0x01, 0x00] });
  assert.equal(parseMp4DolbyAtmos(zeroComplexity), null);

  // Unknown-duration ISO sentinel (0xffffffff) in mvhd must be ignored rather than returning 4294967s.
  const unknownDurMp4 = buildDolbyAtmosMp4({ durationSec: 200 });
  writeU32BE(unknownDurMp4, 24 + 24, 0xffffffff);
  const parsedUnknownDur = parseMp4DolbyAtmos(unknownDurMp4, 19_200_000, 200);
  assert.equal(parsedUnknownDur?.codec, "eac3-joc");
  assert.equal(parsedUnknownDur?.durationSec, undefined);
});

test("Dolby Atmos (?atmos=auto): wins over stereo FLAC via fb gd ref, aborts stereo, guards Audio Vivid / strict / preview, and refreshes expired URL", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    const atmosMp4 = buildDolbyAtmosMp4({ durationSec: 200 });
    const atmos30s = buildDolbyAtmosMp4({ durationSec: 30 });
    const flac24 = buildFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 200 });

    let dolbyCalls = 0;
    let vividProbeCalls = 0;
    let stereoAborted = false;
    let expiredRefreshCount = 0;

    globalThis.fetch = async (url, init) => {
      const u = String(url);

      // 1. Atmos track (gd in fb behind kg primary)
      if (u.includes("api.bileizhen.top/api/netease?id=atmos-win-1&level=dolby")) {
        dolbyCalls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://m801.music.126.net/jdymusic/atmos-win-1.mp4" },
        });
      }
      if (u === "https://m801.music.126.net/jdymusic/atmos-win-1.mp4") {
        return new Response(atmosMp4, {
          status: 206,
          headers: { "content-type": "audio/mpeg; charset=UTF-8", "content-range": `bytes 0-${atmosMp4.length - 1}/19200000` },
        });
      }
      if (u.includes("source=kg&songmid=kg-atmos-primary") || u.includes("source=kg&songmid=kg-atmos-abort")) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 250);
          init?.signal?.addEventListener(
            "abort",
            () => {
              stereoAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 3200, url: "https://cdn.kugou.com/kg-24-96.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://cdn.kugou.com/kg-24-96.flac") {
        return new Response(flac24, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-25/80000000" },
        });
      }

      // 2. Audio Vivid track (no NetEase Atmos master -> /jd-audio-vivid/ rejected without CDN probe & cached as miss)
      if (u.includes("api.bileizhen.top/api/netease?id=vivid-miss-2&level=dolby")) {
        dolbyCalls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://m701.music.126.net/jd-audio-vivid/obj/vivid.mp4" },
        });
      }
      if (u.includes("jd-audio-vivid")) {
        vividProbeCalls += 1;
        return new Response(null, { status: 200 });
      }
      if (u.includes("source=kg&songmid=kg-vivid-fallback")) {
        return new Response(
          JSON.stringify({ code: 200, format: "flac", br: 3200, url: "https://cdn.kugou.com/kg-24-96.flac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // 3. 30s Atmos preview duration mismatch -> falls back cleanly to stereo FLAC
      if (u.includes("api.bileizhen.top/api/netease?id=atmos-preview-3&level=dolby")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://m801.music.126.net/jdymusic/preview30s.mp4" },
        });
      }
      if (u === "https://m801.music.126.net/jdymusic/preview30s.mp4") {
        return new Response(atmos30s, {
          status: 206,
          headers: { "content-type": "audio/mpeg", "content-range": `bytes 0-${atmos30s.length - 1}/2880000` },
        });
      }

      // 4. Cached Atmos URL expires (403) -> refreshes fresh bileizhen URL cleanly
      if (u.includes("api.bileizhen.top/api/netease?id=atmos-expire-4&level=dolby")) {
        expiredRefreshCount += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://m801.music.126.net/jdymusic/fresh-ok.mp4" },
        });
      }
      if (u === "https://m801.music.126.net/jdymusic/stale-403.mp4") {
        return new Response("Forbidden", { status: 403 });
      }
      if (u === "https://m801.music.126.net/jdymusic/fresh-ok.mp4") {
        return new Response(atmosMp4, {
          status: 206,
          headers: { "content-type": "audio/mpeg", "content-range": `bytes 0-${atmosMp4.length - 1}/19200000` },
        });
      }

      if (u.includes("api.bileizhen.top/api/netease")) {
        return new Response(JSON.stringify({ success: false, message: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const atmosTrackId = encodeId({
      s: "kg",
      i: "kg-atmos-primary",
      d: 200,
      fb: [{ s: "gd", i: "atmos-win-1", d: 200 }],
    });

    // A. Without ?atmos=auto: never hits bileizhen?level=dolby, serves stereo 24/96 FLAC.
    const stereoRes = await worker.fetch(new Request(`https://example.workers.dev/stream/${atmosTrackId}?quality=hires`));
    assert.equal(stereoRes.status, 200);
    const stereoJson = await stereoRes.json();
    assert.equal(stereoJson.codec, "flac");
    assert.equal(stereoJson.audioMode, "STEREO");
    assert.equal(dolbyCalls, 0);

    // B. With ?quality=strict&atmos=auto: Strict FLAC Only stays stereo FLAC and never hits level=dolby.
    const strictRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${atmosTrackId}?quality=strict&atmos=auto`),
    );
    assert.equal(strictRes.status, 200);
    assert.equal((await strictRes.json()).codec, "flac");
    assert.equal(dolbyCalls, 0);

    // C. With ?quality=auto&tier=HI_RES_LOSSLESS&atmos=auto: Atmos wins via fb gd ref & aborts in-flight stereo kg!
    const atmosAbortId = encodeId({
      s: "kg",
      i: "kg-atmos-abort",
      d: 200,
      fb: [{ s: "gd", i: "atmos-win-1", d: 200 }],
    });
    const pending = [];
    const atmosRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${atmosAbortId}?quality=auto&tier=HI_RES_LOSSLESS&atmos=auto`),
      {},
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.allSettled(pending);
    assert.equal(atmosRes.status, 200);
    const atmosJson = await atmosRes.json();
    assert.equal(atmosJson.url, "https://m801.music.126.net/jdymusic/atmos-win-1.mp4");
    assert.equal(atmosJson.codec, "eac3-joc");
    assert.equal(atmosJson.container, "mp4");
    assert.equal(atmosJson.mimeType, "audio/mp4");
    assert.equal(atmosJson.audioMode, "DOLBY_ATMOS");
    assert.deepEqual(atmosJson.audioModes, ["DOLBY_ATMOS"]);
    assert.equal(atmosJson.isLossless, false);
    assert.equal(atmosJson.quality, "Dolby Atmos");
    assert.equal(atmosJson.sampleRate, 48000);
    assert.equal(atmosJson.bitrate, 768000);
    assert.equal(stereoAborted, true);

    // D. Audio Vivid (/jd-audio-vivid/) rejected with 0 CDN probes, falls back to stereo FLAC, and caches miss on replay.
    const vividId = encodeId({
      s: "kg",
      i: "kg-vivid-fallback",
      d: 200,
      fb: [{ s: "gd", i: "vivid-miss-2", d: 200 }],
    });
    const beforeVivid = dolbyCalls;
    const vividRes1 = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${vividId}?quality=hires&atmos=auto`),
    );
    assert.equal(vividRes1.status, 200);
    assert.equal((await vividRes1.json()).codec, "flac");
    assert.equal(vividProbeCalls, 0);
    assert.equal(dolbyCalls, beforeVivid + 1);

    const vividRes2 = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${vividId}?quality=hires&atmos=auto`),
    );
    assert.equal(vividRes2.status, 200);
    assert.equal((await vividRes2.json()).codec, "flac");
    assert.equal(dolbyCalls, beforeVivid + 1, "Expected cached Dolby miss to skip bileizhen on replay");

    // E. 30s Atmos preview fails duration check and falls back to stereo FLAC.
    const previewId = encodeId({
      s: "kg",
      i: "kg-vivid-fallback",
      d: 200,
      fb: [{ s: "gd", i: "atmos-preview-3", d: 200 }],
    });
    const previewRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${previewId}?quality=hires&atmos=auto`),
    );
    assert.equal(previewRes.status, 200);
    assert.equal((await previewRes.json()).codec, "flac");

    // F. Expired cached Dolby Atmos URL (403) evicts cache and refreshes cleanly; if bileizhen returns the SAME 403 URL, cache stays evicted (not re-poisoned).
    const expireId = encodeId({ s: "gd", i: "atmos-expire-4", d: 200 });
    setL1("dolby:gd:v1:atmos-expire-4", { url: "https://m801.music.126.net/jdymusic/stale-403.mp4", _mirror: "bileizhen" }, 60_000);
    const expPending = [];
    const exp2 = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${expireId}?atmos=auto`),
      {},
      { waitUntil: (p) => expPending.push(p) },
    );
    await Promise.allSettled(expPending);
    assert.equal(exp2.status, 200);
    assert.equal((await exp2.json()).url, "https://m801.music.126.net/jdymusic/fresh-ok.mp4");
    assert.equal(expiredRefreshCount, 1);

    // G. moov-at-tail Dolby Atmos MP4 succeeds via 32KB tail probe; stereo av3a MP4 is rejected immediately as mp4_lossy with 0 tail probes.
    resetSourceMetrics();
    let av3aTailCalls = 0;
    const ftypOnlyHead = new Uint8Array(64);
    writeU32BE(ftypOnlyHead, 0, 24);
    ftypOnlyHead.set(new TextEncoder().encode("ftypmp42\x00\x00\x00\x01mp42dby1"), 4);
    const tailMoovAtmos = buildDolbyAtmosMp4({ durationSec: 200 }).subarray(24);
    const stereoAv3a = buildDolbyAtmosMp4({ durationSec: 200, fourcc: "av3a" });
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("api.bileizhen.top/api/netease?id=atmos-tail-5&level=dolby")) {
        return new Response(null, { status: 302, headers: { location: "https://m801.music.126.net/jdymusic/tail-atmos.mp4" } });
      }
      if (u === "https://m801.music.126.net/jdymusic/tail-atmos.mp4") {
        const range = String(opts?.headers?.range || "");
        if (range.startsWith("bytes=0-")) {
          return new Response(ftypOnlyHead, {
            status: 206,
            headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-63/19200000" },
          });
        }
        return new Response(tailMoovAtmos, {
          status: 206,
          headers: { "content-type": "audio/mpeg", "content-range": `bytes 19167232-19199999/19200000` },
        });
      }
      if (u.includes("api.bileizhen.top/api/netease?id=atmos-same403-6&level=dolby")) {
        return new Response(null, { status: 302, headers: { location: "https://m801.music.126.net/jdymusic/same-403.mp4" } });
      }
      if (u === "https://m801.music.126.net/jdymusic/same-403.mp4") {
        return new Response("Forbidden", { status: 403 });
      }
      if (u === "https://cdn.example/stereo-av3a.mp4") {
        if (!String(opts?.headers?.range || "").startsWith("bytes=0-")) av3aTailCalls += 1;
        return new Response(stereoAv3a, {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": `bytes 0-${stereoAv3a.length - 1}/12000000` },
        });
      }
      if (u.includes("api.bileizhen.top/api/netease")) {
        return new Response(JSON.stringify({ success: false, message: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const tailRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "gd", i: "atmos-tail-5", d: 200 })}?atmos=auto`),
    );
    assert.equal(tailRes.status, 200);
    assert.equal((await tailRes.json()).codec, "eac3-joc");

    resetSourceMetrics();
    setL1("dolby:gd:v1:atmos-same403-6", { url: "https://m801.music.126.net/jdymusic/same-403.mp4", _mirror: "bileizhen" }, 60_000);
    await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeId({ s: "gd", i: "atmos-same403-6", d: 200 })}?atmos=auto`),
    );
    assert.equal(getL1("dolby:gd:v1:atmos-same403-6"), undefined);

    const { probeMedia } = await import("../src/index.js");
    const av3aProbe = await probeMedia("https://cdn.example/stereo-av3a.mp4", { durationSec: 200 });
    assert.equal(av3aProbe.status, "mp4_lossy");
    assert.equal(av3aTailCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});
