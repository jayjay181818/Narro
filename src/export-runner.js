// The offscreen document's exports: one at a time, each written to a file as it's made
// (export-file.js) by exportAudio (audio-export.js), then kept as a blob: URL for Tellry's pages until
// released or KEEP_MS later, when the URL is revoked and the file deleted. An export that stops
// early (cancelled, refused, failed) keeps a playable file of the clips it finished, when there
// were any; with none finished there's no file.
//
// Messages to Tellry's pages (`announce`, target 'export'):
//   export-progress { exportId, done, total, completedClips, totalClips, seconds }
//   export-done     { exportId, url, bytes, seconds, mimeType, completedClips, totalClips, partial: false }
//   export-failed   { exportId, code, error, detail?, failedClip, completedClips, totalClips, seconds,
//                     partial: { url, bytes, seconds, mimeType, completedClips, totalClips } | null }
// status(exportId) gives the same: { running: true, … } while it runs, then the export-done fields
// with done: true, or the export-failed fields with failed: true, or { unknown: true }.
//
// remaining(exportId): the clips an export that stopped early didn't finish, for quoting exactly the
// rest. They're kept only in this record, never in a message or a status, and go with it when the
// export is released or expires. For the service worker alone (offscreen.js checks the sender).
//
// codes: 'cancelled'; 'storage' (no file could be made); 'decode', 'encode', 'write'; 'synthesis'
// or the voice's own code; and whatever code beforeClip refuses with ('refused' if none).
//
// Its parts are passed in (offscreen.js), so the tests can run it without a browser.
import { exportAudio } from './audio-export.js';

export const MIME_TYPE = 'audio/mpeg';
export const KEEP_MS = 60 * 60 * 1000;

const busy = () => ({ error: 'An export is already running.', code: 'busy' });
const STOPPED = { error: 'The export stopped unexpectedly.', code: 'failed' };

/**
 * folder: a promise of the export directory, after leftovers were cleared.
 * createSink(folder, exportId) → the sink for exportAudio (export-file.js createExportFile).
 * removeFile(folder, name): deletes a finished export's file.
 * makeEncoder() → a new MP3 encoder (workerEncoder). decode(blob) → samples at sampleRate.
 * getClip(job, text, signal) → a clip's audio, asked for in one attempt. `job`: the start message,
 *   as it came (offscreen.js: its receipt, for the check before each clip).
 * beforeClip(exportId, job, { index, total, text, newBlock }): optional, a check before each clip,
 *   ahead of getClip; rejecting stops the export with the rejection's code.
 * announce(message). urls: { create(file) → url, revoke(url) }. setTimer/clearTimer: for KEEP_MS.
 */
