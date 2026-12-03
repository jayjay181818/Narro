import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { setUpExport, setUpExportEntry, money, saveName, lengthWords, duration, size, cleanTitle, EXPORT_REQUEST_KEY } from '../src/export-ui.js';

// Quotes as export-client.js gives them.
const quoteOf = (extra = {}) => ({
  id: 'q1', expiresAt: 600_000, supported: true, problem: null, problemText: null, title: '', engine: 'openai', model: 'gpt-4o-mini-tts',
  characters: 900, clips: 3, minutes: { low: 0.86, likely: 1, high: 1.2 },
  cost: { kind: 'estimate', usd: { low: 0.514, likely: 0.6, high: 0.72 }, basis: 'per-minute', rate: 0.6 },
  nextPrice: { from: '2027-01-01' }, remainderOf: null, ...extra,
});
const FREE = quoteOf({ id: 'qf', engine: 'localServer', model: 'kokoro', cost: { kind: 'free', usd: { low: 0, likely: 0, high: 0 }, basis: 'free', rate: null }, nextPrice: null });
const TINY = quoteOf({ id: 'qt', engine: 'elevenlabs', model: 'eleven_flash_v2_5', characters: 20, clips: 1, cost: { kind: 'exact', usd: { low: 0.0016, likely: 0.0016, high: 0.0016 }, basis: 'per-1k-characters', rate: 0.08 }, nextPrice: null });
const UNKNOWN = quoteOf({ id: 'qu', engine: 'openrouter', model: 'some/model', cost: { kind: 'unknown', usd: null, basis: 'unknown', rate: null }, nextPrice: null });
const SYSTEM = { ...quoteOf({ id: null, expiresAt: null }), supported: false, problem: 'system-voice' };

const running = (id, completed, total = 3) => ({ id, state: 'running', completed, total, seconds: completed * 5, bytes: 0, code: null, message: null, failedClip: null, file: null, remainder: false });

// A client that answers from scripts and records every call. `starts` items may be functions
// returning a promise (to hold a start open).
function fakeClient({ quotes = [], starts = [], statuses = {} } = {}) {
  const calls = [];
  let progress = () => {};
  let watcher = () => {};
  const next = (list) => {
    const item = list.shift();
    return typeof item === 'function' ? item() : item;
  };
  const client = {
    quote: async (source) => { calls.push(['quote', { ...source }]); return next(quotes); },
    start: async (quote) => { calls.push(['start', quote.id]); return next(starts); },
    cancelStart: async (quote) => { calls.push(['cancelStart', quote.id]); },
    dismiss: async (quote) => { calls.push(['dismiss', quote.id]); return { ok: true }; },
    cancel: async (id) => { calls.push(['cancel', id]); return { ok: true }; },
    status: async (id) => { calls.push(['status', id]); return statuses[id] ?? { id, state: 'gone' }; },
    release: async (id) => { calls.push(['release', id]); return { ok: true }; },
    fileUrl: (exported) => { calls.push(['fileUrl', exported.id]); return exported.file.url ?? `blob:chrome-extension://narro/${exported.id}`; },
    onProgress: (fn) => { progress = fn; },
    watchQuote: (fn) => { watcher = fn; },
  };
  return { client, calls, progress: (e) => progress(e), replaced: (id) => watcher(id), starts: () => calls.filter(([what]) => what === 'start').length };
}

