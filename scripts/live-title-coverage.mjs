#!/usr/bin/env node
// On-demand live YouTube Music coverage benchmark.
// Usage:
//   npm run test:live
//   node scripts/live-title-coverage.mjs --base https://addon.example.com
//   node scripts/live-title-coverage.mjs --strict --no-probe --limit 10

import worker from "../src/index.js";
import { decodeId } from "../src/utils.js";

const args = process.argv.slice(2);
const baseIdx = args.indexOf("--base");
const BASE_URL = baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1].replace(/\/+$/, "") : "";
const limitIdx = args.indexOf("--limit");
const LIMIT = limitIdx >= 0 ? Math.max(1, Number(args[limitIdx + 1]) || 0) : 0;
const DO_PROBE = !args.includes("--no-probe");
const CHECK_STRICT = args.includes("--strict");

// Authentic YouTube Music title + artist metadata corpus across genres, scripts, and edge cases.
const YTM_TRACKS = [
  // Pop / Hip-Hop / Explicit / Multi-artist
  { title: "The Monster (Explicit)", artist: "Eminem & Rihanna", expectedSec: 250, forbidRe: /x-?mix|karaoke|tribute/i },
  { title: "Espresso", artist: "Sabrina Carpenter", expectedSec: 175, forbidRe: /pella|karaoke|tribute/i },
  { title: "Blinding Lights", artist: "The Weeknd", expectedSec: 200, forbidRe: /karaoke|tribute|slowed/i },
  { title: "Die With A Smile", artist: "Lady Gaga & Bruno Mars", expectedSec: 251, forbidRe: /karaoke|tribute/i },
  { title: "Cruel Summer", artist: "Taylor Swift", expectedSec: 178, forbidRe: /remix|karaoke/i },
  { title: "HUMBLE.", artist: "Kendrick Lamar", expectedSec: 177, forbidRe: /karaoke|tribute/i },
  { title: "Not Like Us", artist: "Kendrick Lamar", expectedSec: 274, forbidRe: /karaoke|tribute/i },
  { title: "So Fresh, So Clean (Explicit)", artist: "OutKast", expectedSec: 240, forbidRe: /karaoke|tribute/i },
  { title: 'Lose Yourself (From "8 Mile" Soundtrack)', artist: "Eminem", expectedSec: 326, forbidRe: /karaoke|tribute/i },
  { title: "Closer (feat. Halsey)", artist: "The Chainsmokers", expectedSec: 245, forbidRe: /karaoke|tribute|cover/i },
  { title: "Rockabye (feat. Sean Paul & Anne-Marie)", artist: "Clean Bandit", expectedSec: 251, forbidRe: /karaoke|tribute/i },
  { title: "See You Again (feat. Charlie Puth)", artist: "Wiz Khalifa", expectedSec: 230, forbidRe: /karaoke|tribute/i },

  // Soundtracks / Dotted initials / Packaging asides
  { title: "Good Life (Original Motion Picture Soundtrack)", artist: "G-Eazy & Kehlani", expectedSec: 226, forbidRe: /tribute|karaoke/i },
  { title: "All The Things She Said (Official Music Video)", artist: "t.A.T.u.", expectedSec: 214, forbidRe: /slowed|karaoke|tribute/i },
  { title: "distance (feat. Jason Mraz)", artist: "Christina Perri", expectedSec: 235, forbidRe: /karaoke|tribute/i },
  { title: "Can You Stand the Rain", artist: "New Edition", expectedSec: 298, forbidRe: /karaoke|tribute/i },

  // Classic Rock / Remasters (guard against live concert hijacks)
  { title: "Hotel California (2013 Remaster)", artist: "Eagles", expectedSec: 391, forbidRe: /houston|1976|live|karaoke/i },
  { title: "Bohemian Rhapsody (Remastered 2011)", artist: "Queen", expectedSec: 355, forbidRe: /live|karaoke|tribute/i },
  { title: "Exit Music (For A Film) (Remastered)", artist: "Radiohead", expectedSec: 267, forbidRe: /karaoke|tribute/i },
  { title: "Material Girl (2024 Remaster)", artist: "Madonna", expectedSec: 241, forbidRe: /karaoke|tribute/i },
  { title: "Smells Like Teen Spirit", artist: "Nirvana", expectedSec: 301, forbidRe: /karaoke|tribute/i },
  { title: "Stayin' Alive", artist: "Bee Gees", expectedSec: 285, forbidRe: /karaoke|tribute/i },

  // J-Pop / Anime / K-Pop / Accents / CJK Bridge
  { title: "APT.", artist: "ROSÉ & Bruno Mars", expectedSec: 170, forbidRe: /dj版|rmix|karaoke/i },
  { title: "Idol", artist: "YOASOBI", expectedSec: 213, forbidRe: /karaoke|cover|tv\s*size/i },
  { title: "Yoru ni Kakeru", artist: "YOASOBI", expectedSec: 261, forbidRe: /karaoke|cover|piano/i },
  { title: "KICK BACK", artist: "Kenshi Yonezu", expectedSec: 193, forbidRe: /piano|karaoke|cover/i },
  { title: "Gurenge", artist: "LiSA", expectedSec: 237, forbidRe: /lo-?fi|karaoke|tv\s*size/i },
  { title: "Bling-Bang-Bang-Born", artist: "Creepy Nuts", expectedSec: 168, forbidRe: /first\s+take|karaoke/i },
  { title: "unravel", artist: "TK from Ling tosite sigure", expectedSec: 240, forbidRe: /karaoke|piano|tv\s*size/i },

  // Explicit user opt-ins (Live / Piano artist)
  { title: "Idiot Prayer (Live at Alexandra Palace, 2020)", artist: "Nick Cave", expectedSec: 189, forbidRe: /karaoke/i },
  { title: "A Thousand Years", artist: "The Piano Guys", expectedSec: 276, forbidRe: /karaoke/i },
];

