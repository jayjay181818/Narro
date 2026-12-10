import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

// A Google Doc open in Docs' editor: the page holds Docs' menus and outline, the document itself is
// drawn on a canvas. Tellry reads Docs' own plain-text download of it instead (google-docs.js).

const bundle = (await build({ entryPoints: ['src/content.js'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome116' })).outputFiles[0].text;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (const end = Date.now() + 5000; !check();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

// A made-up document id, as long as Docs' own.
const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz';
const DOC_URL = `https://docs.google.com/document/d/${ID}/edit?tab=t.0`;
const TEXT = '﻿Trip notes\r\n\r\nWe left at dawn.[a] The sea was calm.\r\n\r\n* Bring a coat\r\nThe harbour was empty by noon.\r\n\r\n[a]Was it dawn?\r\n';
// What the page itself shows: none of it is the document's text.
const PAGE = `<div role="menubar"><span>File</span> <span>Edit</span> <span>View</span> <span>Insert</span></div>
  <div role="toolbar"><span>Normal text.</span> <span>Arial.</span> <span>Editing mode is on.</span></div>
  <nav aria-label="Document outline"><p>Summary. Headings you add to the document will appear here.</p></nav>
  <div class="kix-appview-editor"><canvas width="800" height="1000"></canvas></div>`;

// The text Docs sends: redirected to googleusercontent.com, as plain text.
function textAnswer(body, { status = 200, type = 'text/plain; charset=utf-8' } = {}) {
  const response = new Response(body, { status, headers: { 'content-type': type } });
  Object.defineProperty(response, 'url', { value: 'https://doc-0k-2c-docs.googleusercontent.com/export/one-time' });
  return response;
}

function fixture({ url = DOC_URL, store = { settings: { engine: 'gemini' } }, answer = () => textAnswer(TEXT) } = {}) {
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><title>Trip notes - Google Docs</title></head><body>${PAGE}</body></html>`, {
    url, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  const listeners = new Set();
  const messages = [];
  const fetches = [];
  window.structuredClone = structuredClone;
  window.TextDecoder = TextDecoder;
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) { return attachShadow.call(this, { ...options, mode: 'open' }); };
  window.fetch = (href, options) => {
    fetches.push({ href, options });
    return Promise.resolve().then(() => answer(href, options));
  };
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'cached') return { index: -1 };
        if (message.type === 'resume') return { resumed: true };
        return { ok: true };
      },
    },
    storage: {
      local: { get: async (key) => ({ [key]: store[key] }), set: async (values) => Object.assign(store, structuredClone(values)) },
      onChanged: { addListener() {} },
    },
  };
  window.eval(bundle);
  const message = (value) => { for (const listener of listeners) listener(value, {}, () => {}); };
  // Sends a message and waits for its answer.
  const ask = (value) => new Promise((resolve) => {
    let answered = false;
    for (const listener of listeners) {
      const async = listener(value, {}, (reply) => { answered = true; resolve(reply); });
      if (!async && !answered) resolve(undefined);
    }
  });
  const speaks = () => messages.filter((m) => m.type === 'speak');
  const shadow = () => window.document.getElementById('ai-reader-host')?.shadowRoot;
  const info = () => shadow()?.querySelector('.info .text')?.textContent;
  const play = (speak) => {
    message({ type: 'tts-event', event: 'started', seq: speak.seq });
    message({ type: 'tts-event', event: 'ended', seq: speak.seq });
  };
  // Docs showing another tab: the address changes, the page doesn't load again.
  const openTab = (tab) => window.history.replaceState(null, '', `https://docs.google.com/document/d/${ID}/edit?tab=${tab}`);
  return { dom, window, message, ask, messages, fetches, speaks, shadow, info, play, openTab, store };
}

const close = (context) => {
  context.message({ type: 'control', action: 'stop' });
  context.dom.window.close();
};

test("Play reads the document's own text, downloaded from Docs, and none of Docs' menus", async () => {
  const context = fixture();
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    assert.equal(context.fetches.length, 1);
    assert.equal(context.fetches[0].href, `https://docs.google.com/document/d/${ID}/export?format=txt&tab=t.0`);
    assert.equal(context.fetches[0].options.credentials, 'same-origin');
    const first = context.speaks()[0];
    assert.equal(first.text, 'Trip notes');
    assert.deepEqual(Array.from(first.prefetch).slice(0, 2), ['We left at dawn.', 'The sea was calm.'], 'the comment mark is left out');
    // Read to the end: nothing from the page itself, nor the comment's words.
    for (let k = 1; k < 5; k++) {
      context.play(context.speaks().at(-1));
      await until(() => context.speaks().length === k + 1, `clip ${k + 1}`);
    }
    context.play(context.speaks().at(-1));
    await until(() => context.info() === 'Finished', '"Finished"');
    const spoken = context.speaks().map((s) => s.text);
    assert.deepEqual(spoken, ['Trip notes', 'We left at dawn.', 'The sea was calm.', 'Bring a coat', 'The harbour was empty by noon.']);
    assert.equal(context.window.CSS.highlights.size, 0, 'nothing on the page is marked: the text is on a canvas');
  } finally { close(context); }
});

test("the player says where the text came from", async () => {
  const context = fixture();
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    context.message({ type: 'tts-event', event: 'started', seq: context.speaks()[0].seq });
    await until(() => context.info() === "Google Docs: the document's text", 'the source');
    const root = context.shadow();
    assert.deepEqual([...root.querySelectorAll('.pseg')].map((p) => p.getAttribute('aria-label')),
      ['Paragraph 1 of 4', 'Paragraph 2 of 4', 'Paragraph 3 of 4', 'Paragraph 4 of 4']);
  } finally { close(context); }
});

test('pause and resume, and a paragraph on the bar to start from', async () => {
  const context = fixture();
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    context.message({ type: 'tts-event', event: 'started', seq: context.speaks()[0].seq });
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.messages.some((m) => m.type === 'pause'), 'the pause');
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.messages.some((m) => m.type === 'resume'), 'the resume');
    const reply = await context.ask({ type: 'control', action: 'seek-paragraph', paragraphIndex: 3 });
    assert.equal(reply.ok, true);
    await until(() => context.speaks().at(-1).text === 'The harbour was empty by noon.', 'the last paragraph');
    assert.equal(context.shadow().querySelector('.para').textContent, '¶ 4 / 4');
    assert.equal(context.fetches.length, 1, 'downloaded once');
  } finally { close(context); }
});