// options.html's Save as audio tab with export-ui.js on it, the rest of Chrome faked. `request`: a
// tab the popup handed over.
async function page({ fake = fakeClient(), request, files, beforeStart, unlockKeys = () => unlocked.push(true), openSpending = null, openReader = async () => ({ ok: true }) } = {}) {
  const html = readFileSync('src/options.html', 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: 'chrome-extension://narro/options.html#export', pretendToBeVisual: true });
  const { window } = dom;
  const downloads = [];
  window.HTMLAnchorElement.prototype.click = function click() { downloads.push({ href: this.href, download: this.download }); };
  const stored = { ...(files ? { exportFiles: files } : {}), ...(request ? { [EXPORT_REQUEST_KEY]: request } : {}) };
  const storageListeners = [];
  const pending = new Map();
  let n = 0;
  const timers = { set: (fn, ms) => { pending.set(++n, { fn, ms }); return n; }, clear: (id) => pending.delete(id) };
  const fire = (test) => { for (const [id, t] of [...pending]) if (test(t.ms)) { pending.delete(id); t.fn(); } };
  const unlocked = [];
  const opened = [];
  const section = window.document.querySelector('#section-export');
  section.hidden = false;
  const api = await setUpExport({
    section, client: fake.client,
    storage: {
      get: async (key) => ({ [key]: stored[key] }),
      set: async (values) => Object.assign(stored, structuredClone(values)),
      remove: async (key) => { delete stored[key]; },
    },
    onStorage: { addListener: (fn) => storageListeners.push(fn) },
    tabs: { get: async (id) => ({ id, title: 'Rivers of the North' }) },
    now: () => 0, timers, beforeStart, unlockKeys: unlockKeys && (() => unlocked.push(true)), openSpending,
    openReader: async (tabId) => { opened.push(tabId); return openReader(tabId); },
  });
  const $ = (selector) => window.document.querySelector(selector);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  const shown = (selector) => !$(selector).hidden;
  const view = () => ({
    card: shown('#export-quote'),
    name: $('#export-name').textContent,
    facts: [...window.document.querySelectorAll('#export-facts > div')].map((row) => [row.querySelector('dt').textContent, [...row.querySelector('dd').children].map((c) => c.textContent).join(' | ') || row.querySelector('dd').textContent]),
    problem: shown('#export-problem') ? $('#export-problem').textContent : null,
    agree: shown('#export-agree-row') ? $('#export-agree-text').textContent : null,
    notice: shown('#export-notice') ? $('#export-notice-text').textContent : null,
    action: shown('#export-notice-action') ? $('#export-notice-action').textContent : null,
    start: shown('#export-start') ? `${$('#export-start').textContent}${$('#export-start').disabled ? ' (disabled)' : ''}` : null,
    cancel: shown('#export-cancel-start') ? $('#export-cancel-start').textContent : null,
    close: shown('#export-dismiss') ? $('#export-dismiss').textContent : null,
  });
  const rows = () => [...window.document.querySelectorAll('#export-files .export-file')].map((li) => ({
    name: li.querySelector('.export-file-name').textContent,
    part: li.querySelector('.export-part')?.textContent ?? null,
    status: li.querySelector('.export-file-status').textContent,
    buttons: [...li.querySelectorAll('button')].map((b) => b.textContent),
  }));
  const press = async (selector) => { $(selector).click(); await settle(); };
  const rowButton = (index, label) => [...window.document.querySelectorAll('#export-files .export-file')[index].querySelectorAll('button')].find((b) => b.textContent === label);
  const agree = async () => { $('#export-agree').click(); await settle(); };
  const live = () => { fire((ms) => ms === 50); return $('#export-live').textContent; };
  return { window, $, api, view, rows, press, rowButton, agree, settle, live, fire, pending, stored, storageListeners, unlocked, opened, downloads, fake };
}

test('money, lengths and file names, in words', () => {
  assert.deepEqual([money(0), money(0.0016), money(0.009), money(0.6), money(1234.5)], ['$0.00', '<$0.01', '<$0.01', '$0.60', '$1,234.50']);
  assert.equal(lengthWords({ low: 0.86, likely: 1, high: 1.2 }), 'About 1 minute');
  assert.equal(lengthWords({ low: 10, likely: 12, high: 14.4 }), 'About 12 minutes (10 to 14)');
  assert.equal(lengthWords({ low: 0.2, likely: 0.25, high: 0.3 }), 'Under a minute');
  assert.equal(lengthWords({ low: 90, likely: 95, high: 100 }), 'About 1 h 35 min');
  assert.deepEqual([duration(5.3), duration(252), duration(3725)], ['5 s', '4 min 12 s', '1 h 2 min']);
  assert.deepEqual([size(26_568), size(11_234_000)], ['27 KB', '11.2 MB']);
  assert.equal(saveName({ title: 'Tokyo: 東京', part: 1 }, { file: { partial: false } }), 'Tokyo 東京.mp3');
  assert.equal(saveName({ title: 'Tokyo', part: 1 }, { file: { partial: true } }), 'Tokyo (part 1).mp3');
  assert.equal(saveName({ title: 'Tokyo', part: 2 }, { file: { partial: false } }), 'Tokyo (part 2).mp3');
  assert.deepEqual([cleanTitle('Two columns · Narro reader view'), cleanTitle('Narro reader view'), cleanTitle('A · B')], ['Two columns', '', 'A · B']);
});

