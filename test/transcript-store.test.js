import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  READER_TRANSCRIPT_KEY,
  MAX_TRANSCRIPT_BYTES,
  MAX_TRANSCRIPT_SENTENCES,
  MAX_SENTENCE_CHARS,
  normalizeTranscript,
  isValidTranscript,
  sourceLabel,
  detectSource,
  buildTranscriptSentences,
  paragraphIndexForSentence,
  firstSentenceOfParagraph,
  sentenceRangeForParagraph,
  groupSentencesByParagraph,
} from '../src/transcript-store.js';
import { REMOTE_ACTIONS, seekSentenceTarget } from '../src/reader-state.js';
import { paragraphsOf } from '../src/paragraphs.js';
import { fakeChrome } from './helpers/fake-chrome.js';
import { fakeArea } from './helpers/fake-storage.js';

const encoder = new TextEncoder();
const utf8Bytes = (value) => encoder.encode(JSON.stringify(value)).length;

// --- Pure transcript-store tests ----------------------------------------------------------------

test('normalizeTranscript validates and preserves valid payloads with 1-to-1 sentence alignment', () => {
  const input = {
    tabId: 12,
    url: '  https://docs.google.com/document/d/abc123/edit  ',
    title: '  Quarterly Plan  ',
    source: 'google-docs',
    sentences: [
      { text: 'First sentence.', paragraphIndex: 0 },
      { text: 'Second sentence.', paragraphIndex: 0 },
      { text: 'Next paragraph.', paragraphIndex: 1 },
    ],
  };
  const normalized = normalizeTranscript(input, { now: 1700000000000 });
  assert.deepEqual(normalized, {
    tabId: 12,
    url: 'https://docs.google.com/document/d/abc123/edit',
    title: 'Quarterly Plan',
    source: 'google-docs',
    sentences: [
      { text: 'First sentence.', paragraphIndex: 0 },
      { text: 'Second sentence.', paragraphIndex: 0 },
      { text: 'Next paragraph.', paragraphIndex: 1 },
    ],
    totalSentences: 3,
    truncated: false,
    updatedAt: 1700000000000,
  });
  assert.equal(isValidTranscript(normalized), true);
  assert.equal(READER_TRANSCRIPT_KEY, 'readerTranscript');
});

test('normalizeTranscript rejects malformed, empty or out-of-range payloads', () => {
  const validSentence = { text: 'Hello.', paragraphIndex: 0 };
  for (const bad of [
    null,
    undefined,
    'not an object',
    { tabId: -1, sentences: [validSentence] },
    { tabId: 1.5, sentences: [validSentence] },
    { tabId: '1', sentences: [validSentence] },
    { tabId: 1, sentences: [] },
    { tabId: 1, sentences: 'bad' },
    { tabId: 1, sentences: [{ text: '   ', paragraphIndex: 0 }] },
    { tabId: 1, sentences: [{ text: 123, paragraphIndex: 0 }] },
    { tabId: 1, sentences: [{ text: 'Hello.', paragraphIndex: -1 }] },
    { tabId: 1, sentences: [{ text: 'Hello.', paragraphIndex: 0.5 }] },
    { tabId: 1, sentences: [validSentence, null] },
  ]) {
    assert.equal(normalizeTranscript(bad), null, JSON.stringify(bad));
  }
  assert.equal(isValidTranscript(null), false);
  assert.equal(isValidTranscript({ tabId: 1, url: '', title: '', source: 'bad', sentences: [validSentence], totalSentences: 1, truncated: false }), false);
});