test('stopping while the text is on its way cancels it, and nothing is read', async () => {
  let signal;
  let deliver;
  const context = fixture({
    answer: (href, options) => new Promise((resolve, reject) => {
      signal = options.signal;
      deliver = () => resolve(textAnswer(TEXT));
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => signal, 'the download');
    await until(() => context.info() === "Getting the document's text from Google Docs…", 'the download note');
    context.message({ type: 'control', action: 'stop' });
    await wait(30);
    assert.equal(signal.aborted, true, 'the download is cancelled');
    deliver(); // too late
    await wait(50);
    assert.equal(context.speaks().length, 0);
    assert.equal(context.window.document.getElementById('ai-reader-host')?.hidden ?? true, true);
  } finally { close(context); }
});

test('another tab of the document opened while its text was on its way: that tab is read instead', async () => {
  const pending = [];
  const context = fixture({
    answer: (href) => new Promise((resolve) => pending.push({ href, resolve })),
  });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => pending.length === 1, 'the first download');
    context.openTab('t.second');
    pending[0].resolve(textAnswer('The first tab.\r\n'));
    await until(() => pending.length === 2, 'the second download');
    assert.match(pending[1].href, /tab=t\.second/);
    pending[1].resolve(textAnswer('The second tab.\r\n'));
    await until(() => context.speaks().length === 1, 'the clip');
    assert.equal(context.speaks()[0].text, 'The second tab.');
  } finally { close(context); }
});

test('opening another tab of the document while reading stops, and says so', async () => {
  const context = fixture();
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    context.message({ type: 'tts-event', event: 'started', seq: context.speaks()[0].seq });
    context.openTab('t.second');
    await until(() => context.messages.some((m) => m.type === 'stop'), 'the stop');
    await until(() => context.info() === 'Another tab of this document is open now. Press Play to read it.', 'the note');
    const count = context.speaks().length;
    context.message({ type: 'tts-event', event: 'ended', seq: context.speaks()[0].seq }); // late, from the old tab
    await wait(30);
    assert.equal(context.speaks().length, count, 'the old tab is not read on');
    // Play reads the tab open now.
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.fetches.length === 2, 'the new download');
    assert.match(context.fetches[1].href, /tab=t\.second/);
  } finally { close(context); }
});

test("a document Docs won't send gets its own card, with nothing about the voice", async () => {
  const context = fixture({ answer: () => textAnswer('<html>no</html>', { status: 403, type: 'text/html' }) });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.shadow()?.querySelector('.card')?.hidden === false, 'the card');
    const root = context.shadow();
    assert.equal(root.querySelector('#card-title').textContent, "This Google Doc couldn't be read");
    assert.match(root.querySelector('.card-body').textContent, /as the account signed in on this tab/);
    const actions = [...root.querySelectorAll('.actions button')].map((b) => b.dataset.action);
    assert.ok(actions.includes('retry'), String(actions));
    assert.ok(!actions.includes('free-voice'), 'not a voice problem');
    assert.equal(root.querySelector('.said').hidden, true);
    assert.equal(context.speaks().length, 0);
  } finally { close(context); }
});

test('a sign-in page instead of the text is never read out', async () => {
  const context = fixture({ answer: () => textAnswer('<html>Sign in</html>', { type: 'text/html; charset=utf-8' }) });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.shadow()?.querySelector('.card')?.hidden === false, 'the card');
    assert.match(context.shadow().querySelector('.card-body').textContent, /sent a page instead/);
    assert.equal(context.speaks().length, 0);
  } finally { close(context); }
});

