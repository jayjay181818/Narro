// MP3 encoding for exported audio: mono Float32 samples in, MP3 bytes out, a piece at a time so a
// long export never holds all its samples at once. Uses lamejs (LGPL-3.0), which is built only into
// the export worker (export-worker.js), a file of its own, never into Tellry's other code.
import { Mp3Encoder } from '@breezystack/lamejs';
import { EXPORT_SAMPLE_RATE, EXPORT_KBPS } from './audio-export.js';

export { EXPORT_SAMPLE_RATE, EXPORT_KBPS };
const FRAME = 1152; // samples in one MPEG frame; lamejs is fed whole multiples of it

// lamejs answers with an Int8Array view of a buffer it reuses: copy the bytes out as unsigned.
const bytesOf = (out) => (out?.length ? new Uint8Array(out.buffer, out.byteOffset, out.length).slice() : new Uint8Array(0));

function toInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0;
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * An encoder for mono audio at `sampleRate`. encode(samples) takes Float32 samples (-1..1; NaN
 * counts as silence) and returns the MP3 bytes ready so far; flush() returns the rest. After
 * flush() it can't be used again.
 */
export function createMp3Encoder({ sampleRate = EXPORT_SAMPLE_RATE, kbps = EXPORT_KBPS } = {}) {
  const lame = new Mp3Encoder(1, sampleRate, kbps);
  let pending = new Int16Array(0); // samples short of a whole frame, kept for the next call
  let done = false;
  const encodeFrames = (pcm) => {
    const parts = [];
    for (let at = 0; at < pcm.length; at += FRAME) parts.push(bytesOf(lame.encodeBuffer(pcm.subarray(at, at + FRAME))));
    return join(parts);
  };
  return {
    encode(samples) {
      if (done) throw new Error('The MP3 encoder has finished.');
      const pcm = toInt16(samples);
      const all = new Int16Array(pending.length + pcm.length);
      all.set(pending);
      all.set(pcm, pending.length);
      const whole = all.length - (all.length % FRAME);
      pending = all.slice(whole);
      return encodeFrames(all.subarray(0, whole));
    },
    flush() {
      if (done) throw new Error('The MP3 encoder has finished.');
      done = true;
      const tail = pending.length ? encodeFrames(pending) : new Uint8Array(0);
      pending = new Int16Array(0);
      return join([tail, bytesOf(lame.flush())]);
    },
  };
}

function join(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// --- Reading MP3 frame headers, to check what was made -------------------------------------------

const BITRATES = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000] };

/**
 * The MPEG Layer III frames in `bytes`, walked header to header: { frames, sampleRate, seconds },
 * or null if they don't run cleanly from start to end (a leading ID3 tag is skipped).
 */
export function mp3Frames(bytes) {
  let at = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    at = 10 + ((bytes[6] & 0x7f) << 21 | (bytes[7] & 0x7f) << 14 | (bytes[8] & 0x7f) << 7 | (bytes[9] & 0x7f));
  }
  let frames = 0;
  let sampleRate = 0;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) return null;
    const version = (bytes[at + 1] >> 3) & 3; // 3: MPEG-1, 2: MPEG-2
    const layer = (bytes[at + 1] >> 1) & 3; // 1: Layer III
    if (layer !== 1 || (version !== 3 && version !== 2)) return null;
    const mpeg = version === 3 ? 1 : 2;
    const kbps = BITRATES[mpeg][bytes[at + 2] >> 4];
    const rate = RATES[mpeg][(bytes[at + 2] >> 2) & 3];
    if (!kbps || !rate) return null;
    const padding = (bytes[at + 2] >> 1) & 1;
    const length = Math.floor(((mpeg === 1 ? 144 : 72) * kbps * 1000) / rate) + padding;
    sampleRate = rate;
    frames++;
    at += length;
  }
  if (at !== bytes.length || !frames) return null;
  const perFrame = sampleRate >= 32000 ? 1152 : 576;
  return { frames, sampleRate, seconds: (frames * perFrame) / sampleRate };
}