test("from the popup's button: the page's quote, its cost, and nothing made until it's agreed to and started", async () => {
  const fake = fakeClient({ quotes: [{ quote: quoteOf() }], starts: [{ ok: true, exportId: 'q1' }] });
  const p = await page({ fake, request: { tabId: 42, title: '' } });
  await p.settle();
  assert.deepEqual(fake.calls[0], ['quote', { tabId: 42, title: '' }]);
  assert.equal(EXPORT_REQUEST_KEY in p.stored, false, 'taken once: a reload asks for no second quote');
  assert.equal(p.window.document.activeElement, p.$('#export-name'), 'focus on the quote');
  assert.deepEqual(p.view(), {
    card: true, name: 'Rivers of the North',
    facts: [
      ['Voice', 'OpenAI · gpt-4o-mini-tts'], ['Length', 'About 1 minute'], ['Text', '900 characters, in 3 parts'],
      ['Cost', 'About $0.60 | An estimate from the length: between $0.51 and $0.72, at $0.6 a minute. | The price changes on 1 January 2027.'],
    ],
    problem: null, agree: 'I agree to pay about $0.60, and up to $0.72, for this file.', notice: null, action: null,
    start: 'Make the MP3 (disabled)', cancel: null, close: "Don't make it",
  });
  assert.match(p.$('#export-expiry').textContent, /^This price is good until .+\. Nothing is made, or paid for, until you press Make the MP3\.$/);
  assert.equal(p.live(), 'Rivers of the North: About $0.60. Agree to the cost, then press Make the MP3.');
  await p.press('#export-start');
  assert.equal(fake.starts(), 0, 'not without agreeing');
  await p.agree();
  assert.equal(p.view().start, 'Make the MP3');
  fake.progress(running('q1', 1)); // before Start's answer, as export-runner.js announces it
  await p.press('#export-start');
  assert.equal(fake.starts(), 1);
  assert.equal(p.view().card, false, 'the quote is used');
  assert.deepEqual(p.rows(), [{ name: 'Rivers of the North', part: null, status: 'Making the file: 1 of 3 parts done.', buttons: ['Cancel'] }], 'progress heard first is kept');
  assert.equal(p.window.document.activeElement, p.rowButton(0, 'Cancel'), 'focus goes with it');
  assert.deepEqual(p.stored.exportFiles, [{ id: 'q1', title: 'Rivers of the North', part: 1, remainderOf: null, startedAt: 0 }], 'kept for a reload');

  fake.progress(running('q1', 2));
  assert.equal(p.rows()[0].status, 'Making the file: 2 of 3 parts done.');
  assert.equal(p.$('#export-files progress').value, 2);
  assert.equal(p.$('#export-files progress').getAttribute('aria-label'), 'Progress: Rivers of the North');
  fake.progress({ ...running('q1', 3), state: 'done', seconds: 20, bytes: 80_000, file: { url: 'blob:x', bytes: 80_000, partial: false, clips: 3 } });
  assert.deepEqual(p.rows()[0], { name: 'Rivers of the North', part: null, status: 'Ready: 20 s, 80 KB.', buttons: ['Save MP3', 'Delete'] });
  assert.equal(p.live(), 'Rivers of the North is ready to save.');
  assert.equal(p.rowButton(0, 'Save MP3').getAttribute('aria-label'), 'Save MP3: Rivers of the North');
  p.rowButton(0, 'Save MP3').click();
  await p.settle();
  assert.deepEqual(p.downloads, [{ href: 'blob:x', download: 'Rivers of the North.mp3' }], "the offscreen document's URL for it (it revokes it on release)");
  p.rowButton(0, 'Delete').click();
  await p.settle();
  assert.deepEqual(fake.calls.at(-1), ['release', 'q1']);
  assert.deepEqual([p.rows(), p.stored.exportFiles], [[], []]);
  assert.equal(p.window.document.activeElement, p.$('#export-title'));
});

