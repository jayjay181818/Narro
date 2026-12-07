// The export written to a file as it's made: exportAudio (audio-export.js) with its sink, the file in
// Tellry's private storage (export-file.js, on a stand-in folder here), the offscreen document's
// runner (export-runner.js) with what an export leaves unfinished, and single-attempt requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportAudio, BLOCK_PAUSE } from '../src/audio-export.js';
import { createMp3Encoder, mp3Frames, EXPORT_SAMPLE_RATE } from '../src/mp3-encoder.js';
import { createExportFile, clearExportFiles, removeExportFile, exportFileName, exportFileSizes } from '../src/export-file.js';
import { createExportRunner, KEEP_MS } from '../src/export-runner.js';
import { synthesize } from '../src/engines.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

const tone = (seconds, rate = EXPORT_SAMPLE_RATE) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / rate));
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
};
const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });

// A stand-in for an OPFS folder: a file's bytes appear only when its writable stream is closed,
// as with FileSystemWritableFileStream; until then they're in a swap file.
function fakeFolder({ failCreate = false } = {}) {
  const files = new Map();
  const swaps = new Map();
  const folder = {
    files, swaps,
    async getFileHandle(name, { create = false } = {}) {
      if (!files.has(name)) {
        if (!create) throw notFound();
        files.set(name, new Uint8Array(0));
      }
      return {
        async createWritable() {
          if (failCreate) throw new Error('No space left.');
          const pieces = [];
          swaps.set(`${name}.crswap`, pieces);
          return {
            async write(bytes) { pieces.push(new Uint8Array(bytes)); },
            async close() { files.set(name, concat(pieces)); swaps.delete(`${name}.crswap`); },
            async abort() { swaps.delete(`${name}.crswap`); },
          };
        },
        async getFile() {
          if (!files.has(name)) throw notFound();
          return new File([files.get(name)], name, { type: '' });
        },
      };
    },
    async removeEntry(name) {
      if (files.delete(name) || swaps.delete(name)) return;
      throw notFound();
    },
    async *keys() { yield* [...files.keys(), ...swaps.keys()]; },
    async *entries() {
      for (const name of [...files.keys()]) yield [name, { kind: 'file', getFile: async () => new File([files.get(name)], name) }];
    },
  };
  return folder;
}

// The real encoder behind the worker's async interface, counting what's asked of it.
function asyncEncoder({ failOn } = {}) {
  const encoder = createMp3Encoder();
  const state = { disposed: false, encoded: 0, flushed: 0 };
  return {
    state,
    encode: async (samples) => {
      if (failOn === ++state.encoded) throw new Error('worker crashed');
      return encoder.encode(samples);
    },
    flush: async () => { state.flushed++; return encoder.flush(); },
    dispose: () => { state.disposed = true; },
  };
}

const clipsOf = (...texts) => texts.map((text, i) => ({ text, newBlock: i === 2 }));

async function run(options) {
  const folder = options.folder ?? fakeFolder();
  const sink = await createExportFile(folder, 'export-1');
  const encoder = options.encoder ?? asyncEncoder();
  const asked = [];
  const order = [];
  const outcome = await exportAudio({
    clips: options.clips ?? clipsOf('One', 'Two', 'Three'),
    sampleRate: EXPORT_SAMPLE_RATE,
    sink: options.wrapSink ? options.wrapSink(sink, order) : sink,
    encoder,
    signal: options.signal,
    beforeClip: async (clip) => { order.push(`check ${clip.index}`); await options.beforeClip?.(clip); },
    getClip: async (text, signal) => { order.push(`get ${text}`); asked.push(text); return options.getClip ? options.getClip(text, signal) : new Blob([text]); },
    decode: options.decode ?? (async () => tone(0.5)),
    onProgress: options.onProgress,
  });
  return { outcome, folder, asked, order, encoder };
}

const bytesOf = async (file) => new Uint8Array(await file.arrayBuffer());