test('normalizeTranscript enforces sentence count cap and byte cap with UTF-8 accuracy', () => {
  // Sentence count cap
  const many = Array.from({ length: 25 }, (_, i) => ({ text: `Sentence ${i + 1}.`, paragraphIndex: Math.floor(i / 5) }));
  const cappedCount = normalizeTranscript({ tabId: 3, url: 'https://example.com', title: 'Long', source: 'page', sentences: many }, { maxSentences: 10, now: 100 });
  assert.equal(cappedCount.sentences.length, 10);
  assert.equal(cappedCount.totalSentences, 25);
  assert.equal(cappedCount.truncated, true);

  // Default constants stay well below chrome.storage.session 10 MB quota
  assert.equal(MAX_TRANSCRIPT_BYTES, 250 * 1024);
  assert.equal(MAX_TRANSCRIPT_SENTENCES, 2000);

  // Byte cap with multi-byte Japanese characters (3 UTF-8 bytes per char)
  const multibyte = Array.from({ length: 40 }, (_, i) => ({ text: `文${i}：${'あ'.repeat(30)}`, paragraphIndex: i }));
  const maxBytes = 1200;
  const cappedBytes = normalizeTranscript({ tabId: 4, url: 'https://example.jp', title: '日本語', source: 'reader', sentences: multibyte }, { maxBytes, now: 200 });
  assert.ok(cappedBytes);
  assert.equal(cappedBytes.truncated, true);
  assert.equal(cappedBytes.totalSentences, 40);
  assert.ok(cappedBytes.sentences.length > 0 && cappedBytes.sentences.length < 40);
  assert.ok(utf8Bytes(cappedBytes) <= maxBytes, `serialized size ${utf8Bytes(cappedBytes)} <= ${maxBytes}`);

  // Huge single sentence is bounded at MAX_SENTENCE_CHARS and marked truncated
  const giant = normalizeTranscript({ tabId: 5, url: '', title: '', source: 'unknown-source', sentences: [{ text: 'a'.repeat(MAX_SENTENCE_CHARS + 500), paragraphIndex: 0 }] });
  assert.equal(giant.source, 'page', 'unknown source falls back to page');
  assert.equal(giant.sentences[0].text.length, MAX_SENTENCE_CHARS);
  assert.equal(giant.truncated, true);
});

test('source helpers and sentence-to-paragraph mapping helpers work accurately', () => {
  assert.equal(sourceLabel('google-docs'), 'Google Docs');
  assert.equal(sourceLabel('reader'), 'Reader view');
  assert.equal(sourceLabel('kindle'), 'Kindle');
  assert.equal(sourceLabel('selection'), 'Selection');
  assert.equal(sourceLabel('pdf'), 'PDF');
  assert.equal(sourceLabel('page'), 'Web page');
  assert.equal(sourceLabel('anything-else'), 'Web page');

  assert.equal(detectSource({ docs: true }), 'google-docs');
  assert.equal(detectSource({ kindle: true }), 'kindle');
  assert.equal(detectSource({ reader: true, pdf: true }), 'pdf');
  assert.equal(detectSource({ reader: true }), 'reader');
  assert.equal(detectSource({ selectionOnly: true }), 'selection');
  assert.equal(detectSource({}), 'page');

  const rawSentences = [
    { text: 'First.', blockIndex: 0 },
    { text: 'Second.', blockIndex: 0 },
    { text: 'Third.', blockIndex: 2 },
    { text: 'Fourth.', blockIndex: 5 },
    { text: 'Fifth.', blockIndex: 5 },
  ];
  const paragraphs = paragraphsOf(rawSentences);
  const built = buildTranscriptSentences(rawSentences, paragraphs);
  assert.deepEqual(built, [
    { text: 'First.', paragraphIndex: 0 },
    { text: 'Second.', paragraphIndex: 0 },
    { text: 'Third.', paragraphIndex: 1 },
    { text: 'Fourth.', paragraphIndex: 2 },
    { text: 'Fifth.', paragraphIndex: 2 },
  ]);

  const transcript = normalizeTranscript({ tabId: 1, url: 'https://example.com', title: 'Doc', source: 'page', sentences: built });
  assert.equal(paragraphIndexForSentence(transcript, 0), 0);
  assert.equal(paragraphIndexForSentence(transcript, 1), 0);
  assert.equal(paragraphIndexForSentence(transcript, 2), 1);
  assert.equal(paragraphIndexForSentence(transcript, 4), 2);
  assert.equal(paragraphIndexForSentence(transcript, 5), -1);
  assert.equal(paragraphIndexForSentence(transcript, -1), -1);

  assert.equal(firstSentenceOfParagraph(transcript, 0), 0);
  assert.equal(firstSentenceOfParagraph(transcript, 1), 2);
  assert.equal(firstSentenceOfParagraph(transcript, 2), 3);
  assert.equal(firstSentenceOfParagraph(transcript, 3), -1);
  assert.equal(firstSentenceOfParagraph(transcript, -1), -1);

  assert.deepEqual(sentenceRangeForParagraph(transcript, 0), { start: 0, end: 1 });
  assert.deepEqual(sentenceRangeForParagraph(transcript, 1), { start: 2, end: 2 });
  assert.deepEqual(sentenceRangeForParagraph(transcript, 2), { start: 3, end: 4 });
  assert.equal(sentenceRangeForParagraph(transcript, 9), null);

  const grouped = groupSentencesByParagraph(transcript);
  assert.deepEqual(grouped, [
    { paragraphIndex: 0, startIndex: 0, endIndex: 1, sentences: [{ index: 0, text: 'First.', paragraphIndex: 0 }, { index: 1, text: 'Second.', paragraphIndex: 0 }] },
    { paragraphIndex: 1, startIndex: 2, endIndex: 2, sentences: [{ index: 2, text: 'Third.', paragraphIndex: 1 }] },
    { paragraphIndex: 2, startIndex: 3, endIndex: 4, sentences: [{ index: 3, text: 'Fourth.', paragraphIndex: 2 }, { index: 4, text: 'Fifth.', paragraphIndex: 2 }] },
  ]);
});

