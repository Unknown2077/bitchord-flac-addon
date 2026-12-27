export function buildFlacHeader({ sampleRate = 96000, channels = 2, bitDepth = 24, totalSamples = 96000 * 180 }) {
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