test('free, under a cent, unknown, and a voice that cannot export', async () => {
  const fake = fakeClient({ quotes: [{ quote: FREE }, { quote: TINY }, { quote: UNKNOWN }, { quote: SYSTEM }] });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 1 });
  assert.deepEqual([p.view().facts.at(-1), p.view().agree, p.view().start], [['Cost', 'Free'], null, 'Make the MP3'], 'free: nothing to agree to');
  await p.api.requestQuote({ tabId: 1 });
  assert.deepEqual(p.view().facts.at(-1), ['Cost', '<$0.01 | 20 characters at $0.08 per 1,000. ElevenLabs may take it from your plan instead.']);
  assert.equal(p.view().agree, 'I agree to pay <$0.01 for this file.');
  await p.api.requestQuote({ tabId: 1 });
  assert.deepEqual(p.view().facts.at(-1), ['Cost', "Unknown | Narro doesn't know what this voice charges, so it can't say what this file costs."]);
  assert.equal(p.view().agree, "I understand this file may cost money, and that Narro can't say how much.");
  assert.equal(p.view().start, 'Make the MP3 (disabled)', 'an unknown price is agreed to like any other');
  await p.api.requestQuote({ tabId: 1 });
  assert.deepEqual([p.view().problem, p.view().start, p.view().agree, p.view().close], [
    "System voices play through your computer's speech service, which gives Narro no audio to save. Choose another voice to save audio.", null, null, 'Close',
  ]);
  await p.press('#export-dismiss');
  assert.equal(p.view().card, false);
  assert.equal(fake.calls.some(([what]) => what === 'dismiss'), false, 'no quote was kept for it');
});

test('a quote closed before it arrives is dismissed when it does', async () => {
  let answer;
  const fake = fakeClient({ quotes: [() => new Promise((resolve) => { answer = resolve; })] });
  const p = await page({ fake });
  const asking = p.api.requestQuote({ tabId: 42 });
  await p.settle();
  assert.equal(p.$('#export-wait').textContent, 'Working out how long it is and what it costs…');
  await p.press('#export-dismiss');
  answer({ quote: quoteOf({ id: 'late' }) });
  await asking;
  assert.deepEqual(fake.calls.at(-1), ['dismiss', 'late']);
  assert.equal(p.view().card, false);
});

test("a price change at Start shows the new price and waits for a new agreement, even when it can't be exported any more", async () => {
  const fake = fakeClient({
    quotes: [{ quote: quoteOf() }],
    starts: [
      { code: 'price-changed', quote: quoteOf({ id: 'q7', cost: { kind: 'estimate', usd: { low: 0.69, likely: 0.8, high: 0.96 }, basis: 'per-minute', rate: 0.8 } }), message: 'The price changed since the quote: accept the new quote to export.' },
      { code: 'price-changed', quote: { ...SYSTEM, problem: 'too-long' }, message: 'This text can no longer be exported.' },
    ],
  });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  const changed = p.view();
  assert.equal(changed.notice, 'The price changed since your quote. Check the new one: nothing is made until you agree to it and press Make the MP3 again.');
  assert.equal(changed.facts.at(-1)[1].split(' | ')[0], 'About $0.80');
  assert.deepEqual([changed.start, p.$('#export-agree').checked], ['Make the MP3 (disabled)', false], 'agreeing again is needed');
  assert.equal(fake.starts(), 1);
  await p.agree();
  await p.press('#export-start');
  assert.deepEqual([p.view().notice, p.view().problem, p.view().start], [
    'The price changed since your quote, and this can no longer be saved as audio.', 'There is more text here than one file can take.', null,
  ]);
  assert.equal(fake.starts(), 2, 'one start for each press');
});

test('locked keys, a missing key and a busy export keep the quote for a Start the person presses', async () => {
  const fake = fakeClient({
    quotes: [{ quote: quoteOf() }],
    starts: [{ code: 'keys-locked' }, { code: 'no-key' }, { code: 'busy' }, { ok: true, exportId: 'q1' }],
  });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  assert.match(p.view().notice, /^Your API keys are locked\. Unlock them, then press Make the MP3 again\. This quote is good until .+\.$/);
  assert.deepEqual([p.view().action, p.view().start], ['Unlock your keys', 'Make the MP3']);
  await p.press('#export-notice-action');
  assert.deepEqual(p.unlocked, [true]);
  assert.equal(fake.starts(), 1, 'unlocking starts nothing');
  await p.press('#export-start');
  assert.match(p.view().notice, /^This voice has no API key\./);
  await p.press('#export-start');
  assert.match(p.view().notice, /^Another file is still being made. Press Try again once it has finished\./);
  assert.equal(p.view().start, 'Try again');
  await p.press('#export-start');
  assert.equal(fake.starts(), 4);
  assert.equal(p.rows().length, 1);
});

