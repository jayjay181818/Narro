import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DocError, docBlocks, docKey, docSentences, docTitle, exportUrl, fetchDocText, googleDocAt, readGoogleDoc, sameDoc, withoutComments,
} from '../src/google-docs.js';

// A made-up document id, as long as Docs' own.
const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz';
const DOCS = `https://docs.google.com/document/d/${ID}`;

test('a Google Doc in the editor is recognised, with its account slot, tab and sharing key', () => {
  assert.deepEqual(googleDocAt(`${DOCS}/edit`), { id: ID, path: `/document/d/${ID}`, tab: '', params: {} });
  assert.deepEqual(googleDocAt(`https://docs.google.com/document/u/1/d/${ID}/edit?tab=t.abc123#heading=h.x`),
    { id: ID, path: `/document/u/1/d/${ID}`, tab: 't.abc123', params: { tab: 't.abc123' } });
  assert.deepEqual(googleDocAt(`${DOCS}/edit?usp=sharing&resourcekey=0-key&authuser=2`).params, { resourcekey: '0-key', authuser: '2' });
  for (const end of ['', '/', '/view', '/preview', '/edit?pli=1', '/comment']) assert.equal(googleDocAt(`${DOCS}${end}`)?.id, ID, end);
});

test('pages that are not a document in the editor are not Google Docs to download', () => {
  for (const href of [
    `https://docs.google.com/document/d/e/2PACX-${ID}/pub`, // published to the web: an ordinary page
    `${DOCS}/mobilebasic`, // its text is on the page
    `${DOCS}/pub`,
    'https://docs.google.com/document/u/0/', // the list of documents
    'https://docs.google.com/document/d/short/edit',
    `https://docs.google.com/spreadsheets/d/${ID}/edit`,
    `https://docs.google.com/document/u/x/d/${ID}/edit`,
    `http://docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com.example.org/document/d/${ID}/edit`,
    `https://drive.google.com/file/d/${ID}/view`,
    DOCS + '/copy',
    DOCS + '/export?format=txt',
    'not an address',
    '',
  ]) assert.equal(googleDocAt(href), null, href);
});

test("the download is asked of Docs' own address, for the same account, tab and key", () => {
  assert.equal(exportUrl(googleDocAt(`${DOCS}/edit`)), `https://docs.google.com/document/d/${ID}/export?format=txt`);
  const url = new URL(exportUrl(googleDocAt(`https://docs.google.com/document/u/2/d/${ID}/edit?tab=t.0&resourcekey=0-k&authuser=1&usp=sharing`)));
  assert.equal(url.origin + url.pathname, `https://docs.google.com/document/u/2/d/${ID}/export`);
  assert.deepEqual(Object.fromEntries(url.searchParams), { format: 'txt', tab: 't.0', resourcekey: '0-k', authuser: '1' });
});

test("a document's tab and name", () => {
  const doc = googleDocAt(`${DOCS}/edit`);
  const tab = googleDocAt(`${DOCS}/edit?tab=t.0`);
  const other = googleDocAt(`${DOCS}/edit?tab=t.xyz`);
  assert.equal(sameDoc(doc, tab), true, 'Docs adding the first tab to the address is the same tab');
  assert.equal(sameDoc(tab, tab), true);
  assert.equal(sameDoc(tab, other), false);
  assert.equal(sameDoc(doc, other), false);
  assert.equal(sameDoc(doc, googleDocAt(DOCS + '/edit?authuser=1')), false);
  assert.equal(sameDoc(tab, doc), false);
  assert.equal(sameDoc(doc, googleDocAt(`${DOCS.replace(ID, ID.replace('A', 'B'))}/edit`)), false);
  assert.equal(sameDoc(doc, null), false);
  assert.equal(docKey(doc), `gdoc:${ID}`);
  assert.equal(docKey(tab), `gdoc:${ID}:t.0`);
  assert.equal(docTitle('Trip notes - Google Docs'), 'Trip notes');
  assert.equal(docTitle('Google Docs'), 'Google Docs');
});

