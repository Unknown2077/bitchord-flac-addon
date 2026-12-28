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
