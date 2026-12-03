// Exports a reading list as one MP3: each clip is synthesized (or taken from the player's cache),
// decoded to mono samples at one rate, and encoded in a worker as it arrives, so the result is one
// clean MP3 whatever each voice sends (MP3, WAV, PCM). Between blocks it leaves the pause a reader takes.
//
// exportAudio() takes its parts as arguments, so the tests can run it without a browser; the
// offscreen document passes the real ones (synthesize, decodeToMono, workerEncoder).

export const EXPORT_SAMPLE_RATE = 24000; // speech needs no more; MPEG-2 Layer III
export const EXPORT_KBPS = 64;
export const BLOCK_PAUSE = 0.25; // seconds of silence between blocks, as when reading (content.js)

export const cancelled = () => Object.assign(new Error('The export was cancelled.'), { code: 'cancelled', cancelled: true });

const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

// `promise`, or a cancelled error as soon as `signal` aborts, whichever comes first.
export function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Speaks `clips` ([{ text, newBlock }]) into one MP3, written to `sink` as it's made: no clip's audio
 * or encoding is kept once it's written, so memory doesn't grow with the length of the export.
 *
 * For each clip in turn:
 *   beforeClip({ index, total, text, newBlock }): may this clip be asked for? It's called
 *     immediately before the clip is requested, every time, and rejecting refuses it: the export
 *     stops there, with the rejection's `code` (or 'refused'). Nothing asks for a clip without it,
 *     and a clip is asked for once (getClip has to make a single attempt; see synthesize `once`).
 *   getClip(text, signal) → the clip's audio, a Blob (any format decode() reads: WAV, MP3, …).
 *   decode(blob) → its Float32 samples at `sampleRate`.
 *   encoder.encode(samples) → MP3 bytes; the clip and the pause before a new block go in as one.
 *   sink.write(bytes).
 * onProgress({ done, total, seconds, completedClips, totalClips }) follows each clip written.
 * `signal` cancels: no clip after it is asked for, and a check still waiting for its answer is left.
 * A clip that had already arrived is kept.
 *
 * Never rejects: resolves with the outcome.
 *   { ok: true, completedClips, totalClips, seconds, bytes, file }  file: what sink.close() gave
 *   { ok: false, code, message, detail?, failedClip, completedClips, totalClips, seconds,
 *     partial: { file, bytes } | null }
 * failedClip is the 1-based number of the clip it stopped at (null when it stopped after the last).
 * On a stop after one or more clips were written, the encoder is flushed and the file closed: a
 * playable MP3 of those clips (`partial`). With none written, the file is discarded and partial is
 * null. sink is { write(bytes), close() → { file, bytes }, discard() }.
 */