// What Docs answers: the export redirects to googleusercontent.com, which sends the text.
const TEXT_URL = 'https://doc-0s-1c-docs.googleusercontent.com/export/abc/def';
function answer(body, { status = 200, type = 'text/plain; charset=utf-8', url = TEXT_URL } = {}) {
  const response = new Response(body, { status, headers: { 'content-type': type } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}
const docAt = googleDocAt(`${DOCS}/edit?tab=t.0`);

test('the text is downloaded the way the tab would: its cookies for Docs, nothing cached', async () => {
  const asked = [];
  const read = await fetchDocText(docAt, { fetch: async (url, options) => { asked.push({ url, options }); return answer('Hello there.\r\n'); } });
  assert.deepEqual(read, { text: 'Hello there.\r\n', truncated: false });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, `https://docs.google.com/document/d/${ID}/export?format=txt&tab=t.0`);
  assert.equal(asked[0].options.credentials, 'same-origin');
  assert.equal(asked[0].options.cache, 'no-store');
  assert.equal(asked[0].options.redirect, 'follow');
  assert.equal(asked[0].options.mode, undefined, 'not same-origin only: the text comes from googleusercontent.com');
  assert.ok(asked[0].options.signal instanceof AbortSignal);
  // Docs' own address answering directly is fine too.
  assert.equal((await fetchDocText(docAt, { fetch: async () => answer('Hi.', { url: exportUrl(docAt) }) })).text, 'Hi.');
});

const reasonFor = async (fetch, options = {}) => {
  try {
    await fetchDocText(docAt, { fetch, ...options });
  } catch (error) {
    assert.ok(error instanceof DocError, String(error));
    assert.equal(error.code, 'google-docs');
    assert.ok(error.message.length > 20);
    return error.reason;
  }
  assert.fail('expected a DocError');
};

test("Docs' refusals each get their own words", async () => {
  assert.equal(await reasonFor(async () => answer('no', { status: 403, type: 'text/html' })), 'denied');
  assert.equal(await reasonFor(async () => answer('no', { status: 401 })), 'denied');
  assert.equal(await reasonFor(async () => answer('gone', { status: 404 })), 'missing');
  assert.equal(await reasonFor(async () => answer('slow', { status: 429 })), 'busy');
  assert.equal(await reasonFor(async () => answer('oops', { status: 503 })), 'server');
  assert.equal(await reasonFor(async () => answer('odd', { status: 400 })), 'failed');
});

test('a page instead of the text (a sign-in page, say) is never read out', async () => {
  assert.equal(await reasonFor(async () => answer('<html>Sign in</html>', { type: 'text/html; charset=utf-8' })), 'not-text');
  assert.equal(await reasonFor(async () => answer('x', { type: 'text/plain-other' })), 'not-text');
  assert.equal(await reasonFor(async () => answer('{}', { type: 'application/json' })), 'not-text');
  assert.equal(await reasonFor(async () => answer('Sign in', { url: 'https://accounts.google.com/ServiceLogin?continue=x' })), 'denied');
  assert.equal(await reasonFor(async () => answer('x', { url: 'https://googleusercontent.com.example.org/x' })), 'denied');
  assert.equal(await reasonFor(async () => answer('x', { url: 'http://doc-0s.googleusercontent.com/x' })), 'denied');
});

test('no answer: unreachable, or too slow', async () => {
  assert.equal(await reasonFor(async () => { throw new TypeError('Failed to fetch'); }), 'unreachable');
  const hang = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  assert.equal(await reasonFor(hang, { timeout: 30 }), 'timeout');
});

test('stopping cancels the download and throws why it stopped, not a Docs problem', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const hang = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }));
  const pending = fetchDocText(docAt, { fetch: hang, signal: controller.signal });
  const reason = new Error('stopped');
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(cancelled, true);
  // Already stopped: not even asked.
  const stopped = AbortSignal.abort(reason);
  await assert.rejects(fetchDocText(docAt, { fetch: async (url, { signal }) => { signal.throwIfAborted(); return answer('x'); }, signal: stopped }), (error) => error === reason);
});

test('a very long document is read up to the limit, ending on a whole line', async () => {
  const body = 'First line.\nSecond line.\nThird line is cut here';
  // Streamed in small pieces, as a large download is.
  const stream = () => new ReadableStream({
    start(controller) {
      for (let i = 0; i < body.length; i += 5) controller.enqueue(new TextEncoder().encode(body.slice(i, i + 5)));
      controller.close();
    },
  });
  const read = await fetchDocText(docAt, { fetch: async () => answer(stream()), maxBytes: 30 });
  assert.deepEqual(read, { text: 'First line.\nSecond line.\n', truncated: true });
  const whole = await fetchDocText(docAt, { fetch: async () => answer(stream()), maxBytes: body.length });
  assert.deepEqual(whole, { text: body, truncated: false });
  // Letters of more than one byte split across pieces come out whole.
  const accents = 'Café crème. Über alles.';
  const bytes = new TextEncoder().encode(accents);
  const split = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } });
  assert.equal((await fetchDocText(docAt, { fetch: async () => answer(split) })).text, accents);
});