test('a quote that no longer applies offers a new one, and nothing starts by itself', async () => {
  const fake = fakeClient({
    quotes: [{ quote: quoteOf() }, { quote: quoteOf({ id: 'q2' }) }, { quote: quoteOf({ id: 'q3' }) }, { quote: quoteOf({ id: 'q4' }) }],
    starts: [{ code: 'voice-changed' }, { code: 'no-quote' }],
  });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  assert.deepEqual([p.view().notice, p.view().action, p.view().start], ['The voice changed after this quote, so it no longer applies.', 'Get a new quote', null]);
  await p.press('#export-notice-action');
  assert.deepEqual(fake.calls.filter(([what]) => what === 'quote').at(-1), ['quote', { tabId: 42, title: 'Rivers of the North' }]);
  assert.deepEqual([p.view().notice, p.view().start, p.$('#export-agree').checked], [null, 'Make the MP3 (disabled)', false]);
  await p.agree();
  await p.press('#export-start');
  assert.equal(p.view().notice, 'This quote was replaced by a newer one, asked for in another Narro tab, or it was already used.');
  await p.press('#export-notice-action');
  // Another tab's quote replaces this one.
  p.fake.replaced('q3');
  assert.equal(p.view().notice, null, 'its own quote is no news');
  p.fake.replaced('someone-else');
  assert.deepEqual([p.view().notice, p.view().start], ['A newer quote, asked for in another Narro tab, has replaced this one.', null]);
  // Expiry, when its time comes.
  await p.press('#export-notice-action');
  p.fire((ms) => ms === 600_000);
  assert.deepEqual([p.view().notice, p.view().start], ['This quote has expired. Get a new one to see the price now.', null]);
  assert.equal(fake.starts(), 2);
});

test("Cancel while it's starting stops the export as soon as it has an id; a start cancelled before it began closes quietly", async () => {
  let release;
  const fake = fakeClient({
    quotes: [{ quote: quoteOf() }, { quote: quoteOf({ id: 'q2' }) }],
    starts: [() => new Promise((resolve) => { release = resolve; }), { code: 'cancelled' }],
  });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  assert.deepEqual([p.view().start, p.view().cancel, p.view().close], ['Starting… (disabled)', 'Cancel', null]);
  await p.press('#export-cancel-start');
  assert.deepEqual(fake.calls.at(-1), ['cancelStart', 'q1']);
  assert.equal(p.view().cancel, 'Cancelling…');
  release({ ok: true, exportId: 'q1' });
  await p.settle();
  assert.deepEqual(fake.calls.at(-1), ['cancel', 'q1'], 'cancelled once it began');
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  assert.equal(p.view().card, false);
  assert.equal(p.live(), 'Cancelled.');
});

test("Chrome's permission for the voice's server is asked for on Start; refused, nothing starts", async () => {
  const fake = fakeClient({ quotes: [{ quote: FREE }] });
  const p = await page({ fake, beforeStart: async () => false });
  await p.api.requestQuote({ tabId: 42 });
  await p.press('#export-start');
  assert.equal(fake.starts(), 0);
  assert.equal(p.view().notice, "Narro needs your permission to reach this voice's server or service. Press Make the MP3 to be asked again.");
});

