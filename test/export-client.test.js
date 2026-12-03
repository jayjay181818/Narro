import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageExportClient } from '../src/export-client.js';

// A fake chrome.runtime: `answer(message)` replies (or throws); what was sent is recorded; messages
// to pages can be delivered with `deliver`. And a fake chrome.storage for the quote watcher.
function fakeChrome(answer) {
  const sent = [];
  const listeners = new Set();
  const storageListeners = new Set();
  const runtime = {
    sendMessage: async (message) => { sent.push(message); return answer(message); },
    onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
  };
  const storage = { onChanged: { addListener: (fn) => storageListeners.add(fn), removeListener: (fn) => storageListeners.delete(fn) } };
  return {
    runtime, storage, sent,
    deliver: (message) => { for (const fn of listeners) fn(message); },
    changeQuote: (newValue, area = 'session') => { for (const fn of storageListeners) fn({ exportQuote: { newValue } }, area); },
  };
}

// --- export-flow.js's messages and export-runner.js's announcements (ce1e5bd) ---------------------

const PER_MINUTE = {
  contentId: '0a1b2c3d4e5f6071-2s', supported: true, engine: 'openai', model: 'gpt-4o-mini-tts', characters: 900, requests: 3,
  minutes: { low: 0.86, likely: 1, high: 1.2 }, billing: 'per-minute', perMinute: 0.015, usd: { low: 900 / 1050 * 0.015, likely: 0.015, high: 900 / 750 * 0.015 },
  nextPrice: { from: '2027-01-01', perMinute: 0.03 }, estimated: true, realtime: false, id: 'q1', expiresAt: 601_000,
};
const PER_CHARACTER = {
  contentId: 'ffff-1', supported: true, engine: 'elevenlabs', model: 'eleven_flash_v2_5', characters: 21, requests: 1,
  minutes: { low: 0.02, likely: 0.02, high: 0.03 }, billing: 'per-character', billedCharacters: 20, per1kCharacters: 0.08,
  usd: { low: 0.0016, likely: 0.0016, high: 0.0016 }, nextPrice: null, estimated: true, id: 'q2', expiresAt: 601_000,
};

test("export-flow.js's quotes, as the page sees them", async () => {
  const chrome = fakeChrome((m) => ({
    'export-quote': m.tabId === 1 ? { quote: PER_MINUTE } : m.tabId === 2 ? { quote: PER_CHARACTER }
      : m.tabId === 3 ? { quote: { contentId: 'x', supported: true, engine: 'localServer', model: 'kokoro', characters: 10, requests: 1, minutes: { low: 0, likely: 0, high: 0 }, billing: 'unknown', perMinute: null, usd: null, nextPrice: null, estimated: true, id: 'q3', expiresAt: 5 } }
        : m.tabId === 4 ? { quote: { contentId: 'y', supported: false, code: 'system-voice', reason: 'System voices…', engine: 'system', billing: 'unknown', usd: null, id: null, expiresAt: null } }
          : m.tabId === 5 ? { quote: { ...PER_CHARACTER, id: 'q5', per1kCharacters: null, usd: null } }
            : m.tabId === 7 ? { error: "This is a PDF: open it in reader view to save it as audio.", code: 'pdf' }
              : m.tabId === 8 ? { error: 'Cannot access contents of the page.', code: 'needs-access' }
                : { error: "Cannot access contents of the page." },
  }[m.type]));
  const client = createMessageExportClient(chrome);
  const { quote } = await client.quote({ tabId: 1 });
  assert.deepEqual(chrome.sent[0], { type: 'export-quote', tabId: 1 });
  assert.deepEqual(quote, {
    id: 'q1', expiresAt: 601_000, supported: true, problem: null, problemText: null, title: '', engine: 'openai', model: 'gpt-4o-mini-tts',
    characters: 900, clips: 3, minutes: { low: 0.86, likely: 1, high: 1.2 },
    cost: { kind: 'estimate', usd: PER_MINUTE.usd, basis: 'per-minute', rate: 0.015 }, nextPrice: { from: '2027-01-01' }, remainderOf: null,
  });
  const exact = (await client.quote({ tabId: 2 })).quote;
  assert.deepEqual([exact.characters, exact.cost], [20, { kind: 'exact', usd: { low: 0.0016, likely: 0.0016, high: 0.0016 }, basis: 'per-1k-characters', rate: 0.08 }], 'the billed count, priced exactly');
  assert.deepEqual((await client.quote({ tabId: 3 })).quote.cost, { kind: 'unknown', usd: null, basis: 'unknown', rate: null }, 'a server: unknown, not free');
  const system = (await client.quote({ tabId: 4 })).quote;
  assert.deepEqual([system.id, system.supported, system.problem, system.problemText], [null, false, 'system-voice', 'System voices…']);
  assert.equal((await client.quote({ tabId: 5 })).quote.cost.kind, 'unknown', 'a per-character voice with no rate: unknown');
  assert.deepEqual(await client.quote({ tabId: 6 }), { code: 'failed', message: 'Cannot access contents of the page.' });
  assert.deepEqual(await client.quote({ tabId: 7 }), { code: 'pdf', message: 'This is a PDF: open it in reader view to save it as audio.' }, "the background's own codes are kept");
  assert.equal((await client.quote({ tabId: 8 })).code, 'needs-access');
  // Sentences a page has go with blockIndex.
  await client.quote({ sentences: [{ text: 'A.', block: 0 }, { text: 'B.', block: 1 }] });
  assert.deepEqual(chrome.sent.at(-1), { type: 'export-quote', sentences: [{ text: 'A.', blockIndex: 0 }, { text: 'B.', blockIndex: 1 }] });
});

