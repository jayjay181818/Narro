// The MP3 encoder for exports, in a worker of its own (see audio-export.js workerEncoder). Built
// unminified into dist/export-worker.js, the only file that holds lamejs (LGPL-3.0), so it can be
// swapped for another build of it.
import { createMp3Encoder } from './mp3-encoder.js';

let encoder = null;

self.onmessage = ({ data }) => {
  const { id, type } = data;
  try {
    let bytes;
    if (type === 'start') {
      encoder = createMp3Encoder({ sampleRate: data.sampleRate, kbps: data.kbps });
      bytes = new Uint8Array(0);
    } else if (type === 'encode') {
      bytes = encoder.encode(data.samples);
    } else if (type === 'flush') {
      bytes = encoder.flush();
      encoder = null;
    } else {
      throw new Error(`Unknown request: ${type}`);
    }
    self.postMessage({ id, bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