test('an export that stopped part way: its finished part saved, the rest quoted only when asked, as part two', async () => {
  const cut = {
    id: 'cut', state: 'stopped', completed: 2, total: 5, seconds: 8, bytes: 32_000, code: 'quote-changed', message: 'The price changed during the export.', failedClip: 3,
    file: { url: 'blob:cut', bytes: 32_000, partial: true, clips: 2 }, remainder: true,
  };
  const fake = fakeClient({ statuses: { cut }, quotes: [{ quote: quoteOf({ id: 'q8', clips: 3, remainderOf: 'cut' }) }, { code: 'no-remainder' }], starts: [{ ok: true, exportId: 'q8' }] });
  const p = await page({ fake, files: [{ id: 'cut', title: 'Rivers of the North', part: 1, remainderOf: null, startedAt: 1 }] });
  assert.deepEqual(fake.calls, [['status', 'cut']], 'shown as it was left, nothing asked for');
  assert.deepEqual(p.rows(), [{
    name: 'Rivers of the North', part: null,
    status: 'Stopped: the price changed while it was made, so nothing more was made at the new price. The first 2 of 5 parts are in the file.',
    buttons: ['Save the finished part', 'Quote the rest', 'Delete'],
  }]);
  p.rowButton(0, 'Save the finished part').click();
  await p.settle();
  assert.deepEqual(p.downloads, [{ href: 'blob:cut', download: 'Rivers of the North (part 1).mp3' }]);
  p.rowButton(0, 'Quote the rest').click();
  await p.settle();
  assert.deepEqual(fake.calls.filter(([what]) => what === 'quote'), [['quote', { remainderOf: 'cut', title: 'Rivers of the North', part: 2 }]]);
  assert.equal(p.view().name, 'Rivers of the North: the rest (part 2)');
  assert.equal(p.window.document.activeElement, p.$('#export-name'));
  await p.agree();
  await p.press('#export-start');
  assert.deepEqual(p.stored.exportFiles.map(({ id, part, remainderOf }) => [id, part, remainderOf]), [['q8', 2, 'cut'], ['cut', 1, null]]);
  assert.deepEqual(p.rows().map((row) => [row.name, row.part, row.buttons]), [
    ['Rivers of the North', 'Part 2', ['Cancel']],
    ['Rivers of the North', 'Part 1', ['Save the finished part', 'Quote the rest', 'Delete']],
  ]);
  assert.equal(p.rowButton(1, 'Delete').getAttribute('aria-label'), 'Delete: Rivers of the North, part 1');
  p.rowButton(1, 'Quote the rest').click();
  await p.settle();
  assert.equal(p.view().problem, 'The unfinished part is no longer available: Narro keeps it only as long as the file it belongs to.');
  assert.deepEqual([p.view().start, p.view().close], [null, 'Close']);
});

test("the month's spending limit, reached or not checked, stops a file in words, with the limit a press away and the rest quoted only when asked", async () => {
  const reached = {
    id: 'cap', state: 'stopped', completed: 1, total: 3, seconds: 4, bytes: 16_000, code: 'budget-reached', message: 'Export needs renewed authorisation.', failedClip: 2,
    file: { url: 'blob:cap', bytes: 16_000, partial: true, clips: 1 }, remainder: true,
  };
  const unchecked = { id: 'gap', state: 'stopped', completed: 0, total: 2, seconds: 0, bytes: 0, code: 'budget-unavailable', message: 'Export needs renewed authorisation.', failedClip: 1, file: null, remainder: true };
  const fake = fakeClient({ statuses: { cap: reached, gap: unchecked }, quotes: [{ quote: quoteOf({ id: 'q9', clips: 2, remainderOf: 'gap' }) }] });
  const spending = [];
  const p = await page({ fake, openSpending: () => spending.push(true), files: [{ id: 'cap', title: 'Rivers', part: 1, startedAt: 2 }, { id: 'gap', title: 'Tokyo', part: 1, startedAt: 1 }] });
  assert.deepEqual(p.rows(), [
    {
      name: 'Rivers', part: null,
      status: "Stopped: this month's spending limit is reached, so nothing more was sent to the paid voice. The first 1 of 3 parts are in the file.",
      buttons: ['Save the finished part', 'Quote the rest', 'Spending limit', 'Delete'],
    },
    { name: 'Tokyo', part: null, status: "Stopped: Narro couldn't check this month's spending limit, so nothing was sent to the paid voice.", buttons: ['Quote it again', 'Delete'] },
  ]);
  assert.equal(p.rowButton(0, 'Spending limit').getAttribute('aria-label'), 'Spending limit: Rivers');
  p.rowButton(0, 'Spending limit').click();
  await p.settle();
  assert.deepEqual(spending, [true]);
  assert.deepEqual(fake.calls.filter(([what]) => what !== 'status'), [], 'the limit opened; nothing quoted or started');
  p.rowButton(1, 'Quote it again').click();
  await p.settle();
  assert.deepEqual(fake.calls.filter(([what]) => what === 'quote'), [['quote', { remainderOf: 'gap', title: 'Tokyo', part: 2 }]]);
  assert.equal(fake.starts(), 0);
});