test("export-flow.js's quote for the rest of an export, and when there's none", async () => {
  let rest = true;
  const chrome = fakeChrome((m) => (rest ? { quote: { ...PER_MINUTE, id: 'q9' } } : { error: 'The unfinished part of this export is unavailable.', code: 'no-remainder' }));
  const client = createMessageExportClient(chrome);
  const { quote } = await client.quote({ remainderOf: 'q1', title: 'ignored', part: 2 });
  assert.deepEqual(chrome.sent[0], { type: 'export-quote', remainderOf: 'q1' }, 'no text sent: the backend has it');
  assert.equal(quote.remainderOf, 'q1');
  rest = false;
  assert.deepEqual(await client.quote({ remainderOf: 'q1' }), { code: 'no-remainder', message: 'The unfinished part of this export is unavailable.' });
});

test("export-flow.js's answers to Start, in the page's words", async () => {
  const replies = [
    { started: true, exportId: 'q1' },
    { error: 'The price changed since the quote: accept the new quote to export.', code: 'quote-changed', quote: { ...PER_MINUTE, id: 'q7', perMinute: 0.02, usd: { low: 0.017, likely: 0.02, high: 0.024 } } },
    { error: 'This text can no longer be exported.', code: 'quote-changed', quote: { supported: false, code: 'too-long', reason: 'More text…', id: null, expiresAt: null, billing: 'unknown', usd: null } },
    { error: 'The text or the voice changed since the quote: get a new quote.', code: 'stale-quote' },
    { error: 'Your API keys are locked: unlock them, then start the export again.', code: 'keys-locked' },
    { error: 'The voice needs an API key.', code: 'no-key' },
    { error: 'The quote has expired: get a new one.', code: 'quote-expired' },
    { error: 'An export needs an accepted cost quote first.', code: 'no-quote' },
    { error: 'An export is already running.', code: 'busy' },
    { error: 'The export was cancelled.', code: 'cancelled' },
    { error: 'Nothing to export.', code: 'invalid' },
  ];
  const chrome = fakeChrome(() => replies.shift());
  const client = createMessageExportClient(chrome);
  const quote = { id: 'q1', remainderOf: 'q0' };
  assert.deepEqual(await client.start(quote), { ok: true, exportId: 'q1' });
  assert.deepEqual(chrome.sent[0], { type: 'export-start', quoteId: 'q1' }, 'no consent token: Start itself is the agreement');
  const changed = await client.start(quote);
  assert.equal(changed.code, 'price-changed');
  assert.deepEqual([changed.quote.id, changed.quote.cost.rate, changed.quote.remainderOf], ['q7', 0.02, 'q0'], 'the revised quote, still for the rest');
  const gone = await client.start(quote);
  assert.deepEqual([gone.code, gone.quote.supported, gone.quote.problem, gone.message], ['price-changed', false, 'too-long', 'This text can no longer be exported.'], 'shown even with an error');
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await client.start(quote)).code);
  assert.deepEqual(codes, ['voice-changed', 'keys-locked', 'no-key', 'quote-expired', 'no-quote', 'busy', 'cancelled', 'failed']);
  assert.equal(chrome.sent.length, 11, 'one message for each press, never another');
});