async function callAddon(pathAndQuery) {
  if (BASE_URL) {
    return fetch(`${BASE_URL}${pathAndQuery}`, { signal: AbortSignal.timeout(25000) });
  }
  return worker.fetch(new Request(`https://local.test${pathAndQuery}`));
}

async function probeAudioBytes(audioUrl) {
  if (!DO_PROBE || !audioUrl) return "skip";
  try {
    const res = await fetch(audioUrl, {
      headers: { Range: "bytes=0-31" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status !== 200 && res.status !== 206) return `http:${res.status}`;
    const buf = new Uint8Array(await res.arrayBuffer());
    const ascii4 = String.fromCharCode(...buf.slice(0, 4));
    const ftyp = String.fromCharCode(...buf.slice(4, 8));
    if (ascii4 === "fLaC") return "fLaC";
    if (ftyp === "ftyp") return "mp4";
    if (ascii4.startsWith("ID3") || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "mp3";
    return `bytes:${buf.length}`;
  } catch (err) {
    return `err:${err?.name || "fail"}`;
  }
}

async function testTrack(entry) {
  const params = new URLSearchParams({ title: entry.title, artist: entry.artist });
  const t0 = Date.now();
  const sRes = await callAddon(`/search?${params.toString()}`);
  const searchMs = Date.now() - t0;
  if (!sRes.ok) {
    return { entry, ok: false, reason: `search HTTP ${sRes.status}`, searchMs };
  }
  const sJson = await sRes.json();
  const top = sJson.tracks?.[0];
  if (!top) {
    return { entry, ok: false, reason: "0 search results", searchMs };
  }

  const dec = decodeId(top.id) || {};
  const fbCount = Array.isArray(dec.fb) ? dec.fb.length : 0;
  const dur = Number(top.duration) || 0;
  const durDrift = entry.expectedSec && dur > 0 ? Math.abs(dur - entry.expectedSec) : 0;
  const metaText = `${top.title || ""} | ${top.artist || ""} | ${top.album || ""}`;
  if (entry.forbidRe && entry.forbidRe.test(metaText)) {
    return { entry, ok: false, reason: `trap match: "${top.title}" (${top.album || top.artist})`, searchMs, top };
  }
  if (entry.expectedSec && dur > 0 && durDrift > 12) {
    return { entry, ok: false, reason: `duration drift ${dur}s vs ${entry.expectedSec}s`, searchMs, top };
  }

  const modes = CHECK_STRICT
    ? ["auto", "hires&atmos=auto", "strict"]
    : ["auto", "hires&atmos=auto"];
  const streamOut = {};
  for (const mode of modes) {
    const qs = mode.includes("=") ? `quality=${mode}` : `quality=${mode}`;
    const st0 = Date.now();
    const r = await callAddon(`/stream/${encodeURIComponent(top.id)}?${qs}`);
    const ms = Date.now() - st0;
    if (!r.ok) {
      streamOut[mode] = { ok: false, status: r.status, ms };
    } else {
      const data = await r.json();
      const magic = await probeAudioBytes(data.url);
      streamOut[mode] = {
        ok: true,
        ms,
        codec: data.codec || "",
        bitDepth: data.bitDepth || 0,
        sampleRate: data.sampleRate || 0,
        quality: data.quality || "",
        magic,
      };
    }
  }

  const allOk = Object.values(streamOut).every((s) => s.ok && !String(s.magic).startsWith("http:") && !String(s.magic).startsWith("err:"));
  return {
    entry,
    ok: allOk,
    reason: allOk ? "" : "stream/probe failure",
    searchMs,
    src: dec.s || "?",
    fbCount,
    top,
    streamOut,
  };
}

const list = LIMIT > 0 ? YTM_TRACKS.slice(0, LIMIT) : YTM_TRACKS;
console.log(`Live YouTube Music coverage (${list.length} tracks) -> ${BASE_URL || "local worker.fetch"}`);

const results = [];
for (const entry of list) {
  const r = await testTrack(entry);
  results.push(r);
  const auto = r.streamOut?.auto;
  const hr = r.streamOut?.["hires&atmos=auto"];
  const fmt = hr?.ok
    ? hr.codec === "eac3-joc"
      ? "Atmos"
      : `${hr.bitDepth || "?"}b/${Math.round((hr.sampleRate || 0) / 1000)}k`
    : auto?.ok
      ? `${auto.bitDepth || "?"}b/${Math.round((auto.sampleRate || 0) / 1000)}k`
      : "FAIL";
  const status = r.ok ? "PASS" : "FAIL";
  const detail = r.ok
    ? `[${r.src}+${r.fbCount}fb] ${fmt} (${r.searchMs}ms search, ${hr?.ms ?? auto?.ms ?? 0}ms stream, ${hr?.magic || auto?.magic})`
    : r.reason;
  console.log(`${status} | ${entry.title} — ${entry.artist} :: ${detail}`);
}

const passed = results.filter((r) => r.ok).length;
const atmos = results.filter((r) => r.streamOut?.["hires&atmos=auto"]?.codec === "eac3-joc").length;
const hires = results.filter((r) => (r.streamOut?.["hires&atmos=auto"]?.bitDepth || 0) >= 24).length;
const avgSearch = Math.round(results.reduce((s, r) => s + r.searchMs, 0) / Math.max(1, results.length));
console.log(`\nScorecard: ${passed}/${results.length} passed | Hi-Res 24-bit: ${hires} | Dolby Atmos: ${atmos} | Avg search: ${avgSearch}ms`);
if (passed < results.length) process.exitCode = 1;