test("pick shows the document's paragraphs on the bar; reading a selection says it can't be seen", async () => {
  const context = fixture();
  try {
    context.message({ type: 'control', action: 'pick' });
    await until(() => context.info() === 'Choose a paragraph on the bar below to start there.', 'the pick hint');
    assert.equal(context.speaks().length, 0);
    assert.equal(context.window.document.documentElement.classList.contains('ai-reader-picking'), false, 'the page is not made clickable');
    assert.equal(context.shadow().querySelectorAll('.pseg').length, 4);
    const reply = await context.ask({ type: 'control', action: 'seek-paragraph', paragraphIndex: 2 });
    assert.equal(reply.ok, true);
    await until(() => context.speaks().length === 1, 'the clip');
    assert.equal(context.speaks()[0].text, 'Bring a coat');
    // A selection: Docs draws it on the canvas too. Reading carries on.
    context.message({ type: 'tts-event', event: 'started', seq: context.speaks()[0].seq });
    context.message({ type: 'control', action: 'selection' });
    await until(() => /can't see what's selected/.test(context.shadow().querySelector('.card-body').textContent), 'the selection note');
    assert.equal(context.messages.some((m) => m.type === 'stop'), false, 'reading is left as it is');
    const ping = await context.ask({ type: 'ping' });
    assert.equal(ping.selection, false);
  } finally { close(context); }
});

test('reader view and export get the downloaded text, and the name without " - Google Docs"', async () => {
  const context = fixture();
  try {
    const reader = await context.ask({ type: 'reader-text' });
    assert.equal(reader.title, 'Trip notes');
    assert.equal(reader.truncated, false);
    assert.deepEqual(Array.from(reader.blocks, (b) => b.text), ['Trip notes', 'We left at dawn. The sea was calm.', 'Bring a coat', 'The harbour was empty by noon.']);
    assert.equal(reader.blocks[2].kind, 'li');
    const sentences = await context.ask({ type: 'reading-sentences' });
    assert.equal(sentences.title, 'Trip notes');
    assert.deepEqual(Array.from(sentences.sentences, (s) => s.text), ['Trip notes', 'We left at dawn.', 'The sea was calm.', 'Bring a coat', 'The harbour was empty by noon.']);
    assert.deepEqual(Array.from(sentences.sentences, (s) => s.blockIndex), [0, 1, 1, 2, 3]);
  } finally { close(context); }
});

for (const type of ['reader-text', 'reading-sentences']) {
  test(type + ' discards a response if the active document tab changed', async () => {
    let finish;
    const context = fixture({ answer: () => new Promise(resolve => { finish = resolve; }) });
    try {
      const pending = context.ask({ type });
      await until(() => finish, 'document request');
      context.openTab('t.second');
      finish(textAnswer('Only on the previous tab.'));
      const reply = await pending;
      assert.equal(reply.code, 'google-docs');
      assert.match(reply.error, /document changed/i);
      assert.ok(!reply.blocks && !reply.sentences);
    } finally { close(context); }
  });
}

test('an audio quote uses the new document tab immediately after switching during playback', async () => {
  const context = fixture({ answer: href => textAnswer(new URL(href).searchParams.get('tab') === 't.second'
    ? 'The second document tab.' : 'The first document tab.') });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length, 'first tab playing');
    context.openTab('t.second');
    const reply = await context.ask({ type: 'reading-sentences' });
    assert.deepEqual(Array.from(reply.sentences, sentence => sentence.text), ['The second document tab.']);
  } finally { close(context); }
});

test("reader view and export say why when Docs won't send the text", async () => {
  const context = fixture({ answer: () => textAnswer('gone', { status: 404 }) });
  try {
    const reader = await context.ask({ type: 'reader-text' });
    assert.equal(reader.code, 'google-docs');
    assert.match(reader.error, /couldn't find this document/);
    const sentences = await context.ask({ type: 'reading-sentences' });
    assert.equal(sentences.code, 'google-docs');
    assert.match(sentences.error, /couldn't find this document/);
  } finally { close(context); }
});

test('reading resumes where it stopped in the document, whichever address it is open at', async () => {
  const store = { settings: { engine: 'gemini' } };
  let context = fixture({ store });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    context.play(context.speaks()[0]);
    await until(() => context.speaks().length === 2, 'the second clip');
    context.message({ type: 'tts-event', event: 'started', seq: context.speaks()[1].seq });
    await until(() => store.positions?.[`gdoc:${ID}:t.0`], 'the saved position');
  } finally { close(context); }

  context = fixture({ store, url: `https://docs.google.com/document/u/0/d/${ID}/view?tab=t.0` });
  try {
    context.message({ type: 'control', action: 'toggle' });
    await until(() => context.speaks().length === 1, 'the first clip');
    assert.equal(context.speaks()[0].text, 'We left at dawn.');
  } finally { close(context); }
});