test('the text as paragraphs: line endings, the byte-order mark, lists, tables and rules', () => {
  const raw = '﻿Trip notes\r\n\r\nWe left early.  The sea was calm.\r\n* Bring a coat\r\n1. Pack the night before\r\n   ii) Check the tide\r\nName\tPlace\tWhen\r\n________________\r\n\r\n- \r\n2024\r\n';
  assert.deepEqual(docBlocks(raw), [
    { kind: 'p', text: 'Trip notes' },
    { kind: 'p', text: 'We left early. The sea was calm.' },
    { kind: 'li', text: 'Bring a coat' },
    { kind: 'li', text: 'Pack the night before' },
    { kind: 'li', text: 'Check the tide' },
    { kind: 'p', text: 'Name' },
    { kind: 'p', text: 'Place' },
    { kind: 'p', text: 'When' },
    { kind: 'p', text: '2024' },
  ]);
  // What only looks like a list number is read as it is.
  assert.deepEqual(docBlocks('(123) 456 - 7890\r\n3.5 million people moved.\r\n2024. A year.\r\n1) First\r\n'), [
    { kind: 'p', text: '(123) 456 - 7890' },
    { kind: 'p', text: '3.5 million people moved.' },
    { kind: 'p', text: '2024. A year.' },
    { kind: 'li', text: 'First' },
  ]);
  assert.deepEqual(docBlocks(''), []);
  assert.deepEqual(docBlocks(null), []);
});

test("comments are left out: their marks in the text and their words at the end", () => {
  const raw = 'The boat left at dawn.[a] Nobody saw it go.[b]\n\nThe end.\n\n[a]Was it dawn?\n[b]Someone did.\nA reply to it.';
  assert.equal(withoutComments(raw), 'The boat left at dawn. Nobody saw it go.\n\nThe end.\n');
  assert.deepEqual(docBlocks(raw).map((b) => b.text), ['The boat left at dawn. Nobody saw it go.', 'The end.']);
  // A footnote after the list ends it; footnote marks stay.
  const notes = 'Fact one.[1] Opinion.[a]\n[a]Really?\n[1] A source.';
  assert.equal(withoutComments(notes), 'Fact one.[1] Opinion.\n[1] A source.');
  // Many comments are labelled a…z, then aa, ab.
  const labels = Array.from({ length: 28 }, (_, n) => (n < 26 ? String.fromCharCode(97 + n) : `a${String.fromCharCode(97 + n - 26)}`));
  const many = `${labels.map((l) => `Line[${l}]`).join(' ')}\n${labels.map((l) => `[${l}]Note ${l}`).join('\n')}`;
  assert.equal(withoutComments(many), labels.map(() => 'Line').join(' '));
});

test('text that only looks like comments is left as it is', () => {
  for (const text of [
    'No marks in the text.\n[a]A line that starts with a label.',
    '[a]Only a list, nothing before it.',
    'Body[a]\n[a]First\n[b]An ordinary labelled paragraph with no matching marker',
    'Body[a][c]\n[a]First\n[c]Skips b', // labels out of order
    'Body[a][b]\n[a]First\n[b]Second\n[d]Not next', // one out of order further down
  ]) assert.equal(withoutComments(text), text, text);
});

test('the reading list: sentences with their paragraph, nothing dropped at the end', () => {
  const blocks = docBlocks('Hello there. How are you?\n* A list item\nNo full stop at the end');
  assert.deepEqual(docSentences(blocks), [
    { text: 'Hello there.', blockIndex: 0 },
    { text: 'How are you?', blockIndex: 0 },
    { text: 'A list item', blockIndex: 1 },
    { text: 'No full stop at the end', blockIndex: 2 },
  ]);
});

test('readGoogleDoc reads the open document as one call', async () => {
  const read = await readGoogleDoc(`${DOCS}/edit`, { fetch: async () => answer('﻿One. Two.\r\nThree.\r\n') });
  assert.equal(read.doc.id, ID);
  assert.equal(read.truncated, false);
  assert.deepEqual(read.sentences.map((s) => s.text), ['One.', 'Two.', 'Three.']);
  await assert.rejects(readGoogleDoc('https://example.com/', { fetch: async () => answer('x') }), (error) => error instanceof DocError);
});
