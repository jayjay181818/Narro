// Exercises the 2.0 backends in a built checkout with Chrome for Testing: word timings, the reading
// queue, PDF text and MP3 export. Puppeteer makes a temporary browser profile; host names other
// than 127.0.0.1 resolve to nothing, so no request can reach a real voice service. Only synthetic
// pages, a synthetic PDF and the loopback mock speech server are used.
//
//   CHROME_FOR_TESTING=<path to chrome> node scripts/smoke-backends.mjs [dist] [--long]
// --long also runs an export that takes over 30 seconds with no audio playing, to check Chrome
// keeps the offscreen document open for it. --memory exports 30 minutes of audio and samples the
// offscreen document's memory as it goes.
import assert from 'node:assert/strict';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch as launchBrowser } from './smoke-browser.mjs';
import { startMockServer } from './mock-speech-server.mjs';
import { makePdf } from '../test/pdf-fixture.js';

const executablePath = process.env.CHROME_FOR_TESTING;
if (!executablePath) throw new Error('Set CHROME_FOR_TESTING to the Chrome for Testing executable.');
const dist = resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) || 'dist');
const long = process.argv.includes('--long');
const memory = process.argv.includes('--memory');

const PDF = makePdf([
  [[72, 700, 12, 'The first page of a synthetic PDF. It has two sentences.']],
  [[72, 700, 12, 'The second page carries on here.']],
]);
const page = (text) => `<!doctype html><html lang="en"><head><title>${text}</title></head><body><main><p>${text}</p></main></body></html>`;

// Pages for the queue, and the PDF, on loopback. CORS is open so the PDF can be fetched without host access.
// /endless.pdf answers without Content-Length and never ends. `endless` has an entry for each
// request for it (Chrome asks with cookies, then without): the bytes handed to the socket, and
// whether the client went away.
function startSiteServer() {
  const endless = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://site').pathname;
    const headers = { 'access-control-allow-origin': '*' };
    if (path === '/endless.pdf') {
      const request = { written: 0, closed: false };
      endless.push(request);
      res.on('close', () => (request.closed = true));
      res.writeHead(200, { ...headers, 'content-type': 'application/pdf' });
      const piece = Buffer.alloc(1024 * 1024, 0x20);
      const pump = () => {
        while (!request.closed) {
          request.written += piece.length;
          if (!res.write(piece)) return res.once('drain', pump);
        }
      };
      return pump();
    }
    if (path === '/book.pdf') return res.writeHead(200, { ...headers, 'content-type': 'application/pdf' }).end(Buffer.from(PDF));
    if (path === '/one.html') return res.writeHead(200, { ...headers, 'content-type': 'text/html' }).end(page('The first queued page is short.'));
    if (path === '/two.html') return res.writeHead(200, { ...headers, 'content-type': 'text/html' }).end(page('The second queued page is short too.'));
    res.writeHead(404).end();
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    url: `http://127.0.0.1:${server.address().port}`,
    endless,
    close: () => new Promise((closed) => { server.closeAllConnections(); server.close(closed); }),
  })));
}

