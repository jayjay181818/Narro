// Save as audio end to end, with only Chrome and the audio faked: the settings page's tab
// (export-ui.js) and its client (export-client.js) talk, by the messages they send in Chrome, to the
// background's handler (export-flow.js), which hands accepted quotes to the offscreen document's
// runner (export-runner.js) and asks it for the rest of a file that stopped. The voice, the decoder,
// the MP3 encoder and the file are stand-ins; everything between them and the page is Narro's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { setUpExport, EXPORT_REQUEST_KEY } from '../src/export-ui.js';
import { createMessageExportClient } from '../src/export-client.js';
import { createExportHandler } from '../src/export-flow.js';
import { createExportRunner } from '../src/export-runner.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

// A page's sentences, one a block, so each is a clip of its own.
const PAGES = {
  1: ['The river bends twice.', 'The mill stands on the second bend.', 'Its wheel has not turned for years.', 'Children still throw sticks from the bridge.', 'The sticks reach the sea in a week.'],
  2: ['A long page is made slowly.', 'One clip at a time.', 'And another after it.'],
  3: ['A short page waits its turn.'],
};

function world() {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), engine: 'kokoro' };
  // chrome.storage.session, shared by the background and the page, with its change events.
  const session = {};
  const sessionListeners = [];
  const changed = (changes) => { for (const fn of sessionListeners) fn(changes, 'session'); };
  const storage = {
    get: async (key) => (typeof key === 'string' ? { [key]: structuredClone(session[key]) } : structuredClone(session)),
    set: async (values) => {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: session[key], newValue: structuredClone(value) };
        session[key] = structuredClone(value);
      }
      changed(changes);
    },
    remove: async (key) => {
      const oldValue = session[key];
      delete session[key];
      changed({ [key]: { oldValue, newValue: undefined } });
    },
  };

  // The voice: each text asked for once is recorded; `failing(text)` answers with an error, a
  // `gate` holds every clip until it opens, and `refusing(text)` names a code a clip is refused with
  // before the voice is asked.
  const voice = { asked: [], failing: () => false, gate: null, refusing: () => null };
  const urls = { made: [], revoked: [] };
  const pageListeners = [];
  const announce = (message) => { for (const fn of pageListeners) fn({ target: 'export', ...message }); };
  const runner = createExportRunner({
    folder: Promise.resolve({}),
    createSink: async (_folder, exportId) => {
      let bytes = 0;
      return {
        name: `${exportId}.mp3`,
        write: async (chunk) => { bytes += chunk.byteLength; },
        close: async () => ({ file: { size: bytes, exportId }, bytes, name: `${exportId}.mp3` }),
        discard: async () => {},
      };
    },
    removeFile: async () => {},
    makeEncoder: () => ({ encode: async (samples) => new Uint8Array(Math.ceil(samples.length / 100)), flush: async () => new Uint8Array(10), dispose() {} }),
    decode: async () => new Float32Array(24000),
    getClip: async (_job, text) => {
      // Refused before the voice is asked, as offscreen.js's exportClip is when the service worker
      // won't authorise a clip (export-authority.js: the month's spending limit, for one).
      const refused = voice.refusing(text);
      if (refused) throw Object.assign(new Error('Export needs renewed authorisation.'), { code: refused });
      voice.asked.push(text);
      if (voice.gate) await voice.gate.promise;
      if (voice.failing(text)) throw Object.assign(new Error('The voice answered 500.'), { code: 'synthesis' });
      return { size: 1 };
    },
    announce,
    urls: { create: (file) => { const url = `blob:narro/${file.exportId}/${urls.made.length}`; urls.made.push(url); return url; }, revoke: (url) => urls.revoked.push(url) },
    sampleRate: 24000, setTimer: () => 0, clearTimer: () => {},
  });
  // offscreen.js's export messages.
  const offscreen = async (msg) => {
    switch (msg.cmd) {
      case 'export-start': return runner.start(msg);
      case 'export-cancel': runner.cancel(msg.exportId); return { cancelling: true };
      case 'export-status': return runner.status(msg.exportId);
      case 'export-remaining': return { remaining: runner.remaining(msg.exportId) };
      case 'export-release': return runner.release(msg.exportId);
    }
    return undefined;
  };
  let ids = 0;
  const handleExport = createExportHandler({
    getSettings: async () => structuredClone(settings), session: storage, priceTable: async () => ({}),
    sentencesFrom: async (msg) => PAGES[msg.tabId].map((text, blockIndex) => ({ text, blockIndex })),
    toOffscreen: offscreen, newId: () => `export-${++ids}`,
  });
  // chrome.runtime as Narro's pages see it: export-… messages go to the background, as background.js
  // routes them (a thrown error answers { error, code }).
  const sent = [];
  const runtime = {
    sendMessage: async (msg) => {
      sent.push(msg);
      return handleExport(msg).catch((e) => ({ error: e.message, code: e.code }));
    },
    onMessage: { addListener: (fn) => pageListeners.push(fn), removeListener: () => {} },
  };
  return { settings, session, storage, sessionListeners, voice, urls, runtime, sent, runner };
}

