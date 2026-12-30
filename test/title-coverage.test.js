import assert from "node:assert/strict";
import test from "node:test";
import worker, { cleanKuwoTitle } from "../src/index.js";
import { resetMirrorMetrics, resetSourceMetrics } from "../src/metrics.js";
import { rankAndFilterTracks, relevanceScore } from "../src/ranking.js";
import {
  cleanSearchQuery,
  decodeId,
  encodeId,
  foldLatinDiacritics,
  normalizeText,
  stripPackagingAsides,
} from "../src/utils.js";

// Authentic YouTube Music track titles as forwarded by BitChord.
const YTM_PACKAGING_CORPUS = [
  // Official video / audio / lyric / visualizer tags
  ["All The Things She Said (Official Music Video)", "All The Things She Said"],
  ["Blinding Lights (Official Audio)", "Blinding Lights"],
  ["Espresso (Official Lyric Video)", "Espresso"],
  ["Die With A Smile (Official Visualizer)", "Die With A Smile"],
  ["See You Again (feat. Charlie Puth) [Official Video]", "See You Again"],
  ["Stayin' Alive (Official Video) [HD]", "Stayin' Alive"],

  // Featured artist & collaboration tags
  ["Rockabye (feat. Sean Paul & Anne-Marie)", "Rockabye"],
  ["Closer (feat. Halsey)", "Closer"],
  ["Good Life (with G-Eazy & Kehlani)", "Good Life"],
  ["distance (feat. Jason Mraz)", "distance"],

  // Remaster, deluxe, album/single version, explicit/clean, radio edit
  ["Hotel California (2013 Remaster)", "Hotel California"],
  ["Bohemian Rhapsody (Remastered 2011)", "Bohemian Rhapsody"],
  ["Material Girl (2024 Remaster)", "Material Girl"],
  ["Exit Music (For A Film) (Remastered)", "Exit Music (For A Film)"],
  ["Silent Night (Album Version)", "Silent Night"],
  ["The Monster (Explicit)", "The Monster"],
  ["Dracula (Explicit)", "Dracula"],
  ["So Fresh, So Clean (Explicit)", "So Fresh, So Clean"],
  ["Closer (feat. Halsey) (Radio Edit)", "Closer"],

  // Soundtrack & movie tags
  ['Lose Yourself (From "8 Mile" Soundtrack)', "Lose Yourself"],
  ["Good Life (Original Motion Picture Soundtrack)", "Good Life"],
  ["Skyfall (Original Motion Picture Soundtrack)", "Skyfall"],
  ["Go Easy (from GTAVI: The Album)", "Go Easy"],

  // Punctuation / numeric / non-alpha YTM titles
  ["0506+056", "0506+056"],
  ["High Hopes", "High Hopes"],
  ["Gravity (Album Version)", "Gravity"],
  ["Gravity (Radio Edit)", "Gravity"],
  ["Save Your Tears (Remix)", "Save Your Tears (Remix)"],

  // Meaningful variant tags that MUST be preserved (never stripped)
  ["Idiot Prayer (Live at Alexandra Palace, 2020)", "Idiot Prayer (Live at Alexandra Palace, 2020)"],
  ["The Kiss (Live On Boston Harbor)", "The Kiss (Live On Boston Harbor)"],
  ["Turbines/Pigs (Live at Bush Hall)", "Turbines/Pigs (Live at Bush Hall)"],
  ["Bling-Bang-Bang-Born (From THE FIRST TAKE)", "Bling-Bang-Bang-Born (From THE FIRST TAKE)"],
  ["Rathinamo (Female Version)", "Rathinamo (Female Version)"],
  ["Blinding Lights (Remix)", "Blinding Lights (Remix)"],
  ["Hotel California (Acoustic)", "Hotel California (Acoustic)"],
  ["Idol (TV Size)", "Idol (TV Size)"],
  ["Gurenge (Instrumental)", "Gurenge (Instrumental)"],
];