test("export-flow.js's exports: status, progress, a partial file, release, and a start cancelled before it answers", async () => {
  const statuses = {
    run: { running: true, exportId: 'run', completedClips: 2, totalClips: 5, seconds: 9.5 },
    done: { done: true, exportId: 'done', url: 'blob:chrome-extension://narro/1', bytes: 80_000, mimeType: 'audio/mpeg', completedClips: 5, totalClips: 5, seconds: 20, partial: false },
    cut: {
      failed: true, exportId: 'cut', code: 'quote-changed', error: 'The price changed during the export. Get a new quote to continue.', failedClip: 3,
      completedClips: 2, totalClips: 5, seconds: 8, partial: { url: 'blob:chrome-extension://narro/2', bytes: 32_000, mimeType: 'audio/mpeg', completedClips: 2, totalClips: 5, seconds: 8 },
    },
    // Four clips made, but the file could take only two: only those are saved.
    short: {
      failed: true, exportId: 'short', code: 'write', error: "The MP3 file couldn't be written.", failedClip: 5, completedClips: 4, totalClips: 6, seconds: 16,
      partial: { url: 'blob:chrome-extension://narro/3', bytes: 30_000, mimeType: 'audio/mpeg', completedClips: 2, totalClips: 6, seconds: 8 },
    },
    none: { failed: true, exportId: 'none', code: 'storage', error: "The export file couldn't be made.", failedClip: 1, completedClips: 0, totalClips: 5, seconds: 0, partial: null },
    old: { unknown: true },
  };
  const chrome = fakeChrome((m) => (m.type === 'export-status' ? statuses[m.exportId] : m.type === 'export-release' ? { released: true } : m.type === 'export-cancel' ? { cancelling: true } : {}));
  const client = createMessageExportClient(chrome);
  assert.deepEqual(await client.status('run'), { id: 'run', state: 'running', completed: 2, total: 5, seconds: 9.5, bytes: 0, code: null, message: null, failedClip: null, file: null, remainder: false });
  assert.deepEqual((await client.status('done')).file, { url: 'blob:chrome-extension://narro/1', bytes: 80_000, partial: false, clips: 5 });
  const cut = await client.status('cut');
  assert.deepEqual([cut.state, cut.code, cut.completed, cut.total, cut.remainder], ['stopped', 'quote-changed', 2, 5, true]);
  assert.deepEqual(cut.file, { url: 'blob:chrome-extension://narro/2', bytes: 32_000, partial: true, clips: 2 });
  const short = await client.status('short');
  assert.deepEqual([short.completed, short.file.clips], [4, 2], 'only partial.completedClips counts as saved');
  assert.deepEqual([(await client.status('none')).file, (await client.status('none')).code], [null, 'storage']);
  assert.deepEqual(await client.status('old'), { id: 'old', state: 'gone' });
  assert.equal(client.fileUrl(cut), 'blob:chrome-extension://narro/2', "the offscreen document's URL, which it revokes on release");
  assert.deepEqual(await client.release('done'), { ok: true });
  await client.cancel('run');
  await client.cancelStart({ id: 'q4' });
  assert.deepEqual(chrome.sent.slice(-3), [{ type: 'export-release', exportId: 'done' }, { type: 'export-cancel', exportId: 'run' }, { type: 'export-cancel', exportId: 'q4' }]);
  assert.deepEqual(await client.dismiss({ id: 'q4' }), { ok: true });
  assert.deepEqual(chrome.sent.at(-1), { type: 'export-dismiss', quoteId: 'q4' });

  const heard = [];
  const stop = client.onProgress((exported) => heard.push(`${exported.id} ${exported.state} ${exported.completed}/${exported.total}${exported.file ? ` file:${exported.file.partial ? 'partial' : 'whole'}` : ''}`));
  chrome.deliver({ target: 'export', type: 'export-progress', exportId: 'run', done: 3, total: 5, completedClips: 3, totalClips: 5, seconds: 12 });
  chrome.deliver({ target: 'export', type: 'export-done', exportId: 'run', url: 'blob:x', bytes: 1, seconds: 20, mimeType: 'audio/mpeg', completedClips: 5, totalClips: 5, partial: false });
  chrome.deliver({ target: 'export', ...statuses.cut, type: 'export-failed' });
  chrome.deliver({ type: 'export-progress', job: { id: 'mine', state: 'running' } }); // the other backend's: not this one's
  chrome.deliver({ target: 'offscreen', cmd: 'export-start' });
  stop();
  chrome.deliver({ target: 'export', type: 'export-progress', exportId: 'late', completedClips: 1, totalClips: 2 });
  assert.deepEqual(heard, ['run running 3/5', 'run done 5/5 file:whole', 'cut stopped 2/5 file:partial']);
});

test('a newer quote asked for elsewhere is noticed', () => {
  const chrome = fakeChrome(() => ({}));
  const seen = [];
  const stop = createMessageExportClient(chrome).watchQuote((id) => seen.push(id));
  chrome.changeQuote({ id: 'q2', clips: [] });
  chrome.changeQuote(undefined);
  chrome.changeQuote({ id: 'q3' }, 'local');
  stop();
  chrome.changeQuote({ id: 'q4' });
  assert.deepEqual(seen, ['q2', null]);
});

test('an export backend that throws or never answers is a refusal, not an exception', async () => {
  const client = createMessageExportClient(fakeChrome(() => { throw new Error('Could not establish connection. Receiving end does not exist.'); }));
  assert.deepEqual(await client.quote({ tabId: 1 }), { code: 'failed', message: 'Could not establish connection. Receiving end does not exist.' });
  assert.equal((await client.start({ id: 'q' })).code, 'failed');
  assert.equal((await client.status('q')).code, 'failed');
});