async function openTab(w) {
  const html = readFileSync('src/options.html', 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const { window } = new JSDOM(html, { url: 'chrome-extension://narro/options.html#export', pretendToBeVisual: true });
  const downloads = [];
  window.HTMLAnchorElement.prototype.click = function click() { downloads.push([this.download, this.href]); };
  const section = window.document.querySelector('#section-export');
  section.hidden = false;
  const client = createMessageExportClient({ runtime: w.runtime, storage: { onChanged: { addListener: (fn) => w.sessionListeners.push(fn), removeListener() {} } } });
  await setUpExport({
    section, client, storage: w.storage, onStorage: { addListener: (fn) => w.sessionListeners.push(fn) },
    tabs: { get: async () => ({ title: '' }) },
  });
  const $ = (selector) => section.querySelector(selector);
  const rows = () => [...section.querySelectorAll('.export-file')].map((li) => ({
    name: li.querySelector('.export-file-name').textContent,
    part: li.querySelector('.export-part')?.textContent ?? null,
    status: li.querySelector('.export-file-status').textContent,
    buttons: [...li.querySelectorAll('button')].map((b) => b.textContent),
  }));
  const press = async (selector) => { $(selector).click(); await settle(); };
  const pressRow = async (index, label) => {
    const button = [...section.querySelectorAll('.export-file')[index].querySelectorAll('button')].find((b) => b.textContent === label);
    assert.ok(button, `${label} on row ${index}`);
    button.click();
    await settle();
  };
  const start = () => ($('#export-start').hidden ? null : `${$('#export-start').textContent}${$('#export-start').disabled ? ' (disabled)' : ''}`);
  return { window, $, rows, press, pressRow, start, downloads };
}

test('a file that stops part way: the finished part saved, the rest quoted and made only when asked, both saved, the first still there after', async () => {
  const w = world();
  const tab = await openTab(w);
  // The popup's button hands over tab 1.
  await w.storage.set({ [EXPORT_REQUEST_KEY]: { tabId: 1, title: 'Rivers' } });
  await settle();
  assert.equal(tab.$('#export-name').textContent, 'Rivers');
  assert.equal(tab.start(), 'Make the MP3', 'a free voice: nothing to agree to');
  assert.deepEqual(w.voice.asked, [], 'a quote asks the voice for nothing');

  // Made, with the voice failing at clip 3.
  w.voice.failing = (text) => text === PAGES[1][2];
  await tab.press('#export-start');
  await settle();
  assert.deepEqual(w.voice.asked, PAGES[1].slice(0, 3), 'clip 3 asked for once, nothing after it');
  assert.deepEqual(tab.rows(), [{
    name: 'Rivers', part: null, status: 'Stopped: The voice answered 500. The first 2 of 5 parts are in the file.',
    buttons: ['Save the finished part', 'Quote the rest', 'Delete'],
  }]);
  await tab.pressRow(0, 'Save the finished part');
  const [first] = w.urls.made;
  assert.deepEqual(tab.downloads, [['Rivers (part 1).mp3', first]]);

  // The rest: quoted when asked, from what the backend kept, and made only on Make the MP3.
  w.voice.failing = () => false;
  await tab.pressRow(0, 'Quote the rest');
  assert.equal(tab.$('#export-name').textContent, 'Rivers: the rest (part 2)');
  assert.match(tab.$('#export-facts').textContent, /3 parts/);
  assert.deepEqual(w.sent.filter((m) => m.type === 'export-quote').at(-1), { type: 'export-quote', remainderOf: 'export-1' }, 'no text sent: the backend kept it');
  await settle(40);
  assert.equal(w.voice.asked.length, 3, 'quoting the rest made nothing');
  await tab.press('#export-start');
  await settle();
  assert.deepEqual(w.voice.asked.slice(3), PAGES[1].slice(2), 'the rest, from the clip that failed');
  assert.deepEqual(tab.rows().map((row) => [row.part, row.status.split(':')[0], row.buttons]), [
    ['Part 2', 'Ready', ['Save MP3', 'Delete']],
    ['Part 1', 'Stopped', ['Save the finished part', 'Quote the rest', 'Delete']],
  ]);
  await tab.pressRow(0, 'Save MP3');
  const second = w.urls.made[1];
  assert.deepEqual(tab.downloads.at(-1), ['Rivers (part 2).mp3', second]);
  // The first part is still there to save, its URL not revoked.
  await tab.pressRow(1, 'Save the finished part');
  assert.deepEqual(tab.downloads.at(-1), ['Rivers (part 1).mp3', first]);
  assert.deepEqual(w.urls.revoked, []);
  assert.equal(w.runner.status('export-1').partial.url, first);

  // Deleting a part releases its file; the other stays, still named as part 2.
  await tab.pressRow(1, 'Delete');
  assert.deepEqual(w.urls.revoked, [first]);
  assert.deepEqual(tab.rows().map((row) => [row.name, row.part, row.status.split(':')[0]]), [['Rivers', 'Part 2', 'Ready']]);
  await tab.pressRow(0, 'Save MP3');
  assert.deepEqual(tab.downloads.at(-1), ['Rivers (part 2).mp3', second]);
  assert.equal(w.runner.status('export-2').url, second);
});

test('while one file is being made, another Start is refused as busy and kept for Try again, with the same quote', async () => {
  const w = world();
  const tab = await openTab(w);
  let open;
  w.voice.gate = { promise: new Promise((resolve) => { open = resolve; }) };
  await w.storage.set({ [EXPORT_REQUEST_KEY]: { tabId: 2, title: 'Long' } });
  await settle();
  await tab.press('#export-start');
  assert.equal(tab.rows()[0].status, 'Making the file: 0 of 3 parts done.');

  await w.storage.set({ [EXPORT_REQUEST_KEY]: { tabId: 3, title: 'Short' } });
  await settle();
  const quoteId = w.session.exportQuote.id;
  await tab.press('#export-start');
  assert.match(tab.$('#export-notice-text').textContent, /^Another file is still being made\. Press Try again once it has finished\./);
  assert.equal(tab.start(), 'Try again');
  assert.equal(w.session.exportQuote.id, quoteId, 'the same quote is kept');
  assert.equal(w.sent.filter((m) => m.type === 'export-start').length, 2);

  open();
  await settle();
  assert.equal(tab.rows()[0].status.split(':')[0], 'Ready');
  await settle(40);
  assert.equal(w.sent.filter((m) => m.type === 'export-start').length, 2, 'nothing started by itself');
  await tab.press('#export-start');
  await settle();
  assert.deepEqual(w.sent.filter((m) => m.type === 'export-start').map((m) => m.quoteId), ['export-1', quoteId, quoteId]);
  assert.deepEqual(tab.rows().map((row) => [row.name, row.status.split(':')[0]]), [['Short', 'Ready'], ['Long', 'Ready']]);
});

test("a clip refused at the month's spending limit stops the file there, saying so, with the finished part kept", async () => {
  const w = world();
  const tab = await openTab(w);
  await w.storage.set({ [EXPORT_REQUEST_KEY]: { tabId: 1, title: 'Rivers' } });
  await settle();
  w.voice.refusing = (text) => (text === PAGES[1][3] ? 'budget-reached' : null);
  await tab.press('#export-start');
  await settle();
  assert.deepEqual(w.voice.asked, PAGES[1].slice(0, 3), 'nothing asked of the voice once refused');
  assert.deepEqual(tab.rows(), [{
    name: 'Rivers', part: null,
    status: "Stopped: this month's spending limit is reached, so nothing more was sent to the paid voice. The first 3 of 5 parts are in the file.",
    buttons: ['Save the finished part', 'Quote the rest', 'Delete'],
  }]);
});