// --- exportAudio, written clip by clip ------------------------------------------------------------

test('an export is written to its file clip by clip, and the file is one clean MP3', async () => {
  const progress = [];
  const { outcome, folder, order, encoder } = await run({
    onProgress: (p) => progress.push(p),
    wrapSink: (sink, order) => ({ ...sink, write: async (b) => { if (b.byteLength) order.push('write'); return sink.write(b); } }),
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual([outcome.completedClips, outcome.totalClips], [3, 3]);
  const expected = 1.5 + BLOCK_PAUSE;
  assert.ok(Math.abs(outcome.seconds - expected) < 1e-9);
  // Each clip is checked, then asked for, then written, before the next is checked.
  assert.deepEqual(order.slice(0, 8), ['check 0', 'get One', 'write', 'check 1', 'get Two', 'write', 'check 2', 'get Three']);
  const bytes = folder.files.get(exportFileName('export-1'));
  assert.equal(outcome.bytes, bytes.byteLength);
  assert.deepEqual(await bytesOf(outcome.file), bytes);
  const info = mp3Frames(bytes);
  assert.ok(info && info.seconds >= expected && info.seconds < expected + 0.2, `${info?.seconds} s`);
  assert.deepEqual(progress.map((p) => [p.completedClips, p.totalClips]), [[1, 3], [2, 3], [3, 3]]);
  assert.equal(encoder.state.disposed, true);
  assert.equal(folder.swaps.size, 0);
});

test('a cancel keeps a playable file of the clips finished, and asks for no more', async () => {
  const controller = new AbortController();
  const { outcome, folder, asked, encoder } = await run({
    clips: clipsOf('a', 'b', 'c', 'd'),
    signal: controller.signal,
    getClip: async (text) => { if (text === 'b') controller.abort(); return new Blob([text]); },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'cancelled');
  assert.deepEqual(asked, ['a', 'b'], 'the clip that had arrived is kept; none after it is asked for');
  assert.deepEqual([outcome.completedClips, outcome.totalClips, outcome.failedClip], [2, 4, 3]);
  assert.ok(Math.abs(outcome.seconds - 1) < 1e-9);
  const bytes = folder.files.get(exportFileName('export-1'));
  assert.equal(outcome.partial.bytes, bytes.byteLength);
  const info = mp3Frames(bytes);
  assert.ok(info && info.seconds >= 1 && info.seconds < 1.2, 'the two clips, flushed to the end');
  assert.equal(encoder.state.flushed, 1);
  assert.equal(encoder.state.disposed, true);
});

test('a refusal before a clip stops there with its code, and keeps what came before', async () => {
  const { outcome, asked, folder } = await run({
    beforeClip: async ({ index }) => { if (index === 2) throw Object.assign(new Error('Over the budget.'), { code: 'over-budget' }); },
  });
  assert.equal(outcome.code, 'over-budget');
  assert.equal(outcome.message, 'Over the budget.');
  assert.deepEqual(asked, ['One', 'Two'], 'the refused clip is never asked for');
  assert.deepEqual([outcome.completedClips, outcome.failedClip], [2, 3]);
  assert.ok(mp3Frames(folder.files.get(exportFileName('export-1'))));
  // A refusal without a code is still typed.
  const plain = await run({ beforeClip: async () => { throw new Error('no'); } });
  assert.equal(plain.outcome.code, 'refused');
});

test('with no clip finished there is no file, whatever stopped it', async () => {
  const stops = {
    refused: { beforeClip: async () => { throw Object.assign(new Error('Locked.'), { code: 'keys-locked' }); } },
    synthesis: { getClip: async () => { throw Object.assign(new Error('OpenAI 500'), { status: 500 }); } },
    decode: { decode: async () => { throw new Error('bad data'); } },
    empty: { decode: async () => new Float32Array(0) },
    encode: { encoder: asyncEncoder({ failOn: 1 }) },
    cancelled: { signal: AbortSignal.abort() },
  };
  const codes = {};
  for (const [name, options] of Object.entries(stops)) {
    const { outcome, folder } = await run(options);
    codes[name] = outcome.code;
    assert.equal(outcome.partial, null, name);
    assert.equal(outcome.completedClips, 0, name);
    assert.equal(outcome.failedClip, 1, name);
    assert.equal(folder.files.size + folder.swaps.size, 0, `${name}: nothing left in the folder`);
  }
  assert.deepEqual(codes, { refused: 'keys-locked', synthesis: 'synthesis', decode: 'decode', empty: 'decode', encode: 'encode', cancelled: 'cancelled' });
});

test('a failure after some clips keeps a playable file of those, saying which clip failed', async () => {
  const synthesis = await run({ getClip: async (text) => { if (text === 'Three') throw Object.assign(new Error('OpenAI 500'), { status: 500 }); return new Blob([text]); } });
  assert.deepEqual([synthesis.outcome.code, synthesis.outcome.failedClip, synthesis.outcome.completedClips], ['synthesis', 3, 2]);
  assert.ok(mp3Frames(await bytesOf(synthesis.outcome.partial.file)).seconds >= 1);
  let decodes = 0;
  const decode = await run({ decode: async () => { if (++decodes === 2) throw new Error('bad'); return tone(0.5); } });
  assert.deepEqual([decode.outcome.code, decode.outcome.failedClip, decode.outcome.completedClips], ['decode', 2, 1]);
  assert.ok(decode.outcome.partial);
  // The encoder gone: what was written stays, without its last flush.
  const encode = await run({ encoder: asyncEncoder({ failOn: 3 }) });
  assert.deepEqual([encode.outcome.code, encode.outcome.completedClips], ['encode', 2]);
  assert.equal(encode.encoder.state.flushed, 0);
  assert.ok(mp3Frames(await bytesOf(encode.outcome.partial.file)));
});

test('a file that cannot be written is dropped, not kept half-written', async () => {
  let writes = 0;
  const { outcome, folder } = await run({
    wrapSink: (sink) => ({ ...sink, write: async (b) => { if (++writes === 2) throw new Error('quota exceeded'); return sink.write(b); } }),
  });
  assert.equal(outcome.code, 'write');
  assert.equal(outcome.partial, null);
  assert.equal(folder.files.size + folder.swaps.size, 0);
});

test('the export holds no clip once it is written: memory stays flat however long it is', { timeout: 60000 }, () => {
  // In its own process, with the GC exposed: 300 clips of 1 MB of MP3 each, measured every 20 MB
  // written. Before, every clip's bytes were kept to the end (300 MB); now each is written and let
  // go, so what's held at the end of the export is what was held near its start.
  const script = `
    const { exportAudio } = await import(${JSON.stringify(new URL('../src/audio-export.js', import.meta.url).href)});
    const held = [];
    let written = 0;
    // Two collections a turn apart: an ArrayBuffer's memory can be given back a moment after the
    // collection that finds it unused, and under load a single pass sometimes measured it as held.
    const sample = async () => {
      globalThis.gc();
      await new Promise((resolve) => setImmediate(resolve));
      globalThis.gc();
      held.push(process.memoryUsage().arrayBuffers / 2 ** 20);
    };
    const outcome = await exportAudio({
      clips: Array.from({ length: 300 }, (_, i) => ({ text: 'clip ' + i })),
      sampleRate: 24000,
      sink: { write: async (b) => { written += b.byteLength; if (written % (20 << 20) < b.byteLength) await sample(); }, close: async () => ({ file: null, bytes: written }), discard: async () => {} },
      encoder: { encode: async () => new Uint8Array(1 << 20).fill(1), flush: async () => new Uint8Array(0) },
      getClip: async () => new Blob(['x']),
      decode: async () => new Float32Array(2400),
      beforeClip: async () => {},
    });
    console.log(JSON.stringify({ ok: outcome.ok, written, held }));
  `;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const { ok, written, held } = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(ok, true);
  assert.equal(written, 300 * 2 ** 20);
  assert.equal(held.length, 15);
  // Kept clips would show as ~300 MB by the end; the margins only allow for a late free under load.
  const peak = Math.max(...held);
  const early = Math.min(...held.slice(0, 3));
  const late = Math.min(...held.slice(-3));
  assert.ok(peak < 64, `${peak.toFixed(1)} MB of array buffers held at the peak, for 300 MB written`);
  assert.ok(late - early < 16, `held ${held.map((m) => m.toFixed(0)).join(', ')} MB: it grows with the export`);
});

// --- The file in private storage --------------------------------------------------------------------

test('an export file is named by its id, finished on close, and deleted on discard or release', async () => {
  const folder = fakeFolder();
  assert.equal(exportFileName('a/b c'), 'a_b_c.mp3');
  const sink = await createExportFile(folder, 'x1');
  await sink.write(new Uint8Array([1, 2]));
  await sink.write(new Uint8Array(0));
  assert.deepEqual(folder.files.get('x1.mp3'), new Uint8Array(0), 'nothing in the file until it is closed');
  const { file, bytes } = await sink.close();
  assert.equal(bytes, 2);
  assert.deepEqual(await bytesOf(file), new Uint8Array([1, 2]));
  await assert.rejects(sink.write(new Uint8Array([3])), /closed/);
  assert.deepEqual(await exportFileSizes(folder), { 'x1.mp3': 2 });
  await removeExportFile(folder, 'x1.mp3');
  await removeExportFile(folder, 'x1.mp3'); // already gone: fine
  assert.equal(folder.files.size, 0);

  const dropped = await createExportFile(folder, 'x2');
  await dropped.write(new Uint8Array([9]));
  await dropped.discard();
  assert.equal(folder.files.size + folder.swaps.size, 0);

  const broken = fakeFolder({ failCreate: true });
  await assert.rejects(createExportFile(broken, 'x3'), /No space/);
  assert.equal(broken.files.size, 0, 'no empty file is left when the file cannot be opened');
});

test('leftovers in the export folder are cleared, keeping only what is asked', async () => {
  const folder = fakeFolder();
  folder.files.set('old.mp3', new Uint8Array(5));
  folder.files.set('keep.mp3', new Uint8Array(1));
  folder.swaps.set('dead.mp3.crswap', []);
  const removed = await clearExportFiles(folder, new Set(['keep.mp3']));
  assert.deepEqual(removed.sort(), ['dead.mp3.crswap', 'old.mp3']);
  assert.deepEqual([...folder.files.keys()], ['keep.mp3']);
  assert.equal(folder.swaps.size, 0);
});

// --- The runner in the offscreen document ---------------------------------------------------------

function runner(options = {}) {
  const folder = fakeFolder();
  const messages = [];
  const urls = new Map();
  const timers = new Map();
  let nextUrl = 0;
  let nextTimer = 0;
  const checks = [];
  const jobs = [];
  const exports = createExportRunner({
    folder: Promise.resolve(folder),
    createSink: options.createSink ?? createExportFile,
    removeFile: removeExportFile,
    makeEncoder: () => asyncEncoder(),
    decode: async () => tone(0.5),
    getClip: async (job, text, signal) => { jobs.push(job); return options.getClip ? options.getClip(job, text, signal) : new Blob([text]); },
    beforeClip: options.noCheck ? undefined : async (exportId, _job, clip) => { checks.push([exportId, clip.index]); await options.beforeClip?.(clip); },
    announce: (m) => messages.push(m),
    urls: {
      create: (file) => { options.createUrl?.(); const url = `blob:test/${++nextUrl}`; urls.set(url, file); return url; },
      revoke: (url) => urls.delete(url),
    },
    sampleRate: EXPORT_SAMPLE_RATE,
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const finished = async (exportId) => {
    for (let i = 0; i < 200; i++) {
      const last = messages.findLast((m) => m.exportId === exportId && (m.type === 'export-done' || m.type === 'export-failed'));
      if (last) return last;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('no end');
  };
  return { exports, folder, messages, urls, timers, checks, jobs, finished };
}

const receipt = { jobId: 'e1', account: 'digest' };

test('a finished export is a URL for its file until released, then both are gone', async () => {
  const r = runner();
  assert.deepEqual(r.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b'), receipt }), { started: true, exportId: 'e1' });
  assert.equal(r.exports.start({ exportId: 'e2', clips: clipsOf('c'), receipt }).code, 'busy');
  const done = await r.finished('e1');
  assert.equal(done.type, 'export-done');
  assert.equal(done.partial, false);
  assert.deepEqual([done.completedClips, done.totalClips, done.mimeType], [2, 2, 'audio/mpeg']);
  assert.ok(r.urls.has(done.url));
  assert.equal(done.bytes, r.folder.files.get('e1.mp3').byteLength);
  assert.deepEqual(r.checks, [['e1', 0], ['e1', 1]]);
  assert.equal(r.exports.status('e1').done, true);
  assert.equal(r.timers.size, 1);
  assert.equal([...r.timers.values()][0].ms, KEEP_MS);
  assert.deepEqual(await r.exports.release('e1'), { released: true });
  assert.equal(r.urls.size, 0, 'the URL is revoked');
  assert.equal(r.folder.files.size, 0, 'the file is deleted');
  assert.equal(r.timers.size, 0);
  assert.deepEqual(r.exports.status('e1'), { unknown: true });
  assert.deepEqual(await r.exports.release('e1'), { released: false });
});

test('an export left alone is released when its time is up', async () => {
  const r = runner();
  r.exports.start({ exportId: 'e1', clips: clipsOf('a'), receipt });
  await r.finished('e1');
  const [timer] = r.timers.values();
  await timer.fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(r.urls.size, 0);
  assert.equal(r.folder.files.size, 0);
});

test('a cancel reports the clips finished and a playable partial file, which is released like any other', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const r = runner({ getClip: async (_s, text) => { if (text === 'c') await gate; return new Blob([text]); } });
  r.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b', 'c', 'd'), receipt });
  for (let i = 0; i < 100 && r.exports.status('e1').completedClips < 2; i++) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(r.exports.status('e1'), { running: true, exportId: 'e1', completedClips: 2, totalClips: 4, seconds: 1 });
  r.exports.cancel('e1');
  release();
  const failed = await r.finished('e1');
  assert.equal(failed.type, 'export-failed');
  assert.equal(failed.code, 'cancelled');
  assert.equal(failed.error, 'The export was cancelled.');
  assert.deepEqual([failed.completedClips, failed.totalClips], [3, 4], 'the clip that had arrived is kept');
  assert.deepEqual([failed.partial.completedClips, failed.partial.totalClips, failed.partial.mimeType], [3, 4, 'audio/mpeg']);
  const file = r.urls.get(failed.partial.url);
  assert.ok(mp3Frames(await bytesOf(file)).seconds >= 1.5);
  assert.equal(r.exports.status('e1').failed, true);
  assert.deepEqual(r.exports.status('e1').partial, failed.partial);
  await r.exports.release('e1');
  assert.equal(r.urls.size + r.folder.files.size, 0);
});

test('a refusal or failure before any clip reports no partial and leaves nothing behind', async () => {
  const refused = runner({ beforeClip: async () => { throw Object.assign(new Error('The keys are locked.'), { code: 'keys-locked' }); } });
  refused.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b'), receipt });
  const report = await refused.finished('e1');
  assert.deepEqual(
    { code: report.code, error: report.error, failedClip: report.failedClip, completedClips: report.completedClips, totalClips: report.totalClips, partial: report.partial },
    { code: 'keys-locked', error: 'The keys are locked.', failedClip: 1, completedClips: 0, totalClips: 2, partial: null },
  );
  assert.equal(refused.folder.files.size + refused.folder.swaps.size + refused.urls.size, 0);
  assert.deepEqual(await refused.exports.release('e1'), { released: true }, 'the report itself can be released');

  const noStorage = runner({ createSink: async () => { throw new Error('OPFS unavailable'); } });
  noStorage.exports.start({ exportId: 'e2', clips: clipsOf('a'), receipt });
  const storage = await noStorage.finished('e2');
  assert.equal(storage.code, 'storage');
  assert.equal(storage.partial, null);
});

// --- Single attempt, and the check in the background ------------------------------------------

test('an export asks a voice service once (singleAttempt): no retry goes round the check before the clip', async () => {
  const settingsFor = (engine, fields) => ({ ...structuredClone(DEFAULT_SETTINGS), engine, [engine]: { ...DEFAULT_SETTINGS[engine], ...fields } });
  const cases = {
    openai: settingsFor('openai', { apiKey: 'sk-test', model: 'gpt-4o-mini-tts' }),
    elevenlabs: settingsFor('elevenlabs', { apiKey: 'xi-test' }),
    gemini: settingsFor('gemini', { apiKey: 'g-test' }),
    openrouter: settingsFor('openrouter', { apiKey: 'sk-or-test', model: 'm', voice: 'v' }),
    localServer: settingsFor('localServer', { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v' }),
  };
  const realFetch = globalThis.fetch;
  try {
    for (const status of [429, 500, 503]) {
      for (const [engine, s] of Object.entries(cases)) {
        let calls = 0;
        globalThis.fetch = async () => { calls++; return new Response('{"error":"busy"}', { status, headers: { 'content-type': 'application/json' } }); };
        await assert.rejects(synthesize(s, 'Hello.', { singleAttempt: true }));
        assert.equal(calls, 1, `${engine} ${status}: one request`);
      }
    }
    // A network failure too.
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new TypeError('Failed to fetch'); };
    await assert.rejects(synthesize(cases.openai, 'Hello.', { singleAttempt: true }));
    assert.equal(calls, 1);
    // Ordinary playback still retries.
    calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('', { status: 503 }); };
    await assert.rejects(synthesize(cases.openai, 'Hello.', { signal: AbortSignal.timeout(20_000) }));
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- What an export leaves unfinished, for quoting the rest -----------------------------------

test('an export that stops early keeps the clips it did not finish, for the service worker only, until released', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const r = runner({ getClip: async (_job, text) => { if (text === 'c') await gate; return new Blob([text]); } });
  const clips = clipsOf('a', 'b', 'c', 'd');
  r.exports.start({ exportId: 'e1', clips, receipt });
  for (let i = 0; i < 100 && r.exports.status('e1').completedClips < 2; i++) await new Promise((res) => setTimeout(res, 5));
  assert.equal(r.exports.remaining('e1'), null, 'nothing while it runs');
  r.exports.cancel('e1');
  release();
  const failed = await r.finished('e1');
  // 'c' had arrived when the cancel came, so it's kept: the rest starts at 'd'.
  assert.deepEqual(r.exports.remaining('e1'), {
    exportId: 'e1', code: 'cancelled', firstClip: 4, savedClips: 3, completedClips: 3, totalClips: 4,
    clips: [{ text: 'd', newBlock: false }],
  });
  // The text goes in no message and no status.
  for (const seen of [...r.messages, r.exports.status('e1')]) assert.ok(!JSON.stringify(seen).includes('"d"'), JSON.stringify(seen));
  assert.equal(failed.partial.completedClips, 3);
  // A copy: changing it changes nothing kept.
  r.exports.remaining('e1').clips[0].text = 'changed';
  assert.equal(r.exports.remaining('e1').clips[0].text, 'd');
  await r.exports.release('e1');
  assert.equal(r.exports.remaining('e1'), null, 'gone with the release');
});

test('what is left after a refusal at the first clip is every clip; a finished export leaves nothing; expiry clears it', async () => {
  const refused = runner({ getClip: async () => { throw Object.assign(new Error('Export needs renewed authorisation.'), { code: 'quote-changed' }); } });
  refused.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b', 'c'), receipt });
  const report = await refused.finished('e1');
  assert.deepEqual([report.code, report.failedClip, report.partial], ['quote-changed', 1, null]);
  assert.deepEqual(refused.exports.remaining('e1').clips.map((c) => c.text), ['a', 'b', 'c']);
  assert.deepEqual([refused.exports.remaining('e1').firstClip, refused.exports.remaining('e1').code], [1, 'quote-changed']);
  const [timer] = refused.timers.values();
  await timer.fn();
  assert.equal(refused.exports.remaining('e1'), null, 'gone when the export expires');

  const whole = runner();
  whole.exports.start({ exportId: 'e2', clips: clipsOf('a', 'b'), receipt });
  assert.equal((await whole.finished('e2')).type, 'export-done');
  assert.equal(whole.exports.remaining('e2'), null);
  assert.equal(whole.exports.remaining('nope'), null);
});

test('clips that were made but could not be written are in what is left, so nothing is lost from a requote', async () => {
  let writes = 0;
  const r = runner({
    createSink: async (folder, exportId) => {
      const sink = await createExportFile(folder, exportId);
      return { ...sink, write: async (b) => { if (b.byteLength && ++writes === 3) throw new Error('quota exceeded'); return sink.write(b); } };
    },
  });
  r.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b', 'c', 'd'), receipt });
  const report = await r.finished('e1');
  assert.deepEqual([report.code, report.completedClips, report.partial], ['write', 2, null]);
  const left = r.exports.remaining('e1');
  assert.deepEqual([left.firstClip, left.savedClips, left.completedClips], [1, 0, 2]);
  assert.deepEqual(left.clips.map((c) => c.text), ['a', 'b', 'c', 'd']);
  assert.equal(r.folder.files.size + r.folder.swaps.size, 0);
});

test('each clip is asked for with the export job it was started with', async () => {
  const r = runner({ noCheck: true });
  r.exports.start({ exportId: 'e1', clips: clipsOf('a', 'b'), receipt });
  await r.finished('e1');
  assert.equal(r.jobs.length, 2);
  assert.ok(r.jobs.every((job) => job.receipt === receipt && job.exportId === 'e1'));
  assert.equal(r.checks.length, 0, 'no separate check when none is given');
});

test('a cancel does not wait for a check that has not answered', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const outcome = exportAudio({
    clips: clipsOf('a', 'b'), sampleRate: EXPORT_SAMPLE_RATE, signal: controller.signal,
    sink: { write: async () => {}, close: async () => ({}), discard: async () => {} },
    encoder: asyncEncoder(), decode: async () => tone(0.1), getClip: async () => new Blob(['x']),
    beforeClip: () => new Promise(() => {}), // never answers
  });
  setTimeout(() => controller.abort(), 20);
  const result = await outcome;
  assert.deepEqual([result.code, result.completedClips, result.partial], ['cancelled', 0, null]);
});

test('an export the runner could not finish for an unexpected reason still reports, and is kept to release', async () => {
  const r = runner({ createUrl: () => { throw new Error('URL.createObjectURL failed'); } });
  r.exports.start({ exportId: 'e1', clips: clipsOf('a'), receipt });
  const report = await r.finished('e1');
  assert.deepEqual([report.type, report.code, report.detail], ['export-failed', 'failed', 'URL.createObjectURL failed']);
  assert.equal(r.exports.status('e1').failed, true, 'a status, not unknown');
  assert.equal(r.exports.running, null);
  assert.deepEqual(await r.exports.release('e1'), { released: true });
});