test('reader-state seek-sentence validates bounds against sentenceCount', () => {
  assert.ok(REMOTE_ACTIONS.includes('seek-sentence'));
  const state = { tabId: 7, status: 'paused', title: 'Doc', sentenceIndex: 1, sentenceCount: 10, paragraphIndex: 0, paragraphCount: 3 };
  assert.equal(seekSentenceTarget(state, 0), 0);
  assert.equal(seekSentenceTarget(state, 9), 9);
  for (const bad of [-1, 10, 1.5, '2', null, undefined, NaN, Infinity]) {
    assert.equal(seekSentenceTarget(state, bad), null, String(bad));
  }
  assert.equal(seekSentenceTarget({ tabId: 7, status: 'loading', title: 'Doc' }, 0), null);
  assert.equal(seekSentenceTarget(null, 0), null);
});

// --- Content script transcript emission & seek-sentence (normal page + Google Docs) -------------

const contentBundle = (await build({ entryPoints: ['src/content.js'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome116' })).outputFiles[0].text;
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (const end = Date.now() + 5000; !check();) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

test('content.js emits live transcript and jumps directly via seek-sentence while paused', async () => {
  const dom = new JSDOM(
    '<!doctype html><html><head><title>Harbour Notes</title></head><body><p>Boats left early. Gulls stayed behind.</p><p>Rain came by noon.</p></body></html>',
    { url: 'https://example.com/harbour', runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { window } = dom;
  const listeners = new Set();
  const messages = [];
  window.structuredClone = structuredClone;
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  window.Range.prototype.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 10, right: 200, width: 190, height: 20 });
  window.Range.prototype.getClientRects = () => [window.Range.prototype.getBoundingClientRect()];
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      sendMessage: async (msg) => { messages.push(msg); return { ok: true, resumed: true }; },
    },
    storage: {
      local: { get: async (k) => (k === 'settings' ? { settings: { engine: 'system' } } : {}), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  window.eval(contentBundle);
  const ask = (msg) => new Promise((resolve) => {
    for (const fn of listeners) fn(msg, {}, resolve);
  });
  try {
    await ask({ type: 'control', action: 'toggle' });
    await until(() => messages.some((m) => m.type === 'reader-transcript'), 'transcript report');
    const report = messages.find((m) => m.type === 'reader-transcript');
    assert.equal(report.title, 'Harbour Notes');
    assert.equal(report.url, 'https://example.com/harbour');
    assert.equal(report.source, 'page');
    assert.deepEqual(Array.from(report.sentences, (s) => ({ text: s.text, paragraphIndex: s.paragraphIndex })), [
      { text: 'Boats left early.', paragraphIndex: 0 },
      { text: 'Gulls stayed behind.', paragraphIndex: 0 },
      { text: 'Rain came by noon.', paragraphIndex: 1 },
    ]);

    // Pause, then seek directly to sentence 2
    const firstSpeak = messages.find((m) => m.type === 'speak');
    for (const fn of listeners) fn({ type: 'tts-event', event: 'started', seq: firstSpeak.seq }, {}, () => {});
    await ask({ type: 'control', action: 'toggle' }); // pause
    const reply = await ask({ type: 'control', action: 'seek-sentence', sentenceIndex: 2 });
    assert.equal(reply.ok, true);
    await until(() => messages.filter((m) => m.type === 'speak').at(-1)?.text === 'Rain came by noon.', 'jumped sentence');

    // Invalid sentence index is refused
    const bad = await ask({ type: 'control', action: 'seek-sentence', sentenceIndex: 99 });
    assert.match(bad.error, /no such sentence/i);
  } finally {
    for (const fn of listeners) fn({ type: 'control', action: 'stop' }, {}, () => {});
    window.close();
  }
});

test('content.js emits google-docs transcript and supports seek-sentence on canvas Google Docs', async () => {
  const docId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz';
  const docUrl = `https://docs.google.com/document/d/${docId}/edit?tab=t.0`;
  const dom = new JSDOM(
    '<!doctype html><html lang="en"><head><title>Field Guide - Google Docs</title></head><body><canvas width="600" height="800"></canvas></body></html>',
    { url: docUrl, runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const { window } = dom;
  const listeners = new Set();
  const messages = [];
  window.structuredClone = structuredClone;
  window.TextDecoder = TextDecoder;
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  window.fetch = async () => {
    const res = new Response('Field Guide\r\n\r\nFirst line. Second line.\r\n\r\nClosing note.\r\n', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
    Object.defineProperty(res, 'url', { value: 'https://doc-0k-2c-docs.googleusercontent.com/export/one-time' });
    return res;
  };
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      sendMessage: async (msg) => { messages.push(msg); return msg.type === 'cached' ? { index: -1 } : { ok: true }; },
    },
    storage: {
      local: { get: async (k) => (k === 'settings' ? { settings: { engine: 'system' } } : {}), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  window.eval(contentBundle);
  const ask = (msg) => new Promise((resolve) => {
    for (const fn of listeners) fn(msg, {}, resolve);
  });
  try {
    await ask({ type: 'control', action: 'toggle' });
    await until(() => messages.some((m) => m.type === 'reader-transcript'), 'google docs transcript');
    const report = messages.find((m) => m.type === 'reader-transcript');
    assert.equal(report.source, 'google-docs');
    assert.equal(report.title, 'Field Guide');
    assert.deepEqual(Array.from(report.sentences, (s) => ({ text: s.text, paragraphIndex: s.paragraphIndex })), [
      { text: 'Field Guide', paragraphIndex: 0 },
      { text: 'First line.', paragraphIndex: 1 },
      { text: 'Second line.', paragraphIndex: 1 },
      { text: 'Closing note.', paragraphIndex: 2 },
    ]);

    const seek = await ask({ type: 'control', action: 'seek-sentence', sentenceIndex: 2 });
    assert.equal(seek.ok, true);
    await until(() => messages.filter((m) => m.type === 'speak').at(-1)?.text === 'Second line.', 'google docs sentence jump');
  } finally {
    for (const fn of listeners) fn({ type: 'control', action: 'stop' }, {}, () => {});
    window.close();
  }
});

// --- Service worker transcript storage, seek-sentence relay & side panel context menu -----------

test('background stores bounded transcript, relays seek-sentence, clears on idle/close, and registers side panel menu', async () => {
  const MODELS = readFileSync(new URL('../src/models.json', import.meta.url), 'utf8');
  const local = fakeArea({}, { name: 'local' });
  const session = fakeArea({}, { name: 'session' });
  const sync = fakeArea({}, { name: 'sync' });
  const fake = fakeChrome({ local, sync, session });
  const createdMenus = [];
  const sidePanelOpened = [];
  fake.chrome.contextMenus.create = (item) => createdMenus.push(item);
  fake.chrome.sidePanel = { open: async (opts) => { sidePanelOpened.push(opts); } };

  globalThis.chrome = fake.chrome;
  globalThis.location = fake.location;
  globalThis.fetch = async (url) => {
    if (url === fake.chrome.runtime.getURL('models.json')) return new Response(MODELS);
    throw new Error(`unexpected fetch: ${url}`);
  };
  await import(`../src/background.js?transcript-test=${Date.now()}`);

  // Trigger onInstalled to verify context menu creation
  for (const fn of fake.chrome.runtime.onInstalled.listeners) fn({ reason: 'install' });
  const sidePanelMenu = createdMenus.find((m) => m.id === 'open-sidepanel');
  assert.ok(sidePanelMenu);
  assert.equal(sidePanelMenu.title, 'Open Tellry side panel');

  // Clicking the context menu opens the side panel for that window
  for (const fn of fake.chrome.contextMenus.onClicked.listeners) fn({ menuItemId: 'open-sidepanel' }, { id: 9, windowId: 42 });
  assert.deepEqual(sidePanelOpened, [{ windowId: 42 }]);

  // Tab 9 reports state + transcript
  const tab9 = fake.senders.tab(9);
  await fake.send({
    type: 'reader-state',
    status: 'playing',
    sentenceIndex: 0,
    sentenceCount: 2,
    paragraphIndex: 0,
    paragraphCount: 1,
  }, tab9);
  const res = await fake.send({
    type: 'reader-transcript',
    url: 'https://docs.google.com/document/d/12345678901234567890/edit',
    title: 'Design Doc',
    source: 'google-docs',
    sentences: [
      { text: 'First sentence.', paragraphIndex: 0 },
      { text: 'Second sentence.', paragraphIndex: 0 },
    ],
  }, tab9);
  assert.deepEqual(res, { ok: true, count: 2, truncated: false });

  const stored = session.peek(READER_TRANSCRIPT_KEY);
  assert.equal(stored.tabId, 9);
  assert.equal(stored.source, 'google-docs');
  assert.equal(stored.sentences.length, 2);

  // Remote seek-sentence relays valid index and rejects out-of-range index
  const beforeSent = fake.sentToTabs.length;
  const seekOk = await fake.send({ type: 'remote-control', action: 'seek-sentence', sentenceIndex: 1 }, fake.senders.options);
  assert.deepEqual(seekOk, { ok: true });
  assert.deepEqual(fake.sentToTabs.at(-1), { tabId: 9, msg: { type: 'control', action: 'seek-sentence', sentenceIndex: 1 } });

  const seekBad = await fake.send({ type: 'remote-control', action: 'seek-sentence', sentenceIndex: 5 }, fake.senders.options);
  assert.match(seekBad.error, /no such sentence/i);
  assert.equal(fake.sentToTabs.length, beforeSent + 1);

  // Another tab going idle does NOT clear tab 9's transcript
  await fake.send({ type: 'reader-state', status: 'idle' }, fake.senders.tab(99));
  assert.equal(session.peek(READER_TRANSCRIPT_KEY)?.tabId, 9);

  // Tab 9 going idle clears its transcript
  await fake.send({ type: 'reader-state', status: 'idle' }, tab9);
  assert.equal(session.peek(READER_TRANSCRIPT_KEY), undefined);

  // Subframe transcript messages are rejected
  const subRes = await fake.send({
    type: 'reader-transcript',
    url: 'https://example.com/embed',
    title: 'Embed',
    source: 'page',
    sentences: [{ text: 'Subframe text.', paragraphIndex: 0 }],
  }, { ...tab9, frameId: 2 });
  assert.equal(subRes?.ok, false);

  // Tab removal also clears transcript
  await fake.send({
    type: 'reader-transcript',
    url: 'https://example.com',
    title: 'Again',
    source: 'page',
    sentences: [{ text: 'Hello again.', paragraphIndex: 0 }],
  }, tab9);
  assert.equal(session.peek(READER_TRANSCRIPT_KEY)?.tabId, 9);
  for (const fn of fake.chrome.tabs.onRemoved.listeners) fn(9);
  await wait(20);
  assert.equal(session.peek(READER_TRANSCRIPT_KEY), undefined);

  // Reader port disconnect (navigation/reload) also clears transcript
  const disconnected = [];
  const port = {
    name: 'reader',
    sender: { tab: { id: 12 } },
    onDisconnect: { addListener: (fn) => disconnected.push(fn) },
  };
  for (const fn of fake.chrome.runtime.onConnect.listeners) fn(port);
  await fake.send({
    type: 'reader-transcript',
    url: 'https://example.com/nav',
    title: 'Navigating',
    source: 'page',
    sentences: [{ text: 'Before reload.', paragraphIndex: 0 }],
  }, fake.senders.tab(12));
  assert.equal(session.peek(READER_TRANSCRIPT_KEY)?.tabId, 12);
  await Promise.all(disconnected.map((fn) => fn()));
  assert.equal(session.peek(READER_TRANSCRIPT_KEY), undefined);
});