// A copy of the build that may access 127.0.0.1, as if the permission had been granted.
function withLoopbackAccess(from) {
  const dir = mkdtempSync(join(tmpdir(), 'narro-smoke-'));
  cpSync(from, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

const launch = (extensionDir) => launchBrowser(executablePath, extensionDir);

// Sets the settings, waits out any save the settings page makes in answer, and checks they held.
async function useSettings(options, settings) {
  await options.evaluate((s) => chrome.storage.local.set({ settings: s }), settings);
  await new Promise((r) => setTimeout(r, 800));
  const { settings: saved } = await options.evaluate(() => chrome.storage.local.get('settings'));
  assert.equal(saved.engine, settings.engine);
  assert.equal(saved.localServer.baseUrl, settings.localServer.baseUrl);
}
const send = (options, msg) => options.evaluate((m) => chrome.runtime.sendMessage(m), msg);

// A background tab may stop painting. Wait for the export's own terminal event.
function finishExport(page, id, timeoutMs = 15_000) {
  return page.evaluate(({ id, timeoutMs }) => new Promise((resolve) => {
    const timeout = setTimeout(() => finish({ error: 'No terminal event for the export' }), timeoutMs);
    function finish(result) {
      clearTimeout(timeout);
      chrome.runtime.onMessage.removeListener(onEvent);
      resolve(result);
    }
    function onEvent(message) {
      if (message.exportId === id && ['export-done', 'export-failed'].includes(message.type)) finish(message);
    }
    chrome.runtime.onMessage.addListener(onEvent);
    chrome.runtime.sendMessage({ type: 'export-start', quoteId: id }).then((reply) => {
      if (!reply?.started) finish(reply ?? { error: 'No Start reply' });
    }, (error) => finish({ error: error.message }));
  }), { id, timeoutMs });
}
// The files in the export folder of Tellry's private storage (OPFS), by name, with their sizes.
const exportFiles = (page) => page.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('narro-exports', { create: true });
  const sizes = {};
  for await (const [name, handle] of dir.entries()) sizes[name] = handle.kind === 'file' ? (await handle.getFile()).size : 'folder';
  return sizes;
});
// Runs an export from a page: cancels it once `cancelAt` clips are done (0: never). Resolves with its
// last event, what the URL it gave (the result's, or the partial's) holds, the files in the export
// folder at that point, and its status.
const exportAndRead = (page, quoteId, cancelAt = 0) => page.evaluate(async ({ quoteId, cancelAt }) => {
  const terminal = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: 'No terminal event for the export' }), 30_000);
    chrome.runtime.onMessage.addListener(function listen(m) {
      if (m.target !== 'export' || m.exportId !== quoteId) return;
      if (m.type === 'export-progress' && cancelAt && m.completedClips === cancelAt) chrome.runtime.sendMessage({ type: 'export-cancel', exportId: quoteId });
      if (m.type === 'export-done' || m.type === 'export-failed') {
        clearTimeout(timer);
        chrome.runtime.onMessage.removeListener(listen);
        resolve(m);
      }
    });
    chrome.runtime.sendMessage({ type: 'export-start', quoteId }).then((reply) => { if (!reply?.started) resolve(reply); });
  });
  const url = terminal.url ?? terminal.partial?.url;
  let file = null;
  if (url) {
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const decoded = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(bytes.buffer.slice(0));
    file = { bytes: bytes.length, head: [bytes[0], bytes[1]], seconds: decoded.duration };
  }
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('narro-exports', { create: true });
  const files = {};
  for await (const [name, handle] of dir.entries()) files[name] = handle.kind === 'file' ? (await handle.getFile()).size : 'folder';
  const status = await chrome.runtime.sendMessage({ type: 'export-status', exportId: quoteId });
  return { terminal, url, file, files, status };
}, { quoteId, cancelAt });
// Releases an export; resolves with whether its URL still reads.
const releaseExport = (page, exportId, url) => page.evaluate(async ({ exportId, url }) => {
  await chrome.runtime.sendMessage({ type: 'export-release', exportId });
  try {
    await (await fetch(url)).arrayBuffer();
    return { readable: true };
  } catch {
    return { readable: false };
  }
}, { exportId, url });
const near = (a, b, within = 0.01) => Math.abs(a - b) < within;
// Sends a message from the service worker, as the background does. Over the protocol directly:
// Puppeteer's worker evaluate never answers in Chrome 116.
async function fromWorker(run, message) {
  // An idle worker has stopped; any message wakes it.
  await run.options.evaluate(() => chrome.runtime.sendMessage({ type: 'export-status', exportId: '' }).catch(() => {}));
  const target = await run.browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10_000 });
  const session = await target.createCDPSession();
  try {
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression: `chrome.runtime.sendMessage(${JSON.stringify(message)})`, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  } finally {
    await session.detach().catch(() => {});
  }
}
// Sends a message from a page, resolving with the reply or the error.
const tryFromPage = (page, message) => page.evaluate((m) => chrome.runtime.sendMessage(m).then((reply) => ({ reply }), (e) => ({ error: e.message })), message);
const settingsFor = (baseUrl) => ({ engine: 'localServer', rate: 1, localServer: { baseUrl, apiKey: '', model: 'kokoro', voice: 'af_heart' } });
const posts = (mock) => mock.requests.filter((r) => r.method === 'POST' && r.path === '/v1/audio/speech').length;
const results = [];
let interrupted = {};
const pass = (name) => { results.push(name); console.log(`PASS: ${name}`); };
// The queue as the settings page sees it, once `done(view)` holds (it's kept in IndexedDB, so it's
// asked for).
async function waitForQueue(page, done, timeout = 30000) {
  const until = Date.now() + timeout;
  for (;;) {
    const view = await send(page, { type: 'queue', action: 'get' });
    if (done(view)) return view;
    if (Date.now() > until) throw new Error(`queue stuck: ${JSON.stringify(view)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const mock = await startMockServer();
const site = await startSiteServer();
const granted = withLoopbackAccess(dist);
let run;
try {
  // --- Without access to the queued site: the entry is marked needs-access --------------------
  run = await launch(dist);
  await useSettings(run.options, settingsFor(mock.url));
  const added = await send(run.options, { type: 'queue', action: 'add', url: `${site.url}/one.html`, title: 'One' });
  assert.equal(added.ok, true, JSON.stringify(added));
  await send(run.options, { type: 'queue', action: 'play' });
  const refused = await waitForQueue(run.options, (view) => !view.active);
  assert.deepEqual(refused.items.map((item) => item.status), ['needs-access'], JSON.stringify(refused));
  assert.deepEqual(await send(run.options, { type: 'queue', action: 'origins' }), { origins: ['http://127.0.0.1/*'] });
  pass('queue: a site without access is marked needs-access, with the site to ask for');

  // --- PDF text, from an http address and from a blob: made by an extension page --------------
  const pdf = await send(run.options, { type: 'pdf-read', url: `${site.url}/book.pdf`, pages: '1-2', requestId: 'smoke' });
  assert.ok(!pdf.error, pdf.error);
  assert.deepEqual(pdf.sentences.map((s) => [s.text, s.page]), [
    ['The first page of a synthetic PDF.', 1], ['It has two sentences.', 1], ['The second page carries on here.', 2],
  ]);
  const fromBlob = await run.options.evaluate(async (bytes) => {
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }));
    return chrome.runtime.sendMessage({ type: 'pdf-read', url, pages: '2' });
  }, [...PDF]);
  assert.ok(!fromBlob.error, fromBlob.error);
  assert.deepEqual(fromBlob.sentences.map((s) => s.page), [2]);
  const badRange = await send(run.options, { type: 'pdf-read', url: `${site.url}/book.pdf`, pages: '5' });
  assert.equal(badRange.code, 'range');
  pass('pdf: packaged PDF.js reads pages and page ranges, from http and blob: addresses');

  // A PDF that doesn't say how long it is, and is longer than Tellry takes: cut off at the limit.
  const endless = await send(run.options, { type: 'pdf-read', url: `${site.url}/endless.pdf`, requestId: 'endless' });
  assert.equal(endless.code, 'too-large', JSON.stringify(endless));
  await new Promise((r) => setTimeout(r, 300));
  const read = site.endless.at(-1);
  assert.ok(site.endless.every((r) => r.closed), 'the download was stopped');
  const limit = 100 * 1024 * 1024;
  assert.ok(read.written >= limit && read.written < limit + 32 * 1024 * 1024, `${read.written} bytes written`);
  pass(`pdf: a body without a length is cut off at the limit (${Math.round(read.written / 2 ** 20)} MB sent of an endless one)`);

  // --- Word timings: the player sends a clip's estimated timings -------------------------------
  const words = await run.options.evaluate(async (baseUrl) => {
    const tabId = (await chrome.tabs.getCurrent()).id;
    const seq = 77;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('no words event')), 15000);
      chrome.runtime.onMessage.addListener(function listen(m) {
        if (m.type !== 'tts-event' || m.tabId !== tabId || m.seq !== seq) return;
        if (m.event === 'error') { clearTimeout(timer); fail(new Error(m.message)); }
        if (m.event === 'words') { clearTimeout(timer); chrome.runtime.onMessage.removeListener(listen); done(m); }
      });
      chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'speak', seq, tabId, text: 'A short sample, read aloud.', settings: { engine: 'localServer', rate: 1, localServer: { baseUrl, apiKey: '', model: 'kokoro', voice: 'af_heart' } } });
    });
  }, mock.url);
  assert.equal(words.source, 'estimate');
  assert.deepEqual(words.words.map((w) => w.end - w.start), [1, 5, 6, 4, 5]);
  assert.ok(words.words.every((w, i, all) => w.endTime >= w.time && (!i || w.time >= all[i - 1].endTime)));
  assert.ok(words.words.at(-1).endTime <= 0.55, 'within the half-second clip');
  await send(run.options, { target: 'offscreen', cmd: 'stop' });
  pass('words: the offscreen player sends estimated word timings for a clip');

  // --- Export: a quote sends nothing; the export makes a real MP3; cancel stops it -----------
  const sentences = [
    { text: 'Heading', blockIndex: 0 }, { text: 'One sentence.', blockIndex: 1 }, { text: 'Two sentence.', blockIndex: 1 }, { text: 'Another block.', blockIndex: 2 },
  ];
  const before = posts(mock);
  const { quote } = await send(run.options, { type: 'export-quote', sentences });
  assert.equal(quote.supported, true);
  assert.equal(quote.billing, 'unknown');
  assert.equal(quote.requests, 3);
  assert.equal(posts(mock), before, 'no speech requested for a quote');
  const refusedStart = await send(run.options, { type: 'export-start', quoteId: 'nope' });
  assert.equal(refusedStart.code, 'no-quote');
  assert.equal(posts(mock), before);

  const exported = await run.options.evaluate(async (quoteId) => {
    const events = [];
    const done = new Promise((resolve, reject) => {
      chrome.runtime.onMessage.addListener((m) => {
        if (m.target !== 'export') return;
        events.push(m.type);
        if (m.type === 'export-done') resolve(m);
        if (m.type === 'export-failed') reject(new Error(m.error));
      });
    });
    const started = await chrome.runtime.sendMessage({ type: 'export-start', quoteId });
    if (!started?.started) throw new Error(JSON.stringify(started));
    const result = await done;
    // The blob: URL from the offscreen document opens here, in another of Tellry's pages.
    const bytes = new Uint8Array(await (await fetch(result.url)).arrayBuffer());
    const decoded = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(bytes.buffer.slice(0));
    await chrome.runtime.sendMessage({ type: 'export-release', exportId: result.exportId });
    return { events, seconds: result.seconds, bytes: bytes.length, head: [bytes[0], bytes[1]], decoded: decoded.duration };
  }, quote.id);
  assert.equal(posts(mock) - before, 3, 'one request per clip');
  assert.deepEqual(exported.head, [0xff, 0xf3], 'MPEG-2 Layer III frames');
  // Three half-second clips (each sentence block is its own clip here) and two 0.25 s block pauses.
  assert.ok(Math.abs(exported.seconds - 2) < 0.01, `${exported.seconds} s of audio`);
  assert.ok(exported.decoded >= 2 && exported.decoded < 2.2, `decodes to ${exported.decoded} s`);
  assert.ok(exported.events.includes('export-progress'));
  pass('export: quote first, then one MP3 of every clip that Chrome decodes; the result opens in another page');

  // --- The export's file in Tellry's private storage (OPFS), and what each way of stopping leaves ---
  {
    const { quote: q } = await send(run.options, { type: 'export-quote', sentences });
    const done = await exportAndRead(run.options, q.id);
    assert.equal(done.terminal.type, 'export-done', done.terminal.error);
    assert.deepEqual(
      [done.terminal.completedClips, done.terminal.totalClips, done.terminal.partial, done.terminal.mimeType],
      [3, 3, false, 'audio/mpeg'],
    );
    assert.deepEqual(Object.values(done.files), [done.terminal.bytes], 'one file in the export folder, the size of the MP3');
    assert.equal(done.file.bytes, done.terminal.bytes, 'the URL reads that file');
    assert.ok(near(done.file.seconds, 2, 0.2), `decodes to ${done.file.seconds} s`);
    assert.deepEqual([done.status.done, done.status.completedClips, done.status.url], [true, 3, done.url]);
    assert.deepEqual(await releaseExport(run.options, q.id, done.url), { readable: false }, 'the URL is revoked');
    assert.deepEqual(await exportFiles(run.options), {}, 'and the file deleted');
    pass('export: the MP3 is written to a file in private storage and handed over as a URL for it; release revokes the URL and deletes the file');
  }

  // A page can't get a clip allowed, nor read what an export left unfinished.
  const forged = await tryFromPage(run.options, { type: 'export-authorize-clip', receipt: { jobId: 'x' } });
  assert.equal(forged.reply?.speech, undefined, JSON.stringify(forged));
  const peeked = await tryFromPage(run.options, { target: 'offscreen', cmd: 'export-remaining', exportId: 'x' });
  assert.equal(peeked.reply?.remaining, undefined, JSON.stringify(peeked));
  assert.deepEqual(await fromWorker(run, { target: 'offscreen', cmd: 'export-remaining', exportId: 'x' }), { remaining: null });
  pass('export: only the offscreen document gets a clip allowed, and only the service worker reads what an export left');

  // A voice that fails at the third clip: one request for it, none after, and the two before kept.
  {
    const failing = await startMockServer({ fail: (input) => input.includes('number 2') });
    try {
      await useSettings(run.options, settingsFor(failing.url));
      const six = Array.from({ length: 6 }, (_, i) => ({ text: `Sentence number ${i}.`, blockIndex: i }));
      const { quote: q } = await send(run.options, { type: 'export-quote', sentences: six });
      const failed = await exportAndRead(run.options, q.id);
      const t = failed.terminal;
      assert.equal(t.type, 'export-failed', JSON.stringify(t));
      assert.deepEqual([t.code, t.failedClip, t.completedClips, t.totalClips], ['synthesis', 3, 2, 6]);
      assert.match(t.error, /500/);
      const inputs = failing.requests.filter((r) => r.input).map((r) => r.input);
      assert.deepEqual(inputs, ['Sentence number 0.', 'Sentence number 1.', 'Sentence number 2.'], 'one attempt at the failing clip, and nothing after it');
      assert.deepEqual([t.partial.completedClips, t.partial.totalClips, t.partial.mimeType], [2, 6, 'audio/mpeg']);
      assert.ok(near(t.partial.seconds, 1.25), `${t.partial.seconds} s kept`);
      assert.ok(failed.file.seconds >= 1.25 && failed.file.seconds < 1.45, `the partial file decodes to ${failed.file.seconds} s`);
      assert.deepEqual(Object.values(failed.files), [t.partial.bytes]);
      assert.deepEqual([failed.status.failed, failed.status.code, failed.status.partial?.url], [true, 'synthesis', failed.url]);
      const { remaining } = await fromWorker(run, { target: 'offscreen', cmd: 'export-remaining', exportId: q.id });
      assert.deepEqual(
        [remaining.code, remaining.firstClip, remaining.savedClips, remaining.completedClips, remaining.totalClips, remaining.clips.map((c) => c.text)],
        ['synthesis', 3, 2, 2, 6, ['Sentence number 2.', 'Sentence number 3.', 'Sentence number 4.', 'Sentence number 5.']],
      );
      assert.ok(!JSON.stringify([t, failed.status]).includes('Sentence number 3'), 'the rest of the text is in no message or status');
      if (long) {
        // Left alone for longer than Chrome keeps an idle audio-only offscreen document.
        await new Promise((r) => setTimeout(r, 45_000));
        const later = await fromWorker(run, { target: 'offscreen', cmd: 'export-remaining', exportId: q.id });
        assert.equal(later.remaining?.clips.length, 4, 'what is left is still there after 45 s idle');
        const stillReads = await run.options.evaluate(async (url) => (await (await fetch(url)).arrayBuffer()).byteLength, failed.url);
        assert.equal(stillReads, t.partial.bytes);
        pass('export: 45 s after it stopped, with nothing playing, the partial file and what is left are still there');
      }
      failing.setFail(() => false);
      const beforeRequote = posts(failing);
      const { quote: rest } = await send(run.options, { type: 'export-quote', remainderOf: q.id });
      assert.equal(rest.requests, 4);
      assert.notEqual(rest.id, q.id);
      assert.equal(posts(failing), beforeRequote, 'quoting the rest makes no speech request');
      const completed = await exportAndRead(run.options, rest.id);
      assert.equal(completed.terminal.type, 'export-done', completed.terminal.error);
      assert.equal(completed.terminal.completedClips, 4);
      assert.deepEqual(failing.requests.filter((r) => r.input).slice(beforeRequote).map((r) => r.input),
        remaining.clips.map((clip) => clip.text), 'only the explicitly accepted remaining clips are sent');
      assert.equal(Object.keys(completed.files).length, 2, 'the partial stays available alongside the new MP3');
      assert.deepEqual(await releaseExport(run.options, rest.id, completed.url), { readable: false });
      assert.deepEqual(await releaseExport(run.options, q.id, failed.url), { readable: false });
      assert.equal((await send(run.options, { type: 'export-quote', remainderOf: q.id })).code, 'no-remainder');
      pass('export: an explicit quote and Start cover just the unfinished clips and retain the first MP3 until release');
      assert.deepEqual(await exportFiles(run.options), {});
      assert.deepEqual(await fromWorker(run, { target: 'offscreen', cmd: 'export-remaining', exportId: q.id }), { remaining: null });
      pass('export: a voice failing at clip 3 is asked once; the two clips before it are a playable partial MP3 with its counts, and the service worker can read the four left until release');

      failing.setFail((input) => input.includes('number 0'));
      failing.requests.length = 0;
      const { quote: q0 } = await send(run.options, { type: 'export-quote', sentences: six });
      const none = await exportAndRead(run.options, q0.id);
      assert.deepEqual(
        [none.terminal.type, none.terminal.code, none.terminal.failedClip, none.terminal.completedClips, none.terminal.partial],
        ['export-failed', 'synthesis', 1, 0, null],
      );
      assert.equal(failing.requests.filter((r) => r.input).length, 1);
      assert.deepEqual(none.files, {}, 'no file when no clip finished');
      await send(run.options, { type: 'export-release', exportId: q0.id });
      pass('export: failing at the first clip leaves no partial and no file');
    } finally {
      await failing.close();
    }
  }

  // Cancel partway: the slow mock holds each clip, so cancelling after the first stops the rest.
  const slow = await startMockServer({ delay: 1500 });
  try {
    await useSettings(run.options, settingsFor(slow.url));
    const many = Array.from({ length: 6 }, (_, i) => ({ text: `Sentence number ${i}.`, blockIndex: i }));
    const { quote: q2 } = await send(run.options, { type: 'export-quote', sentences: many });
    const cancelled = await run.options.evaluate(async (quoteId) => new Promise((resolve) => {
      chrome.runtime.onMessage.addListener(function listen(m) {
        if (m.target !== 'export' || m.exportId !== quoteId) return;
        if (m.type === 'export-progress' && m.done === 1) chrome.runtime.sendMessage({ type: 'export-cancel', exportId: m.exportId });
        if (m.type === 'export-failed' || m.type === 'export-done') {
          chrome.runtime.onMessage.removeListener(listen);
          resolve(m);
        }
      });
      chrome.runtime.sendMessage({ type: 'export-start', quoteId });
    }), q2.id);
    assert.equal(cancelled.type, 'export-failed');
    assert.equal(cancelled.code, 'cancelled');
    await new Promise((r) => setTimeout(r, 2000));
    assert.ok(posts(slow) <= 2, `${posts(slow)} speech requests after cancelling at the first clip`);
    assert.equal(cancelled.partial?.completedClips, 1, 'the first clip is kept');
    await send(run.options, { type: 'export-release', exportId: q2.id });
    pass('export: cancelling stops before the remaining clips are requested');

    // Cancelled after two clips: those two are kept as a playable file, reported with their counts.
    {
      const { quote: q } = await send(run.options, { type: 'export-quote', sentences: many });
      const beforeCancel = posts(slow);
      const c = await exportAndRead(run.options, q.id, 2);
      const t = c.terminal;
      assert.deepEqual([t.type, t.code, t.error], ['export-failed', 'cancelled', 'The export was cancelled.']);
      assert.deepEqual([t.completedClips, t.totalClips], [2, 6]);
      assert.deepEqual([t.partial.completedClips, t.partial.totalClips], [2, 6]);
      assert.ok(near(t.partial.seconds, 1.25), `${t.partial.seconds} s kept`);
      assert.deepEqual(c.file.head, [0xff, 0xf3]);
      assert.ok(c.file.seconds >= 1.25 && c.file.seconds < 1.45, `the partial file decodes to ${c.file.seconds} s`);
      assert.deepEqual(Object.values(c.files), [t.partial.bytes]);
      await new Promise((r) => setTimeout(r, 2000));
      assert.ok(posts(slow) - beforeCancel <= 3, `${posts(slow) - beforeCancel} speech requests for a cancel after two clips`);
      assert.deepEqual(await releaseExport(run.options, q.id, c.url), { readable: false });
      assert.deepEqual(await exportFiles(run.options), {});
      pass('export: a cancel after two clips keeps them as a playable partial MP3; release deletes it');
    }

    // A refusal from the running encoder must leave the second estimate available for a manual retry.
    const first = (await send(run.options, { type: 'export-quote', sentences: many })).quote;
    assert.ok((await send(run.options, { type: 'export-start', quoteId: first.id })).started);
    const second = (await send(run.options, {
      type: 'export-quote', sentences: [{ text: 'Another article.', blockIndex: 0 }],
    })).quote;
    const busy = await send(run.options, { type: 'export-start', quoteId: second.id });
    assert.equal(busy.code, 'busy');
    const kept = await run.options.evaluate(async () => (await chrome.storage.session.get('exportQuote')).exportQuote);
    assert.equal(kept.id, second.id);
    assert.equal(kept.expiresAt, second.expiresAt);
    await send(run.options, { type: 'export-cancel', exportId: first.id });
    await run.options.waitForFunction(async (id) =>
      !(await chrome.runtime.sendMessage({ type: 'export-status', exportId: id })).running, { polling: 100 }, first.id);
    const beforeRetry = posts(slow);
    const retried = await finishExport(run.options, second.id);
    assert.equal(retried.type, 'export-done', retried.error);
    assert.ok((await send(run.options, { type: 'export-status', exportId: second.id })).done);
    assert.equal(posts(slow) - beforeRetry, second.requests);
    await send(run.options, { type: 'export-release', exportId: second.id });
    await send(run.options, { type: 'export-release', exportId: first.id });
    assert.deepEqual(await exportFiles(run.options), {});
    pass('export: a busy encoder leaves the second quote available for one explicit retry');

    // The offscreen document closed in the middle of an export: what it was writing is left behind.
    {
      const { quote: q } = await send(run.options, { type: 'export-quote', sentences: many });
      await run.options.evaluate((quoteId) => new Promise((resolve) => {
        chrome.runtime.onMessage.addListener(function listen(m) {
          if (m.target !== 'export' || m.exportId !== quoteId || m.type !== 'export-progress' || m.completedClips !== 1) return;
          chrome.runtime.onMessage.removeListener(listen);
          chrome.offscreen.closeDocument().then(resolve);
        });
        chrome.runtime.sendMessage({ type: 'export-start', quoteId });
      }), q.id);
      interrupted = await exportFiles(run.options);
      assert.ok(Object.keys(interrupted).length > 0, 'an interrupted export leaves its file');
      pass(`export: closing the offscreen document mid-export leaves ${JSON.stringify(interrupted)}`);
    }

    if (long) {
      const slower = await startMockServer({ delay: 12_000 });
      try {
        await useSettings(run.options, settingsFor(slower.url));
        const three = Array.from({ length: 3 }, (_, i) => ({ text: `Long wait ${i}.`, blockIndex: i }));
        const { quote: q3 } = await send(run.options, { type: 'export-quote', sentences: three });
        const t0 = Date.now();
        const finished = await finishExport(run.options, q3.id, 60_000);
        assert.equal(finished.type, 'export-done', finished.error);
        assert.ok(Date.now() - t0 > 30_000);
        await send(run.options, { type: 'export-release', exportId: q3.id });
        pass(`export: a ${Math.round((Date.now() - t0) / 1000)} s export with no audio playing completed; the offscreen document stayed open`);
      } finally {
        await slower.close();
      }
    }
  } finally {
    await slow.close();
  }
  // --- Files left behind when the offscreen document went away are deleted when it starts again ---
  {
    await useSettings(run.options, settingsFor(mock.url));
    const already = Object.keys(await exportFiles(run.options)); // the interrupted export's, unless a newer document already cleared it
    await run.options.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('narro-exports', { create: true });
      const writable = await (await dir.getFileHandle('left-behind.mp3', { create: true })).createWritable();
      await writable.write(new Uint8Array(4096));
      await writable.close();
      await (await dir.getFileHandle('left-behind.mp3.crswap', { create: true })).createWritable().then((w) => w.close());
    });
    assert.deepEqual(Object.keys(await exportFiles(run.options)).sort(), [...already, 'left-behind.mp3', 'left-behind.mp3.crswap'].sort());
    await run.options.evaluate(async () => {
      if ((await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length) await chrome.offscreen.closeDocument();
    });
    assert.equal(await run.options.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length), 0);
    const { quote: q } = await send(run.options, { type: 'export-quote', sentences });
    const after = await exportAndRead(run.options, q.id);
    assert.equal(after.terminal.type, 'export-done', after.terminal.error);
    assert.deepEqual(Object.values(after.files), [after.terminal.bytes], 'only the new export is in the folder');
    await releaseExport(run.options, q.id, after.url);
    assert.deepEqual(await exportFiles(run.options), {});
    pass('export: files left from an earlier offscreen document, by an interrupted export or otherwise, are deleted when a new one starts');
  }

  // --- Memory while exporting 30 minutes (--memory) ----------------------------------------------
  if (memory) {
    const longClips = await startMockServer({ seconds: 30 });
    try {
      await useSettings(run.options, settingsFor(longClips.url));
      const sixty = Array.from({ length: 60 }, (_, i) => ({ text: `Long clip ${i}.`, blockIndex: i }));
      const { quote: q } = await send(run.options, { type: 'export-quote', sentences: sixty });
      let over = false;
      const ended = finishExport(run.options, q.id, 600_000).finally(() => { over = true; });
      const target = await run.browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 10_000 });
      const session = await target.createCDPSession();
      // Calibration: the session is the offscreen document's, and 32 MB held there shows.
      const where = await session.send('Runtime.evaluate', { expression: 'location.pathname', returnByValue: true });
      assert.equal(where.result.value, '/offscreen.html');
      await session.send('HeapProfiler.collectGarbage');
      const idle = await session.send('Runtime.getHeapUsage');
      await session.send('Runtime.evaluate', { expression: 'globalThis.__calibrate = new Uint8Array(32 * 2 ** 20).fill(1); 0' });
      await session.send('HeapProfiler.collectGarbage');
      const holding = await session.send('Runtime.getHeapUsage');
      await session.send('Runtime.evaluate', { expression: 'delete globalThis.__calibrate; 0' });
      const shift = Object.fromEntries(Object.keys(idle).map((f) => [f, ((holding[f] - idle[f]) / 2 ** 20).toFixed(1)]));
      console.log(`memory: holding 32 MB in the offscreen document moves ${JSON.stringify(shift)} (MB)`);
      const samples = [];
      let last;
      const t0 = Date.now();
      const sampler = (async () => {
        while (!over) {
          const status = await send(run.options, { type: 'export-status', exportId: q.id });
          if (!status.running) {
            await new Promise((r) => setTimeout(r, 200));
            continue;
          }
          await session.send('HeapProfiler.collectGarbage');
          const usage = await session.send('Runtime.getHeapUsage');
          samples.push({ s: Math.round((Date.now() - t0) / 1000), clips: status.completedClips, ...usage });
          last = usage;
          await new Promise((r) => setTimeout(r, 2000));
        }
      })();
      const done = await ended;
      await sampler;
      assert.equal(done.type, 'export-done', done.error);
      const mb = (n) => (n / 2 ** 20).toFixed(1);
      const fields = Object.keys(last ?? {});
      console.log(`memory: Runtime.getHeapUsage gives ${fields.join(', ')}`);
      for (const x of samples) console.log(`  ${x.s}s clip ${x.clips}: ${fields.map((f) => `${f} ${mb(x[f])}`).join(', ')}`);
      console.log(`  the MP3: ${mb(done.bytes)} MB, ${Math.round(done.seconds)} s`);
      // Only a measure that saw the 32 MB can say anything about the export's buffers.
      const measured = Number.isFinite(idle.backingStorageSize) && holding.backingStorageSize - idle.backingStorageSize >= 30 * 2 ** 20;
      await send(run.options, { type: 'export-release', exportId: q.id });
      if (measured) {
        assert.ok(samples.length >= 4);
        const peak = Math.max(...samples.map((x) => x.backingStorageSize));
        assert.ok(peak < done.bytes / 4, `${mb(peak)} MB of buffers held at the peak, for a ${mb(done.bytes)} MB export`);
        pass(`export: ${Math.round(done.seconds / 60)} minutes exported (${mb(done.bytes)} MB); the offscreen document held at most ${mb(peak)} MB of buffers, over ${samples.length} samples`);
      } else {
        pass(`export: ${Math.round(done.seconds / 60)} minutes exported (${mb(done.bytes)} MB); this Chrome reports no buffer memory, so it wasn't measured`);
      }
    } finally {
      await longClips.close();
    }
  }

  await run.browser.close();
  run = null;

  // --- With access: the queue reads both pages in order and moves on at each end --------------
  run = await launch(granted);
  await useSettings(run.options, settingsFor(mock.url));
  const both = await send(run.options, { type: 'queue', action: 'add', items: [{ url: `${site.url}/one.html` }, { url: `${site.url}/two.html` }] });
  assert.deepEqual(both.results.map((result) => result.ok), [true, true], JSON.stringify(both));
  const first = await send(run.options, { type: 'queue', action: 'play' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const final = await waitForQueue(run.options, (view) => view.items.every((item) => item.status === 'done'));
  assert.deepEqual(final.items.map((item) => item.url), [`${site.url}/one.html`, `${site.url}/two.html`]);
  assert.equal(final.current, null);
  assert.equal(final.active, false);
  pass('queue: with access, both pages were read to the end in order and the queue moved on by itself');

  // An export quote for a tab: the content script hands over the page's reading list. A tab of its
  // own, so the check doesn't depend on the queue's tabs.
  const quoted = await run.browser.newPage();
  await quoted.goto(`${site.url}/two.html`);
  const tabQuote = await run.options.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ url });
    return chrome.runtime.sendMessage({ type: 'export-quote', tabId: tabs.at(-1).id });
  }, `${site.url}/two.html`);
  assert.ok(!tabQuote.error, tabQuote.error);
  assert.equal(tabQuote.quote.characters, 'The second queued page is short too.'.length);
  assert.equal(tabQuote.quote.requests, 1);
  pass("export: a quote for a tab reads that page's text through the content script");
} finally {
  await run?.browser.close().catch(() => {});
  await mock.close();
  await site.close();
  rmSync(granted, { recursive: true, force: true });
}
console.log(`\n${results.length} checks passed.`);