test("a start the month's spending limit refuses keeps the quote: the limit a press away, or Try again once it can be checked", async () => {
  const fake = fakeClient({
    quotes: [{ quote: quoteOf() }],
    starts: [{ code: 'budget-reached', message: 'Export needs renewed authorisation.' }, { code: 'budget-unavailable' }, { ok: true, exportId: 'q1' }],
  });
  const spending = [];
  const p = await page({ fake, openSpending: () => spending.push(true) });
  await p.api.requestQuote({ tabId: 42 });
  await p.agree();
  await p.press('#export-start');
  assert.match(p.view().notice, /^This month's spending limit is reached, so nothing was sent to the paid voice\. Raise the limit under Usage & spend, or wait for next month, then press Make the MP3 again\. This quote is good until .+\.$/);
  assert.deepEqual([p.view().action, p.view().start], ['Open Usage & spend', 'Make the MP3']);
  await p.press('#export-notice-action');
  assert.deepEqual(spending, [true]);
  assert.equal(fake.starts(), 1, 'opening the limit starts nothing');
  await p.press('#export-start');
  assert.match(p.view().notice, /^Narro couldn't check this month's spending limit, so nothing was sent to the paid voice\. Press Try again in a moment\./);
  assert.equal(p.view().start, 'Try again');
  await p.press('#export-start');
  assert.equal(fake.starts(), 3);
  assert.equal(p.rows().length, 1);
});

test("a file Narro no longer has can be taken off the list; a stop with no rest to quote offers none", async () => {
  const failed = { id: 'j1', state: 'stopped', completed: 2, total: 4, seconds: 0, bytes: 0, code: 'speech-failed', message: 'HTTP 500', failedClip: 3, file: null, remainder: false };
  const fake = fakeClient({ statuses: { j1: failed } });
  const p = await page({ fake, files: [{ id: 'j1', title: 'Tokyo', part: 1, startedAt: 1 }, { id: 'old', title: 'Older', part: 1, startedAt: 0 }] });
  assert.deepEqual(p.rows(), [
    { name: 'Tokyo', part: null, status: 'Stopped: HTTP 500. No file was kept.', buttons: ['Delete'] },
    { name: 'Older', part: null, status: 'Narro no longer has this file.', buttons: ['Remove'] },
  ]);
  p.rowButton(1, 'Remove').click();
  await p.settle();
  assert.equal(fake.calls.some(([what, id]) => what === 'release' && id === 'old'), false, 'nothing to release');
  assert.deepEqual(p.stored.exportFiles.map((file) => file.id), ['j1']);
  // Another of Narro's pages started one: it shows here too.
  for (const fn of p.storageListeners) fn({ exportFiles: { newValue: [{ id: 'j2', title: 'New', part: 1, startedAt: 2 }, ...p.stored.exportFiles] } }, 'session');
  await p.settle();
  assert.deepEqual(p.rows().map((row) => row.name), ['New', 'Tokyo']);
});

test("the popup's Save as audio button hands its tab to the settings page's Save as audio tab", async () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const make = (tab, canSave) => {
    const button = dom.window.document.createElement('button');
    button.disabled = true; // as in popup.html, until it's set up
    const session = {};
    const opened = [];
    setUpExportEntry(button, { tab, canSave, openSettings: (id) => opened.push(id), session: { set: async (values) => Object.assign(session, values) } });
    return { button, session, opened };
  };
  const refused = make({ id: 1, url: 'chrome://extensions/' }, false);
  assert.deepEqual([refused.button.disabled, refused.button.title], [true, "Chrome doesn't let extensions read this page."], 'in place, disabled');
  assert.equal(make(null, true).button.disabled, true, 'no tab');
  const web = make({ id: 7, title: 'Rivers · Narro reader view' }, true);
  assert.equal(web.button.disabled, false);
  web.button.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(web.session, { [EXPORT_REQUEST_KEY]: { tabId: 7, title: 'Rivers' } });
  assert.deepEqual(web.opened, ['export']);
  assert.equal(web.button.disabled, true, 'once');
});