export async function exportAudio({ clips, getClip, decode, encoder, sink, sampleRate, signal, onProgress, beforeClip }) {
  const total = clips.length;
  let completed = 0;
  let samples = 0;
  let encoderBroken = false;
  const seconds = () => samples / sampleRate;
  try {
    for (let i = 0; i < total; i++) {
      if (signal?.aborted) throw cancelled();
      const { text, newBlock = false } = clips[i];
      try {
        // A cancel doesn't wait for the answer.
        await untilAborted(Promise.resolve(beforeClip?.({ index: i, total, text, newBlock })), signal);
      } catch (error) {
        if (signal?.aborted || error?.cancelled) throw cancelled();
        throw failure(error?.code || 'refused', error?.message || `Clip ${i + 1} of ${total} wasn't allowed.`, { failedClip: i + 1, detail: error?.detail });
      }
      if (signal?.aborted) throw cancelled();
      let blob;
      try {
        blob = await getClip(text, signal);
      } catch (error) {
        if (signal?.aborted || error?.cancelled || error?.code === 'cancelled') throw cancelled();
        throw Object.assign(error, { code: error.code || 'synthesis', failedClip: i + 1 });
      }
      let pcm;
      try {
        pcm = await decode(blob);
      } catch (error) {
        throw failure('decode', `Clip ${i + 1} of ${total} couldn't be decoded (${error.message}).`, { failedClip: i + 1 });
      }
      blob = null;
      if (!pcm?.length) throw failure('decode', `Clip ${i + 1} of ${total} has no audio.`, { failedClip: i + 1 });
      // The pause before a new block and the clip go to the encoder together, so a clip is either
      // all in the file or not at all. Lengths are counted first: the worker takes the buffer.
      const gap = i > 0 && newBlock ? Math.round(sampleRate * BLOCK_PAUSE) : 0;
      let input = pcm;
      if (gap) {
        input = new Float32Array(gap + pcm.length);
        input.set(pcm, gap);
      }
      pcm = null;
      const length = input.length;
      let bytes;
      try {
        bytes = await encoder.encode(input);
      } catch (error) {
        encoderBroken = true;
        throw failure('encode', `The MP3 encoder failed at clip ${i + 1} of ${total} (${error.message}).`, { failedClip: i + 1 });
      }
      input = null;
      try {
        await sink.write(bytes);
      } catch (error) {
        throw failure('write', `The MP3 file couldn't be written (${error.message}).`, { failedClip: i + 1, unwritable: true });
      }
      samples += length;
      completed++;
      onProgress?.({ done: completed, total, seconds: seconds(), completedClips: completed, totalClips: total });
    }
    let closed;
    try {
      encoderBroken = true; // flushed: nothing more to come from it
      await sink.write(await encoder.flush());
      closed = await sink.close();
    } catch (error) {
      throw failure('write', `The MP3 file couldn't be finished (${error.message}).`, { failedClip: null, unwritable: true });
    }
    return { ok: true, completedClips: completed, totalClips: total, seconds: seconds(), bytes: closed.bytes, file: closed.file };
  } catch (error) {
    const code = error?.code || 'failed';
    const outcome = {
      ok: false, code, message: code === 'cancelled' ? 'The export was cancelled.' : error?.message || String(error),
      detail: error?.detail, failedClip: error?.failedClip ?? (completed < total ? completed + 1 : null),
      completedClips: completed, totalClips: total, seconds: seconds(), partial: null,
    };
    // What was written is whole clips; the encoder still holds the end of the last one.
    if (completed > 0 && !error?.unwritable) {
      try {
        if (!encoderBroken) await sink.write(await encoder.flush());
        outcome.partial = await sink.close();
      } catch {
        outcome.partial = null;
      }
    }
    if (!outcome.partial) {
      try {
        await sink.discard?.();
      } catch {}
    }
    return outcome;
  } finally {
    encoder.dispose?.();
  }
}

/** Mixes decoded audio (an AudioBuffer) down to one channel. */
export function toMono(buffer) {
  const channels = buffer.numberOfChannels;
  if (channels === 1) return buffer.getChannelData(0).slice();
  const out = new Float32Array(buffer.length);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += data[i] / channels;
  }
  return out;
}

/** Decodes a clip to mono samples at `sampleRate`: decodeAudioData resamples to its context's rate. */
export async function decodeToMono(blob, sampleRate) {
  const context = new OfflineAudioContext(1, 1, sampleRate);
  return toMono(await context.decodeAudioData(await blob.arrayBuffer()));
}

/**
 * The MP3 encoder running in its worker (export-worker.js, at `url`): the same calls as
 * createMp3Encoder, but each resolves with its bytes. dispose() ends the worker.
 */
export function workerEncoder(url, { sampleRate, kbps }) {
  const worker = new Worker(url, { type: 'module' });
  const waiting = new Map();
  let nextId = 0;
  let failure = null;
  worker.onmessage = ({ data }) => {
    const p = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) p?.reject(new Error(data.error));
    else p?.resolve(data.bytes);
  };
  worker.onerror = (event) => {
    failure = new Error(`The MP3 encoder failed: ${event.message || 'unknown error'}`);
    for (const p of waiting.values()) p.reject(failure);
    waiting.clear();
  };
  const call = (type, samples) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, type, samples, sampleRate, kbps }, samples ? [samples.buffer] : []);
  });
  call('start');
  return {
    encode: (samples) => call('encode', samples),
    flush: () => call('flush'),
    dispose: () => {
      worker.terminate();
      for (const p of waiting.values()) p.reject(cancelled());
      waiting.clear();
    },
  };
}