const YTM_STUDIO_VS_TRAP_CORPUS = [
  {
    label: "Eminem & Rihanna — X-Mix DJ compilation vs canonical studio single",
    query: { q: "The Monster Eminem, Rihanna", title: "The Monster (Explicit)", artist: "Eminem, Rihanna" },
    winnerId: "studio",
    rows: [
      { id: "trap", s: "kw", title: "The Monster", artist: "Eminem, Rihanna", album: "X-Mix Chartbusters 100", duration: 319, kbps: 992 },
      { id: "studio", s: "kw", title: "The Monster", artist: "Eminem, Rihanna", album: "The Monster", duration: 250, kbps: 1023 },
    ],
  },
  {
    label: "Eagles — 2013 Remaster studio cut vs uncorroborated 1976 live bootleg",
    query: { q: "Hotel California (2013 Remaster) Eagles", title: "Hotel California (2013 Remaster)", artist: "Eagles" },
    winnerId: "studio-gd",
    rows: [
      { id: "live-422", s: "gd", title: "Hotel California", artist: "Eagles", album: "The Summit, Houston, 1976", duration: 422, kbps: 950 },
      { id: "studio-gd", s: "gd", title: "Hotel California (2013 Remaster)", artist: "Eagles", album: "Hotel California (2013 Remaster)", duration: 391, kbps: 980 },
      { id: "studio-kw", s: "kw", title: "Hotel California", artist: "Eagles", album: "Hotel California", duration: 391, kbps: 980 },
    ],
  },
  {
    label: "Sabrina Carpenter — studio Espresso vs Mochapella acapella cut",
    query: { q: "Espresso Sabrina Carpenter", title: "Espresso", artist: "Sabrina Carpenter" },
    winnerId: "studio",
    forbidFbId: "pella",
    rows: [
      { id: "pella", s: "kg", title: "Espresso (Mochapella Version|Explicit)", artist: "Sabrina Carpenter", album: "Espresso", duration: 175, kbps: 920 },
      { id: "studio", s: "gd", title: "Espresso", artist: "Sabrina Carpenter", album: "Short n' Sweet", duration: 175, kbps: 980 },
      { id: "kw-exp", s: "kw", title: "Espresso (Explicit)", artist: "Sabrina Carpenter", album: "Short n' Sweet", duration: 175, kbps: 1000 },
    ],
  },
  {
    label: "Creepy Nuts — studio Bling-Bang-Bang-Born vs THE FIRST TAKE session",
    query: { q: "Bling-Bang-Bang-Born Creepy Nuts", title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts" },
    winnerId: "studio",
    forbidFbId: "first-take",
    rows: [
      { id: "first-take", s: "gd", title: "Bling‐Bang‐Bang‐Born (From THE FIRST TAKE)", artist: "Creepy Nuts", album: "THE FIRST TAKE", duration: 169, kbps: 950 },
      { id: "studio", s: "gd", title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts", album: "Bling-Bang-Bang-Born", duration: 168, kbps: 1020 },
    ],
  },
  {
    label: "ROSÉ & Bruno Mars — studio APT. vs DJ版 & Dance Rmix",
    query: { q: "APT. ROSÉ & Bruno Mars", title: "APT.", artist: "ROSÉ & Bruno Mars" },
    winnerId: "studio",
    rows: [
      { id: "dj", s: "kw", title: "APT. (DJ版)", artist: "ROSÉ, Bruno Mars", album: "", duration: 373, kbps: 940 },
      { id: "rmix", s: "gd", title: "APT (Dance Rmix)", artist: "ROSE, Bruno Mars", album: "APT. (Dance Rmix)", duration: 294, kbps: 950 },
      { id: "studio", s: "gd", title: "APT.", artist: "ROSÉ, Bruno Mars", album: "rosie", duration: 170, kbps: 1020 },
    ],
  },
  {
    label: "Kenshi Yonezu — studio KICK BACK vs Ru's Piano cover",
    query: { q: "KICK BACK Kenshi Yonezu", title: "KICK BACK", artist: "Kenshi Yonezu" },
    winnerId: "studio",
    rows: [
      { id: "piano", s: "gd", title: "KICK BACK (Kenshi Yonezu)", artist: "Ru's Piano", album: "Anime Piano", duration: 192, kbps: 553 },
      { id: "studio", s: "gd", title: "KICK BACK", artist: "Kenshi Yonezu", album: "LOST CORNER", duration: 193, kbps: 1098 },
    ],
  },
  {
    label: "t.A.T.u. — dotted initials artist match & studio cut vs Slowed Down",
    query: { q: "All The Things She Said t.A.T.u.", title: "All The Things She Said (Official Music Video)", artist: "t.A.T.u." },
    winnerId: "studio",
    rows: [
      { id: "slowed", s: "gd", title: "All The Things She Said (Slowed Down)", artist: "t.A.T.u.", album: "Slowed", duration: 250, kbps: 920 },
      { id: "studio", s: "gd", title: "All The Things She Said", artist: "t.A.T.u.", album: "200 KM/H In The Wrong Lane", duration: 214, kbps: 989 },
    ],
  },
  {
    label: "G-Eazy & Kehlani — Good Life soundtrack stripping & tribute rejection",
    query: { q: "Good Life G-Eazy & Kehlani", title: "Good Life (Original Motion Picture Soundtrack)", artist: "G-Eazy & Kehlani" },
    winnerId: "studio",
    rows: [
      { id: "tribute", s: "gd", title: "Good Life (Originally Performed By G-Eazy & Kehlani)", artist: "Tribute Band", album: "Hits", duration: 225, kbps: 900 },
      { id: "studio", s: "gd", title: "Good Life", artist: "G-Eazy, Kehlani", album: "The Fate of the Furious: The Album", duration: 226, kbps: 1051 },
    ],
  },
  {
    label: "Clean Bandit — artist containing 'Clean' keeps full studio score",
    query: { q: "Rockabye Clean Bandit", title: "Rockabye (feat. Sean Paul & Anne-Marie)", artist: "Clean Bandit" },
    winnerId: "studio",
    rows: [
      { id: "karaoke", s: "gd", title: "Rockabye (Karaoke Version)", artist: "Clean Bandit", album: "Karaoke", duration: 251, kbps: 900 },
      { id: "studio", s: "gd", title: "Rockabye", artist: "Clean Bandit, Sean Paul, Anne-Marie", album: "What Is Love?", duration: 251, kbps: 972 },
    ],
  },
  {
    label: "OutKast — title containing 'Clean' still attaches cross-source explicit fallback",
    query: { q: "So Fresh, So Clean OutKast", title: "So Fresh, So Clean (Explicit)", artist: "OutKast" },
    winnerId: "studio-gd",
    requireFbId: "studio-kw",
    rows: [
      { id: "studio-gd", s: "gd", title: "So Fresh, So Clean (Explicit)", artist: "OutKast", album: "Stankonia", duration: 240, kbps: 960 },
      { id: "studio-kw", s: "kw", title: "So Fresh, So Clean (Explicit)", artist: "OutKast", album: "Stankonia", duration: 240, kbps: 980 },
    ],
  },
  {
    label: "Explicit user opt-in — Nick Cave Live at Alexandra Palace stays #1 when requested",
    query: { q: "Idiot Prayer Live Nick Cave", title: "Idiot Prayer (Live at Alexandra Palace, 2020)", artist: "Nick Cave" },
    winnerId: "live",
    rows: [
      { id: "studio", s: "gd", title: "Idiot Prayer", artist: "Nick Cave & The Bad Seeds", album: "The Boatman's Call", duration: 260, kbps: 950 },
      { id: "live", s: "gd", title: "Idiot Prayer (Live at Alexandra Palace, 2020)", artist: "Nick Cave & The Bad Seeds", album: "Idiot Prayer", duration: 189, kbps: 1020 },
    ],
  },
  {
    label: "Explicit user opt-in — Creepy Nuts THE FIRST TAKE wins when explicitly requested",
    query: { q: "Bling-Bang-Bang-Born THE FIRST TAKE Creepy Nuts", title: "Bling-Bang-Bang-Born (From THE FIRST TAKE)", artist: "Creepy Nuts" },
    winnerId: "first-take",
    rows: [
      { id: "studio", s: "gd", title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts", album: "Bling-Bang-Bang-Born", duration: 168, kbps: 1020 },
      { id: "first-take", s: "gd", title: "Bling‐Bang‐Bang‐Born (From THE FIRST TAKE)", artist: "Creepy Nuts", album: "THE FIRST TAKE", duration: 169, kbps: 950 },
    ],
  },
  {
    label: "Explicit user opt-in — The Piano Guys artist is not penalized",
    query: { q: "A Thousand Years The Piano Guys", title: "A Thousand Years", artist: "The Piano Guys" },
    winnerId: "piano-guys",
    rows: [
      { id: "piano-guys", s: "gd", title: "A Thousand Years", artist: "The Piano Guys", album: "The Piano Guys", duration: 276, kbps: 980 },
      { id: "cover", s: "gd", title: "A Thousand Years (Karaoke Version)", artist: "The Piano Guys", album: "Karaoke", duration: 276, kbps: 920 },
    ],
  },
  {
    label: "John Mayer — Gravity (Album Version) beats Gravity (Radio Edit) when not requested",
    query: { q: "Gravity John Mayer", title: "Gravity", artist: "John Mayer" },
    winnerId: "album-ver",
    rows: [
      { id: "radio-edit", s: "gd", title: "Gravity (Radio Edit)", artist: "John Mayer", album: "Gravity", duration: 218, kbps: 920 },
      { id: "album-ver", s: "gd", title: "Gravity (Album Version)", artist: "John Mayer", album: "Continuum", duration: 245, kbps: 980 },
    ],
  },
  {
    label: "The Weeknd & Ariana Grande — Save Your Tears (Remix) stays #1 when requested and pairs across gd+kw",
    query: { q: "Save Your Tears Remix The Weeknd Ariana Grande", title: "Save Your Tears (Remix)", artist: "The Weeknd, Ariana Grande" },
    winnerId: "remix-gd",
    requireFbId: "remix-kw",
    rows: [
      { id: "orig", s: "gd", title: "Save Your Tears", artist: "The Weeknd", album: "After Hours", duration: 215, kbps: 980 },
      { id: "remix-gd", s: "gd", title: "Save Your Tears (Remix)", artist: "The Weeknd, Ariana Grande", album: "Save Your Tears (Remix)", duration: 191, kbps: 980 },
      { id: "remix-kw", s: "kw", title: "Save Your Tears (Remix)", artist: "The Weeknd, Ariana Grande", album: "Save Your Tears (Remix)", duration: 191, kbps: 990 },
    ],
  },
  {
    label: "Panic! At The Disco — studio High Hopes beats High Hopes (Live)",
    query: { q: "High Hopes Panic! At The Disco", title: "High Hopes", artist: "Panic! At The Disco" },
    winnerId: "studio",
    forbidFbId: "live",
    rows: [
      { id: "live", s: "gd", title: "High Hopes (Live)", artist: "Panic! At The Disco", album: "Pray For The Wicked", duration: 191, kbps: 950 },
      { id: "studio", s: "gd", title: "High Hopes", artist: "Panic! At The Disco", album: "Pray For The Wicked", duration: 190, kbps: 990 },
    ],
  },
  {
    label: "Lady Gaga & Bruno Mars — studio Die With A Smile beats Acoustic and Live in Las Vegas",
    query: { q: "Die With A Smile Lady Gaga Bruno Mars", title: "Die With A Smile", artist: "Lady Gaga, Bruno Mars" },
    winnerId: "studio",
    forbidFbId: "acoustic",
    rows: [
      { id: "acoustic", s: "kw", title: "Die With A Smile (Acoustic)", artist: "Lady Gaga, Bruno Mars", album: "Die With A Smile", duration: 251, kbps: 930 },
      { id: "live", s: "kw", title: "Die With A Smile (Live in Las Vegas)", artist: "Lady Gaga, Bruno Mars", album: "Die With A Smile", duration: 262, kbps: 940 },
      { id: "studio", s: "kw", title: "Die With A Smile", artist: "Lady Gaga, Bruno Mars", album: "Die With A Smile", duration: 251, kbps: 990 },
    ],
  },
  {
    label: "Deathpact — numeric/plus title 0506+056 matches cleanly",
    query: { q: "0506+056 Deathpact", title: "0506+056", artist: "Deathpact" },
    winnerId: "track",
    rows: [
      { id: "track", s: "gd", title: "0506+056", artist: "Deathpact", album: "SPLIT // PERSONALITY", duration: 214, kbps: 980 },
    ],
  },
];

test("YouTube Music title packaging corpus strips noise and preserves meaningful variants", () => {
  for (const [input, expected] of YTM_PACKAGING_CORPUS) {
    assert.equal(stripPackagingAsides(input), expected, `stripPackagingAsides(${JSON.stringify(input)})`);
  }

  // Clean search query handling for YTM separators (& / em-dash) and diacritics.
  assert.equal(cleanSearchQuery("New Edition — Can You Stand the Rain"), "New Edition Can You Stand the Rain");
  assert.equal(cleanSearchQuery("G-Eazy & Kehlani Good Life (Original Motion Picture Soundtrack)"), "G-Eazy Kehlani Good Life");
  assert.equal(foldLatinDiacritics("APT. ROSÉ & Bruno Mars"), "APT. ROSE & Bruno Mars");
  assert.equal(foldLatinDiacritics("APT. ROSE\u0301 米津玄師 アイドル がパ"), "APT. ROSE 米津玄師 アイドル がパ");
  assert.equal(normalizeText("t.A.T.u."), "tatu");
});

test("YouTube Music ranking corpus picks canonical studio tracks, honors explicit opt-ins, and guards fallbacks", () => {
  resetSourceMetrics();

  for (const scenario of YTM_STUDIO_VS_TRAP_CORPUS) {
    const candidates = scenario.rows.map((r) => ({
      id: encodeId({ s: r.s, i: r.id, d: r.duration }),
      title: r.title,
      artist: r.artist,
      album: r.album,
      duration: r.duration,
      format: "flac",
      _source: r.s,
      _tier: 2,
      _kbps: r.kbps,
      _cdKbps: r.kbps,
      _hiresRank: 0,
    }));

    const ranked = rankAndFilterTracks(candidates, { ...scenario.query, preferFastCd: true });
    assert.ok(ranked.length > 0, `${scenario.label}: returned empty`);
    const topDec = decodeId(ranked[0].id);
    assert.equal(topDec.i, scenario.winnerId, `${scenario.label}: wrong #1 (got ${topDec.i})`);

    const fbIds = (topDec.fb || []).map((f) => f.i);
    if (scenario.forbidFbId) {
      assert.equal(fbIds.includes(scenario.forbidFbId), false, `${scenario.label}: forbidden fb ${scenario.forbidFbId}`);
    }
    if (scenario.requireFbId) {
      assert.equal(fbIds.includes(scenario.requireFbId), true, `${scenario.label}: missing required fb ${scenario.requireFbId}`);
    }
  }

  // Title/album boundary seam guard (e.g., YTM track "In Da Club" on album "Mix 2003").
  assert.equal(
    relevanceScore(
      { title: "In Da Club", artist: "50 Cent", album: "Mix 2003" },
      "In Da Club (Official Music Video)",
      "50 Cent",
      "In Da Club 50 Cent",
    ),
    100,
  );

  // Real BitChord lowercase q="<title> <first-artist>" queries (no title/artist params, punctuation stripped by client).
  const bitchordQChecks = [
    [{ title: "0506+056", artist: "Deathpact" }, "0506056 deathpact", 90],
    [{ title: "Die With A Smile", artist: "Lady Gaga, Bruno Mars" }, "die lady gaga", 70],
    [{ title: "Save Your Tears (Remix)", artist: "The Weeknd, Ariana Grande" }, "save your tears remix the weeknd", 90],
    [{ title: "Gravity (Album Version)", artist: "John Mayer" }, "gravity john mayer", 90],
    [{ title: "Innerbloom XI", artist: "RÜFÜS DU SOL, Hans Zimmer" }, "innerbloom xi rüfüs", 70],
    [{ title: "Kun Faya Kun", artist: "A.R. Rahman, Mohit Chauhan, Javed Ali" }, "kun faya kun a.r. rahman", 90],
    [{ title: "Stereo Hearts (feat. Adam Levine)", artist: "Gym Class Heroes, Adam Levine" }, "stereo hearts gym class heroes", 90],
    [{ title: "Last Friday Night (T.G.I.F.)", artist: "Katy Perry" }, "last friday night katy perry", 70],
    [{ title: "High Hopes", artist: "Panic! At The Disco" }, "high hopes panic! at the disco", 90],
  ];
  for (const [track, q, minRel] of bitchordQChecks) {
    assert.ok(
      relevanceScore(track, "", "", q) >= minRel,
      `q=${JSON.stringify(q)} should score >= ${minRel} for "${track.title}"`,
    );
  }
  assert.ok(
    relevanceScore({ title: "Gravity (Album Version)", artist: "John Mayer" }, "", "", "gravity john mayer") >
      relevanceScore({ title: "Gravity (Radio Edit)", artist: "John Mayer" }, "", "", "gravity john mayer"),
  );
});

test("Kuwo promo suffix stripping, title-first query order, and unverified FLAC mirror retry", async () => {
  // 1. Kuwo dash-attached Chinese promo suffixes (e.g. Counting Stars-2015年苹果秋季发布会表演歌曲原曲)
  assert.equal(cleanKuwoTitle("Counting Stars-2015年苹果秋季发布会表演歌曲原曲"), "Counting Stars");
  assert.equal(cleanKuwoTitle("Counting Stars-2015年苹果秋季发布会表演歌曲原曲 (Live)"), "Counting Stars (Live)");
  assert.equal(cleanKuwoTitle("2015年苹果秋季发布会表演歌曲原曲"), "2015年苹果秋季发布会表演歌曲原曲");

  // Helper to build a valid 44.1kHz 16-bit 2ch FLAC STREAMINFO header (~200s)
  const makeFlacHeader = (sampleRate = 44100, bitDepth = 16, channels = 2, durationSec = 200) => {
    const b = new Uint8Array(64);
    b[0] = 0x66;
    b[1] = 0x4c;
    b[2] = 0x61;
    b[3] = 0x43;
    b[4] = 0x00;
    const totalSamples = Math.round(sampleRate * durationSec);
    b[18] = (sampleRate >> 12) & 0xff;
    b[19] = (sampleRate >> 4) & 0xff;
    b[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | (((bitDepth - 1) >> 4) & 0x01);
    b[21] = (((bitDepth - 1) & 0x0f) << 4) | Math.floor(totalSamples / 4294967296);
    const low = totalSamples >>> 0;
    b[22] = (low >>> 24) & 0xff;
    b[23] = (low >>> 16) & 0xff;
    b[24] = (low >>> 8) & 0xff;
    b[25] = low & 0xff;
    return b;
  };

  const origFetch = globalThis.fetch;
  try {
    resetSourceMetrics();
    resetMirrorMetrics();

    // 2. title=Explicit&artist=JMSN (no q=) must build "Explicit JMSN" so leading "Explicit" is preserved.
    let sawSearchQuery = "";
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("music.163.com/api/cloudsearch/pc")) {
        sawSearchQuery = new URL(u).searchParams.get("s") || "";
        return new Response(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 1,
              songs: [{ id: 55101, name: "Explicit", ar: [{ name: "JMSN" }], al: { name: "Explicit" }, dt: 200000 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const pubRes = await worker.fetch(
      new Request("https://example.workers.dev/search?title=Explicit&artist=JMSN"),
    );
    assert.equal(pubRes.status, 200);
    assert.equal(sawSearchQuery, "Explicit JMSN");

    // 3. When mirror #1 returns a .flac URL whose Range probe fails (rank 3 unverified), retry alternate mirror and upgrade to verified rank 1.
    resetSourceMetrics();
    resetMirrorMetrics();
    let probeHitsA = 0;
    let probeHitsB = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn-a.music.126.net/unprobed-retry-test.flac", br: 950 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.bileizhen.top")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn-b.music.126.net/verified-retry-test.flac" },
        });
      }
      if (u.includes("cdn-a.music.126.net/unprobed-retry-test.flac")) {
        probeHitsA += 1;
        return new Response(null, { status: 502 });
      }
      if (u.includes("cdn-b.music.126.net/verified-retry-test.flac")) {
        probeHitsB += 1;
        const header = makeFlacHeader(44100, 16, 2, 200);
        return new Response(header, {
          status: 206,
          headers: {
            "content-type": "audio/flac",
            "content-range": "bytes 0-63/24000000",
          },
        });
      }
      return new Response(null, { status: 404 });
    };

    const trackId = encodeId({ s: "gd", i: "9912345", d: 200 });
    const streamRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeURIComponent(trackId)}?quality=lossless`),
    );
    assert.equal(streamRes.status, 200);
    assert.equal(probeHitsA, 1);
    assert.equal(probeHitsB, 1);
    const streamBody = await streamRes.json();
    assert.equal(streamBody.bitDepth, 16);
    assert.equal(streamBody.sampleRate, 44100);
    assert.equal(streamBody.url, "https://cdn-b.music.126.net/verified-retry-test.flac");

    // 4. If alternate mirror also fails, keep the original rank 3 unverified FLAC (never regress 200 -> 404).
    resetSourceMetrics();
    resetMirrorMetrics();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("yy.kxwa.top")) {
        return new Response(
          JSON.stringify({ code: 200, url: "https://cdn-a.music.126.net/keep-fallback-test.flac", br: 950 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("cdn-a.music.126.net/keep-fallback-test.flac")) {
        return new Response(null, { status: 502 });
      }
      return new Response(null, { status: 502 });
    };

    const trackId2 = encodeId({ s: "gd", i: "9912346", d: 200 });
    const pubStreamRes = await worker.fetch(
      new Request(`https://example.workers.dev/stream/${encodeURIComponent(trackId2)}?quality=lossless`),
    );
    assert.equal(pubStreamRes.status, 200);
    const body2 = await pubStreamRes.json();
    assert.equal(body2.url, "https://cdn-a.music.126.net/keep-fallback-test.flac");
    assert.equal(body2.codec, "flac");
  } finally {
    globalThis.fetch = origFetch;
    resetSourceMetrics();
    resetMirrorMetrics();
  }
});
