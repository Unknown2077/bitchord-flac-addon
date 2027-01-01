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
import { extractCatalogCjkBridge } from "../src/bridge.js";
import { buildFlacHeader } from "./helpers.js";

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

    // E2E q-only client: metadata bridge runs first and Kuwo's #1 hit rescues when iTunes JP returns 403/rate-limited!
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
    assert.equal(itunesHitOnKuwoBridge, true);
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

test("extractCatalogCjkBridge and iTunes JP bridge reject artist-discography dumps and non-#1 skips", async () => {
  resetSourceMetrics();

  // Kugou-style artist-only popularity dump must never become a bridge candidate.
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "群青", artist: "YOASOBI", duration: 248, _source: "kg" },
        { title: "夜に駆ける", artist: "YOASOBI", duration: 261, _source: "kg" },
        { title: "たぶん", artist: "YOASOBI", duration: 258, _source: "kg" },
        { title: "アイドル", artist: "YOASOBI", duration: 213, _source: "kg" },
      ],
      "Yoru ni Kakeru YOASOBI",
    ),
    null,
  );
  // Mixed CJK+Latin artist dump must also be rejected, while a single English sibling stays allowed.
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "群青", artist: "YOASOBI", duration: 248, _source: "kg" },
        { title: "UNDEAD", artist: "YOASOBI", duration: 183, _source: "kg" },
        { title: "IDOL", artist: "YOASOBI", duration: 213, _source: "kg" },
      ],
      "Yoru ni Kakeru YOASOBI",
    ),
    null,
  );
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "夜に駆ける", artist: "YOASOBI", duration: 261, _source: "kg" },
        { title: "Into The Night", artist: "YOASOBI", duration: 262, _source: "kg" },
      ],
      "Yoru ni Kakeru YOASOBI",
    )?.cjk,
    "夜に駆ける",
  );

  // Non-#1 pure-CJK hits by the same artist must not be picked past earlier unrelated tracks.
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "Brave Shine", artist: "Aimer", duration: 234, _source: "kg" },
        { title: "カタオモイ", artist: "Aimer", duration: 207, _source: "kg" },
      ],
      "Zankyou Sanka Aimer",
    ),
    null,
  );
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "すずめ (feat.十明)", artist: "RADWIMPS", duration: 238, _source: "kg" },
        { title: "東京上空", artist: "RADWIMPS", duration: 254, _source: "kg" },
      ],
      "Suzume RADWIMPS",
    ),
    null,
  );

  // Genuine #1 single-song hits (including same-song penalty variants and repeated #1 rows) stay valid.
  assert.deepEqual(
    extractCatalogCjkBridge(
      [
        { title: "エコーテーマ", artist: "Demo Synth", duration: 226, _source: "kw" },
        { title: "エコーテーマ (Off Vocal)", artist: "Demo Synth", duration: 226, _source: "kw" },
      ],
      "echo theme demo synth",
    ),
    {
      cjk: "エコーテーマ",
      latin: "echo theme",
      cjkCore: "エコテマ",
      artist: "Demo Synth",
      bridgeArtist: "Demo Synth",
      seedDuration: 226,
    },
  );
  assert.equal(
    extractCatalogCjkBridge(
      [{ title: "パルスライト", artist: "Demo Synth", duration: 210, _source: "kw" }],
      "pulse light demo synth",
    )?.cjk,
    "パルスライト",
  );
  assert.equal(
    extractCatalogCjkBridge(
      [
        { title: "炎", artist: "LiSA", duration: 274, _source: "kw" },
        { title: "炎", artist: "LiSA", duration: 274, _source: "kw" },
        { title: "紅蓮華", artist: "LiSA", duration: 238, _source: "kw" },
      ],
      "Homura LiSA",
    )?.cjk,
    "炎",
  );

  const origFetch = globalThis.fetch;
  try {
    // Fast iTunes JP artist dump must be rejected so slower Deezer's verified CJK title wins.
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 1001, trackName: "咲き誇れ", artistName: "DemoArtist" },
              { trackId: 1002, trackName: "夜に駆ける", artistName: "DemoArtist" },
              { trackId: 1003, trackName: "アイドル", artistName: "DemoArtist" },
              { trackId: 1004, trackName: "群青", artistName: "DemoArtist" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.deezer.com/search")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 2001,
                isrc: "JPDM02602001",
                title: isJa ? "怪物" : "Kaibutsu",
                artist: { name: "DemoArtist" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("怪物")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 880101, name: "怪物", ar: [{ name: "DemoArtist" }], al: { name: "怪物" }, dt: 206000 }],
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
              songs: [{ id: 880199, name: "咲き誇れ", ar: [{ name: "DemoArtist" }], al: { name: "Album" }, dt: 210000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const kaibutsuRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("kaibutsu demoartist")}&title=${encodeURIComponent("kaibutsu")}&artist=${encodeURIComponent("demoartist")}`,
      ),
    );
    assert.equal(kaibutsuRes.status, 200);
    const kaibutsuBody = await kaibutsuRes.json();
    assert.equal(kaibutsuBody.tracks[0].title, "怪物 - Kaibutsu");
    assert.equal(kaibutsuBody.tracks[0].artist, "DemoArtist");
    assert.equal(kaibutsuBody.tracks[0].duration, 206);

    // iTunes JP non-#1 skip past a bracketed title must NOT fabricate a bridge to a different song.
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 1011, trackName: "別曲 (Bonus Track)", artistName: "DemoBand" },
              { trackId: 1012, trackName: "カナタハルカ", artistName: "DemoBand" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.deezer.com/search")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("カナタハルカ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 880201, name: "カナタハルカ", ar: [{ name: "DemoBand" }], al: { name: "OST" }, dt: 355000 }],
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
              songs: [{ id: 880299, name: "Unrelated Track", ar: [{ name: "Other" }], al: { name: "Other" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };
    const suzumeRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("suzume demoband")}&title=${encodeURIComponent("suzume")}&artist=${encodeURIComponent("demoband")}`,
      ),
    );
    assert.equal(suzumeRes.status, 200);
    const suzumeBody = await suzumeRes.json();
    assert.equal(
      suzumeBody.tracks.some((t) => String(t.title || "").includes("カナタハルカ")),
      false,
    );
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("metadata cross-script bridge takes priority over catalog heuristics (Yoru ni Kakeru regression)", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 824731152,
                isrc: "JPP301900716",
                title: isJa ? "夜に駆ける" : "夜に駆ける",
                artist: { name: "YOASOBI" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [{ trackId: 1542182776, trackName: "夜に駆ける", artistName: "YOASOBI" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("夜に駆ける")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 1409311773, name: "夜に駆ける", ar: [{ name: "YOASOBI" }], al: { name: "夜に駆ける" }, dt: 261000 }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 3,
              songs: [
                { id: 1500151580, name: "UNDEAD", ar: [{ name: "YOASOBI" }], al: { name: "UNDEAD" }, dt: 183000 },
                { id: 1500151581, name: "群青", ar: [{ name: "YOASOBI" }], al: { name: "群青" }, dt: 248000 },
                { id: 1500151582, name: "Yoru ni Kakeru", ar: [{ name: "Rainych" }], al: { name: "Cover" }, dt: 275000 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("夜に駆ける")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'83759543','NAME':'夜に駆ける','SONGNAME':'夜に駆ける','ARTIST':'YOASOBI','ALBUM':'夜に駆ける','DURATION':'261','FORMATS':'ALFLAC','MINFO':'format:flac,size:30.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
        return new Response(
          "{'abslist':[{'DC_TARGETID':'148028809','NAME':'Racing into the Night Yoru Ni Kakeru-From \\'Yoasobi\\'','SONGNAME':'Racing into the Night Yoru Ni Kakeru-From \\'Yoasobi\\'','ARTIST':'Rap AR Anime','ALBUM':'Anime','DURATION':'262','FORMATS':'ALFLAC','MINFO':'format:flac,size:28.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        const q = new URL(u).searchParams.get("keyword") || "";
        if (q.includes("夜に駆ける")) {
          return new Response(
            JSON.stringify({
              status: 1,
              data: {
                info: [
                  {
                    hash: "aa11223344556677889900aabbccddee",
                    sqhash: "bb11223344556677889900aabbccddee",
                    sqfilesize: 30_000_000,
                    duration: 261,
                    songname: "夜に駆ける",
                    singername: "YOASOBI",
                    album_name: "夜に駆ける",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              info: [
                { hash: "1100", sqhash: "1101", sqfilesize: 28_000_000, duration: 248, songname: "群青", singername: "YOASOBI", album_name: "群青" },
                { hash: "1200", sqhash: "1201", sqfilesize: 30_000_000, duration: 261, songname: "夜に駆ける", singername: "YOASOBI", album_name: "夜に駆ける" },
                { hash: "1300", sqhash: "1301", sqfilesize: 29_000_000, duration: 258, songname: "たぶん", singername: "YOASOBI", album_name: "たぶん" },
                { hash: "1400", sqhash: "1401", sqfilesize: 24_000_000, duration: 213, songname: "アイドル", singername: "YOASOBI", album_name: "アイドル" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    for (const reqUrl of [
      `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("Yoru ni Kakeru YOASOBI")}&title=${encodeURIComponent("Yoru ni Kakeru")}&artist=${encodeURIComponent("YOASOBI")}`,
      `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("Yoru ni Kakeru YOASOBI")}`,
    ]) {
      const res = await worker.fetch(new Request(reqUrl));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.tracks[0].title, "夜に駆ける - yoru ni kakeru");
      assert.equal(body.tracks[0].artist, "YOASOBI");
      assert.equal(body.tracks[0].duration, 261);
      assert.equal(
        body.tracks.some((t) => String(t.title || "").includes("群青 - yoru ni kakeru")),
        false,
      );
      const fbSources = decodeId(body.tracks[0].id).fb.map((f) => f.s);
      assert.ok(fbSources.includes("kw"));
      assert.ok(fbSources.includes("kg"));
    }

    // Even a single unrelated CJK #1 hit on Kuwo loses to Deezer's verified CJK title.
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 3024903811,
                isrc: "JPU902402594",
                title: isJa ? "オトノケ" : "Otonoke",
                artist: { name: "Demo Duo" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("search.kuwo.cn/r.s")) {
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("オトノケ")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'990002','NAME':'オトノケ','SONGNAME':'オトノケ','ARTIST':'Demo Duo','ALBUM':'オトノケ','DURATION':'186','FORMATS':'ALFLAC','MINFO':'format:flac,size:22.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
        return new Response(
          "{'abslist':[{'DC_TARGETID':'990001','NAME':'よふかしのうた','SONGNAME':'よふかしのうた','ARTIST':'Demo Duo','ALBUM':'Single','DURATION':'237','FORMATS':'ALFLAC','MINFO':'format:flac,size:27.0Mb'}]}",
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("オトノケ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 990003, name: "オトノケ", ar: [{ name: "Demo Duo" }], al: { name: "オトノケ" }, dt: 186000 }],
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
    const otonokeRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("otonoke demo duo")}&title=${encodeURIComponent("Otonoke")}&artist=${encodeURIComponent("Demo Duo")}`,
      ),
    );
    assert.equal(otonokeRes.status, 200);
    const otonokeBody = await otonokeRes.json();
    assert.equal(otonokeBody.tracks[0].title, "オトノケ - Otonoke");
    assert.equal(otonokeBody.tracks[0].artist, "Demo Duo");
    assert.equal(otonokeBody.tracks[0].duration, 186);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("Deezer bridge handles romaji long-vowel folding and bilingual sibling corroboration", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    // Case 1: Fused short-vowel Deezer EN ("Zankyosanka") matches queried "Zankyou Sanka" and preserves query spelling.
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 1562451422,
                isrc: "JPU902104729",
                title: isJa ? "残響散歌" : "Zankyosanka",
                artist: { name: "DemoAimer" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("残響散歌")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 881001, name: "残響散歌", ar: [{ name: "DemoAimer" }], al: { name: "残響散歌" }, dt: 184000 }],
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
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("残響散歌")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'881002','NAME':'残響散歌','SONGNAME':'残響散歌','ARTIST':'DemoAimer','ALBUM':'残響散歌','DURATION':'184','FORMATS':'ALFLAC','MINFO':'format:flac,size:21.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        const q = new URL(u).searchParams.get("keyword") || "";
        if (q.includes("残響散歌")) {
          return new Response(
            JSON.stringify({
              status: 1,
              data: {
                info: [
                  {
                    hash: "aa881003000000000000000000000000",
                    sqhash: "bb881003000000000000000000000000",
                    sqfilesize: 21_000_000,
                    duration: 184,
                    songname: "残響散歌",
                    singername: "DemoAimer",
                    album_name: "残響散歌",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const zankyouRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("Zankyou Sanka DemoAimer")}&title=${encodeURIComponent("Zankyou Sanka")}&artist=${encodeURIComponent("DemoAimer")}`,
      ),
    );
    assert.equal(zankyouRes.status, 200);
    const zankyouBody = await zankyouRes.json();
    assert.equal(zankyouBody.tracks[0].title, "残響散歌 - zankyou sanka");
    assert.equal(zankyouBody.tracks[0].artist, "DemoAimer");
    assert.equal(zankyouBody.tracks[0].duration, 184);

    // Case 2: Translated Deezer EN ("Where Our Blue Is") corroborated by sibling row pairing 青のすみか <-> Ao no Sumika.
    resetSourceMetrics();
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: isJa
              ? [
                  { id: 1, isrc: "JPU902302107", title: "青のすみか", artist: { name: "デモキタニ" } },
                  { id: 2, isrc: "TCJPX2368357", title: "青のすみか (オルゴール) [Cover]", artist: { name: "Orgel" } },
                ]
              : [
                  { id: 1, isrc: "JPU902302107", title: "Where Our Blue Is", artist: { name: "Demo Kitani" } },
                  { id: 2, isrc: "TCJPX2368357", title: "Ao no Sumika (Orgel) [Cover]", artist: { name: "Orgel" } },
                ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("青のすみか")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 882001, name: "青のすみか", ar: [{ name: "デモキタニ" }], al: { name: "青のすみか" }, dt: 196000 }],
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
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("青のすみか")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'882002','NAME':'青のすみか','SONGNAME':'青のすみか','ARTIST':'デモキタニ','ALBUM':'青のすみか','DURATION':'196','FORMATS':'ALFLAC','MINFO':'format:flac,size:23.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const aoRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("Ao no Sumika Demo Kitani")}&title=${encodeURIComponent("Ao no Sumika")}&artist=${encodeURIComponent("Demo Kitani")}`,
      ),
    );
    assert.equal(aoRes.status, 200);
    const aoBody = await aoRes.json();
    assert.equal(aoBody.tracks[0].title, "青のすみか - Ao no Sumika");
    assert.equal(aoBody.tracks[0].artist, "Demo Kitani");
    assert.equal(aoBody.tracks[0].duration, 196);
    assert.ok(decodeId(aoBody.tracks[0].id).fb.map((f) => f.s).includes("kw"));

    // Case 3: Negative guard — unrelated query must NOT match sibling corroboration.
    const wrongRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("wrong romaji demo kitani")}&title=${encodeURIComponent("wrong romaji")}&artist=${encodeURIComponent("demo kitani")}`,
      ),
    );
    assert.equal(wrongRes.status, 200);
    const wrongBody = await wrongRes.json();
    assert.equal(
      wrongBody.tracks.some((t) => String(t.title || "").startsWith("青のすみか -")),
      false,
    );
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("CJK bridge strips featuring asides across metadata and Wave 2 catalogs (Suzume regression)", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 1933935907,
                isrc: "JPV972200075",
                title: isJa ? "すずめ (feat. 十明)" : "Suzume (feat. Toaka)",
                artist: { name: "DemoRAD" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("すずめ")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 2,
                songs: [
                  { id: 883001, name: "すずめ feat.十明", ar: [{ name: "DemoRAD" }, { name: "十明" }], al: { name: "OST" }, dt: 236000 },
                  { id: 883002, name: "すずめの涙", ar: [{ name: "DemoRAD" }], al: { name: "OST" }, dt: 276000 },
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
        const q = new URL(u).searchParams.get("all") || "";
        if (q.includes("すずめ")) {
          return new Response(
            "{'abslist':[{'DC_TARGETID':'883003','NAME':'すずめ feat.十明','SONGNAME':'すずめ feat.十明','ARTIST':'DemoRAD, 十明','ALBUM':'OST','DURATION':'238','FORMATS':'ALFLAC','MINFO':'format:flac,size:28.0Mb'},{'DC_TARGETID':'883004','NAME':'すずめ (Live Tour)','SONGNAME':'すずめ (Live Tour)','ARTIST':'DemoRAD','ALBUM':'Live','DURATION':'276','FORMATS':'ALFLAC','MINFO':'format:flac,size:31.0Mb'}]}",
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }
      }
      if (u.includes("mobiles.kugou.com/api/v3/search/song")) {
        const q = new URL(u).searchParams.get("keyword") || "";
        if (q.includes("すずめ")) {
          return new Response(
            JSON.stringify({
              status: 1,
              data: {
                info: [
                  {
                    hash: "aa883005000000000000000000000000",
                    sqhash: "bb883005000000000000000000000000",
                    sqfilesize: 28_000_000,
                    duration: 238,
                    songname: "すずめ (feat.十明)",
                    singername: "DemoRAD, 十明",
                    album_name: "OST",
                  },
                  {
                    hash: "aa883006000000000000000000000000",
                    sqhash: "bb883006000000000000000000000000",
                    sqfilesize: 28_000_000,
                    duration: 240,
                    songname: "すずめ (feat.十明) (网友改编)",
                    singername: "DemoRAD, 十明",
                    album_name: "Cover",
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return new Response(null, { status: 404 });
    };
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("Suzume DemoRAD")}&title=${encodeURIComponent("Suzume")}&artist=${encodeURIComponent("DemoRAD")}`,
      ),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.tracks[0].title, "すずめ - Suzume");
    assert.equal(body.tracks[0].artist, "DemoRAD, 十明");
    const fbSources = decodeId(body.tracks[0].id).fb.map((f) => f.s);
    assert.ok(fbSources.includes("kw"));
    assert.ok(fbSources.includes("kg"));
    assert.equal(
      body.tracks.some((t) => String(t.title || "").includes("网友改编") && String(t.title || "").includes("Suzume")),
      false,
    );
    assert.equal(
      body.tracks.some((t) => String(t.title || "").includes("すずめの涙") && String(t.title || "").includes("Suzume")),
      false,
    );
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

test("partial Deezer failure with iTunes dump skips search caching until Deezer recovers", async () => {
  resetSourceMetrics();
  const origFetch = globalThis.fetch;
  let attempt = 1;
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes("api.deezer.com/search")) {
        if (attempt === 1) return new Response(null, { status: 503 });
        const isJa = String(opts.headers?.["accept-language"] || "").startsWith("ja");
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 7001,
                isrc: "JPDM02607001",
                title: isJa ? "蒼の夜" : "Blue Night",
                artist: { name: "DemoPartial" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { trackId: 7101, trackName: "別曲甲", artistName: "DemoPartial" },
              { trackId: 7102, trackName: "別曲乙", artistName: "DemoPartial" },
              { trackId: 7103, trackName: "蒼の夜", artistName: "DemoPartial" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        const s = new URL(u).searchParams.get("s") || "";
        if (s.includes("蒼の夜")) {
          return new Response(
            JSON.stringify({
              code: 200,
              result: {
                songCount: 1,
                songs: [{ id: 884001, name: "蒼の夜", ar: [{ name: "DemoPartial" }], al: { name: "蒼の夜" }, dt: 224000 }],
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
              songs: [{ id: 884099, name: "Blue Night (Piano Cover)", ar: [{ name: "Cover Pianist" }], al: { name: "Covers" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const reqUrl = `https://example.workers.dev/search?quality=auto&q=${encodeURIComponent("blue night demopartial")}`;
    const first = await (await worker.fetch(new Request(reqUrl))).json();
    assert.equal(first.tracks[0].artist, "Cover Pianist");

    attempt = 2;
    const second = await (await worker.fetch(new Request(reqUrl))).json();
    assert.equal(second.tracks[0].title, "蒼の夜 - Blue Night");
    assert.equal(second.tracks[0].artist, "DemoPartial");
    assert.equal(second.tracks[0].duration, 224);
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
  }
});