test('a tab handed over while the tab is open is quoted there, once', async () => {
  const fake = fakeClient({ quotes: [{ quote: FREE }] });
  const p = await page({ fake });
  assert.equal(p.view().card, false);
  assert.equal(p.$('#export-none').hidden, false, 'no files yet');
  p.stored[EXPORT_REQUEST_KEY] = { tabId: 9, title: 'Handed over' };
  for (const fn of p.storageListeners) fn({ [EXPORT_REQUEST_KEY]: { newValue: { tabId: 9, title: 'Handed over' } } }, 'session');
  await p.settle();
  assert.deepEqual(fake.calls.filter(([what]) => what === 'quote'), [['quote', { tabId: 9, title: 'Handed over' }]]);
  assert.equal(EXPORT_REQUEST_KEY in p.stored, false);
  assert.deepEqual([p.view().name, p.view().start], ['Handed over', 'Make the MP3']);
  for (const fn of p.storageListeners) fn({ [EXPORT_REQUEST_KEY]: { newValue: undefined } }, 'session');
  for (const fn of p.storageListeners) fn({ [EXPORT_REQUEST_KEY]: { newValue: { tabId: 'x' } } }, 'session');
  await p.settle();
  assert.equal(fake.calls.filter(([what]) => what === 'quote').length, 1, 'nothing else asked for');
});

test('only the clips in a partial file count as saved', async () => {
  // Four were made, but the file couldn't take the last two: it holds two.
  const cut = {
    id: 'cut', state: 'stopped', completed: 4, total: 6, seconds: 8, bytes: 30_000, code: 'write', message: "The MP3 file couldn't be written.", failedClip: 5,
    file: { url: 'blob:cut', bytes: 30_000, partial: true, clips: 2 }, remainder: true,
  };
  const p = await page({ fake: fakeClient({ statuses: { cut } }), files: [{ id: 'cut', title: 'Rivers', part: 1, remainderOf: null, startedAt: 1 }] });
  assert.equal(p.rows()[0].status, "Stopped: the file couldn't be written. The first 2 of 6 parts are in the file.");
});

test("a PDF in Chrome's viewer is sent to reader view to export; a quote that couldn't be made can be asked for again", async () => {
  const fake = fakeClient({ quotes: [{ code: 'pdf' }, { code: 'unreadable' }, { quote: FREE }] });
  const p = await page({ fake });
  await p.api.requestQuote({ tabId: 5 });
  const retry = () => (p.$('#export-retry').hidden ? null : p.$('#export-retry').textContent);
  assert.deepEqual([p.view().problem, retry(), p.view().start, p.view().close], [
    "This is a PDF in Chrome's viewer, which doesn't give Narro its text. Open it in reader view, then press Save as audio… in Narro's popup there.",
    'Open in reader view', null, 'Close',
  ]);
  await p.press('#export-retry');
  assert.deepEqual(p.opened, [5]);
  assert.deepEqual([p.view().problem, retry()], ["The PDF is open in reader view, in the tab beside it. Press Save as audio… in Narro's popup there.", null]);
  assert.equal(fake.calls.filter(([what]) => what === 'quote').length, 1, 'not quoted again');
  // The tab closed meanwhile: background answers with a code, not an error.
  const closed = await page({ fake: fakeClient({ quotes: [{ code: 'pdf' }] }), openReader: async () => ({ code: 'unreadable' }) });
  await closed.api.requestQuote({ tabId: 8 });
  await closed.press('#export-retry');
  assert.deepEqual([closed.view().problem, closed.$('#export-retry').hidden ? null : closed.$('#export-retry').textContent], [
    "Narro couldn't open the PDF in reader view. If its tab was closed, open the PDF again.", 'Open in reader view',
  ]);
  await p.api.requestQuote({ tabId: 6 });
  assert.deepEqual([p.view().problem, retry()], ["Narro couldn't read this page's text. Reload the page, then press Save as audio… in Narro's popup again.", 'Try again']);
  await p.press('#export-retry');
  assert.deepEqual(fake.calls.filter(([what]) => what === 'quote').at(-1), ['quote', { tabId: 6, title: 'Rivers of the North' }]);
  assert.equal(p.view().start, 'Make the MP3');
});

test("a file found again without its length says its size", async () => {
  const fake = fakeClient({ statuses: { j0: { id: 'j0', state: 'done', completed: null, total: null, seconds: null, bytes: 1234, code: null, message: null, failedClip: null, file: { url: 'blob:j0', bytes: 1234, partial: false, clips: null }, remainder: false } } });
  const p = await page({ fake, files: [{ id: 'j0', title: 'Earlier', part: 1, startedAt: 0 }] });
  assert.deepEqual(p.rows(), [{ name: 'Earlier', part: null, status: 'Ready: 1 KB.', buttons: ['Save MP3', 'Delete'] }]);
});