export function createExportRunner({
  folder, createSink, removeFile, makeEncoder, decode, getClip, beforeClip, announce, urls, sampleRate,
  keepMs = KEEP_MS, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let running = null; // { exportId, controller, completedClips, totalClips, seconds }
  const finished = new Map(); // exportId -> { status, url, name, timer, remaining }

  function keep(exportId, status, url, name, remaining = null) {
    const timer = setTimer(() => release(exportId), keepMs);
    finished.set(exportId, { status, url, name, timer, remaining });
  }

  async function run(state, clips, job, released) {
    const { exportId, controller } = state;
    let sink;
    let outcome;
    try {
      await released; // an old file under the same name is gone before this one is made
      sink = await createSink(await folder, exportId);
    } catch (error) {
      outcome = {
        ok: false, code: 'storage', message: `The export file couldn't be made (${error?.message || error}).`,
        failedClip: clips.length ? 1 : null, completedClips: 0, totalClips: clips.length, seconds: 0, partial: null,
      };
    }
    outcome ??= await exportAudio({
      clips, sink, sampleRate, signal: controller.signal, decode,
      encoder: makeEncoder(),
      getClip: (text, signal) => getClip(job, text, signal),
      beforeClip: beforeClip && ((clip) => beforeClip(exportId, job, clip)),
      onProgress: (progress) => {
        Object.assign(state, { completedClips: progress.completedClips, seconds: progress.seconds });
        announce({ type: 'export-progress', exportId, ...progress });
      },
    });
    const counts = { completedClips: outcome.completedClips, totalClips: outcome.totalClips, seconds: outcome.seconds };
    if (outcome.ok) {
      const url = urls.create(outcome.file);
      const status = { exportId, url, bytes: outcome.bytes, mimeType: MIME_TYPE, ...counts, partial: false };
      keep(exportId, { done: true, ...status }, url, sink.name);
      announce({ type: 'export-done', ...status });
      return;
    }
    // A cancel wins over whatever the stop looked like from inside (an aborted request, say).
    const code = controller.signal.aborted ? 'cancelled' : outcome.code;
    let partial = null;
    let url = null;
    if (outcome.partial) {
      url = urls.create(outcome.partial.file);
      partial = { url, bytes: outcome.partial.bytes, mimeType: MIME_TYPE, ...counts };
    }
    const status = {
      exportId, code, error: code === 'cancelled' ? 'The export was cancelled.' : outcome.message,
      detail: outcome.detail, failedClip: outcome.failedClip, ...counts, partial,
    };
    // The rest is everything not in the partial file: with no file (none finished, or it couldn't be
    // written), that's every clip, even ones that were made.
    const saved = partial ? outcome.completedClips : 0;
    const rest = { saved, clips: clips.slice(saved).map(({ text, newBlock = false }) => ({ text, newBlock: !!newBlock })) };
    keep(exportId, { failed: true, ...status }, url, partial ? sink.name : null, rest);
    announce({ type: 'export-failed', ...status });
  }

  /**
   * Starts exporting `clips` ([{ text, newBlock }]), unless one is running. The rest of the message
   * is the job, handed to getClip as it is.
   */
  function start(message) {
    if (running) return busy();
    const { exportId, clips } = message ?? {};
    if (typeof exportId !== 'string' || !exportId || !Array.isArray(clips)) return { error: 'Nothing to export.', code: 'invalid' };
    const released = release(exportId); // an old result under the same id
    const state = { exportId, controller: new AbortController(), completedClips: 0, totalClips: clips.length, seconds: 0 };
    running = state;
    announce({ type: 'export-progress', exportId, done: 0, total: clips.length, completedClips: 0, totalClips: clips.length, seconds: 0 });
    const done = run(state, clips, message, released)
      .catch((error) => {
        // Not expected: exportAudio resolves every outcome. Reported, and kept like any other.
        const status = { exportId, ...STOPPED, detail: error?.message || String(error), failedClip: null, completedClips: state.completedClips, totalClips: state.totalClips, seconds: state.seconds, partial: null };
        if (!finished.has(exportId)) keep(exportId, { failed: true, ...status }, null, null, null);
        announce({ type: 'export-failed', ...status });
      })
      .finally(() => {
        if (running === state) running = null;
      });
    state.done = done;
    return { started: true, exportId };
  }

  /** Cancels the running export (any, without an id). */
  function cancel(exportId) {
    if (running && (!exportId || running.exportId === exportId)) running.controller.abort();
  }

  function status(exportId) {
    if (running?.exportId === exportId) {
      const { completedClips, totalClips, seconds } = running;
      return { running: true, exportId, completedClips, totalClips, seconds };
    }
    return finished.get(exportId)?.status ?? { unknown: true };
  }

  /**
   * The clips of an export that stopped early that aren't in its partial file, in order:
   * { exportId, code, firstClip, savedClips, completedClips, totalClips, clips: [{ text, newBlock }] }
   * savedClips: the clips in the partial file (0 with none); firstClip (1-based) = savedClips + 1.
   * completedClips can be more than savedClips when the file couldn't be written. null: unknown,
   * released, expired, running or finished whole.
   */
  function remaining(exportId) {
    const entry = finished.get(exportId);
    if (!entry?.remaining) return null;
    const { code, completedClips, totalClips } = entry.status;
    const { saved, clips } = entry.remaining;
    return { exportId, code, firstClip: saved + 1, savedClips: saved, completedClips, totalClips, clips: clips.map((c) => ({ ...c })) };
  }

  /** Revokes a finished export's URL and deletes its file. Resolves { released }. */
  async function release(exportId) {
    const entry = finished.get(exportId);
    if (!entry) return { released: false };
    finished.delete(exportId);
    clearTimer(entry.timer);
    if (entry.url) urls.revoke(entry.url);
    if (entry.name) {
      try {
        await removeFile(await folder, entry.name);
      } catch {}
    }
    return { released: true };
  }

  return { start, cancel, status, remaining, release, get running() { return running; } };
}
