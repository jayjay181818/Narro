import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { quoteExport, checkQuote, contentId, quoteTerms, billedCharacters, CHARS_PER_MINUTE, MAX_EXPORT_CHARS } from '../src/export-quote.js';
import { createExportHandler, EXPORT_QUOTE_KEY, EXPORT_QUOTE_ALARM, QUOTE_TTL_MS } from '../src/export-flow.js';
import { toMono } from '../src/audio-export.js';
import { createMp3Encoder, mp3Frames, EXPORT_SAMPLE_RATE } from '../src/mp3-encoder.js';
import { readingClips, CHUNK_LIMITS } from '../src/chunks.js';
import { synthesize } from '../src/engines.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

const costTable = JSON.parse(readFileSync(new URL('../src/models.json', import.meta.url), 'utf8')).cost;
const day = new Date('2026-12-03T12:00:00');
const settingsFor = (engine, fields = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), engine, [engine]: { ...DEFAULT_SETTINGS[engine], ...fields } });
const minuteOfText = ['x'.repeat(CHARS_PER_MINUTE)];

// --- Quotes --------------------------------------------------------------------------------------

test('a per-minute model is quoted from the price table, as a range', () => {
  const quote = quoteExport(settingsFor('openai', { model: 'gpt-realtime-2.1-mini', apiKey: 'sk-secret' }), minuteOfText, costTable, { today: day });
  assert.equal(quote.supported, true);
  assert.equal(quote.billing, 'per-minute');
  assert.equal(quote.perMinute, 0.024);
  assert.equal(quote.minutes.likely, 1);
  assert.equal(quote.usd.likely, 0.024);
  assert.ok(quote.usd.low < quote.usd.likely && quote.usd.likely < quote.usd.high);
  assert.equal(quote.characters, CHARS_PER_MINUTE);
  assert.equal(quote.requests, 1);
  assert.equal(quote.estimated, true);
  assert.equal(quote.realtime, true);
  assert.ok(!JSON.stringify(quote).includes('sk-secret'), 'the key never appears in a quote');
});

test('a short passage on a paid audio model is still quoted above zero', () => {
  const quote = quoteExport(settingsFor('openai', { model: 'gpt-realtime-2.1-mini' }), ['I'], costTable, { today: day });
  assert.ok(quote.usd.low > 0);
  assert.equal(quote.usd.likely, 1 / CHARS_PER_MINUTE * 0.024);
});

test('a scheduled price change is passed along', () => {
  const quote = quoteExport(settingsFor('gemini', { model: 'gemini-3.8-flash-tts' }), minuteOfText, costTable, { today: day });
  assert.equal(quote.perMinute, 0.0135);
  assert.deepEqual(quote.nextPrice, { from: '2027-01-01', perMinute: 0.027 });
});

test('engines with no known price are quoted as unknown, never as free', () => {
  const unpriced = { elevenlabs: { model: 'eleven_turbo_v2_5' } }; // no rate in the table
  for (const engine of ['elevenlabs', 'openrouter', 'localServer']) {
    const quote = quoteExport(settingsFor(engine, unpriced[engine]), minuteOfText, costTable, { today: day });
    assert.equal(quote.supported, true, engine);
    assert.equal(quote.usd, null, engine);
    assert.equal(quote.characters, CHARS_PER_MINUTE, engine);
  }
  assert.equal(quoteExport(settingsFor('elevenlabs', unpriced.elevenlabs), minuteOfText, costTable).billing, 'per-character');
  assert.equal(quoteExport(settingsFor('openrouter'), minuteOfText, costTable).billing, 'unknown');
  const kokoro = quoteExport(settingsFor('kokoro'), minuteOfText, costTable);
  assert.equal(kokoro.billing, 'none');
  assert.deepEqual(kokoro.usd, { low: 0, likely: 0, high: 0 });
});

// --- ElevenLabs: billed per character --------------------------------------------------------------

const elevenlabs = (model) => settingsFor('elevenlabs', { model, apiKey: 'xi-secret' });

test("ElevenLabs is quoted from the model's own rate a 1,000 characters, over the exact text", () => {
  const texts = ['x'.repeat(600), 'y'.repeat(400)]; // 1,000 characters in two clips
  const flash = quoteExport(elevenlabs('eleven_flash_v2_5'), texts, costTable, { today: day });
  assert.equal(flash.billing, 'per-character');
  assert.equal(flash.per1kCharacters, 0.04);
  assert.equal(flash.billedCharacters, 1000);
  assert.deepEqual(flash.usd, { low: 0.04, likely: 0.04, high: 0.04 });
  assert.equal(flash.perMinute, null, 'not priced by the minute');
  assert.equal(flash.requests, 2);
  assert.ok(!JSON.stringify(flash).includes('xi-secret'), 'the key never appears in a quote');
  for (const model of ['eleven_multilingual_v2', 'eleven_v3']) {
    const quote = quoteExport(elevenlabs(model), texts, costTable, { today: day });
    assert.equal(quote.per1kCharacters, 0.08, model);
    assert.deepEqual(quote.usd, { low: 0.08, likely: 0.08, high: 0.08 }, model);
  }
  // 12,345 characters at $0.08: $0.9876, whatever the minutes estimate says.
  const odd = quoteExport(elevenlabs('eleven_v3'), ['z'.repeat(12_345)], costTable, { today: day });
  assert.equal(odd.usd.likely, 0.9876);
});

test('ElevenLabs characters are counted from the text sent: spaces and punctuation count, an emoji once', () => {
  const texts = ['Hello, world. ', ' 😀 café', 'naïve — 漢字 𝄞'];
  const expected = texts.reduce((sum, t) => sum + [...t].length, 0);
  assert.equal(billedCharacters('😀'), 1);
  assert.equal(billedCharacters('Hello, world. '), 14);
  const quote = quoteExport(elevenlabs('eleven_flash_v2_5'), texts, costTable, { today: day });
  assert.equal(quote.billedCharacters, expected);
  assert.equal(quote.usd.likely, Math.round(expected * 0.04 * 1000) / 1e6);
  // A single character is a fraction of a cent, not free.
  assert.equal(quoteExport(elevenlabs('eleven_flash_v2_5'), ['a'], costTable, { today: day }).usd.likely, 0.00004);
  // Blank clips aren't sent, so they aren't counted.
  assert.equal(quoteExport(elevenlabs('eleven_flash_v2_5'), ['abc', '   '], costTable, { today: day }).billedCharacters, 3);
});

test('ElevenLabs uses the per-character rate in force, ignoring any figure a minute', () => {
  // Shaped like roadmap/1.6-integration's entries: perMinute beside per1kCharacters, and a later price.
  const table = { elevenlabs: { eleven_v3: { prices: [{ perMinute: 9, per1kCharacters: 0.08 }, { from: '2027-01-01', perMinute: 9, per1kCharacters: 0.1 }], estimated: true } } };
  const texts = ['x'.repeat(2000)];
  const now = quoteExport(elevenlabs('eleven_v3'), texts, table, { today: day });
  assert.equal(now.usd.likely, 0.16);
  assert.equal(now.perMinute, null);
  assert.deepEqual(now.nextPrice, { from: '2027-01-01', perMinute: 9, per1kCharacters: 0.1 });
  const later = quoteExport(elevenlabs('eleven_v3'), texts, table, { today: new Date('2027-01-01T00:00:00') });
  assert.equal(later.usd.likely, 0.2);
  assert.equal(later.nextPrice, null);
});

test('an ElevenLabs model without a usable rate stays unknown, never free or NaN', () => {
  const texts = ['Some text.'];
  const tables = {
    'no table': undefined,
    'no ElevenLabs section': {},
    'model missing': { elevenlabs: {} },
    'no prices': { elevenlabs: { eleven_v3: {} } },
    'rate missing': { elevenlabs: { eleven_v3: { prices: [{ perMinute: 0.08 }] } } },
    'rate zero': { elevenlabs: { eleven_v3: { prices: [{ per1kCharacters: 0 }] } } },
    'rate not a number': { elevenlabs: { eleven_v3: { prices: [{ per1kCharacters: '0.08' }] } } },
    'rate negative': { elevenlabs: { eleven_v3: { prices: [{ per1kCharacters: -1 }] } } },
    'only a future rate': { elevenlabs: { eleven_v3: { prices: [{ from: '2027-01-01', per1kCharacters: 0.08 }] } } },
  };
  for (const [name, table] of Object.entries(tables)) {
    const quote = quoteExport(elevenlabs('eleven_v3'), texts, table, { today: day });
    assert.equal(quote.supported, true, name);
    assert.equal(quote.billing, 'per-character', name);
    assert.equal(quote.usd, null, name);
    assert.equal(quote.per1kCharacters, null, name);
    assert.equal(quote.billedCharacters, 10, name);
  }
});

test('system voices, empty text and too much text cannot be exported, each with its code', () => {
  const codes = [
    quoteExport(settingsFor('system'), ['Hello.'], costTable),
    quoteExport(settingsFor('kokoro'), ['  '], costTable),
    quoteExport(settingsFor('kokoro'), ['x'.repeat(MAX_EXPORT_CHARS + 1)], costTable),
  ].map((quote) => [quote.supported, quote.code]);
  assert.deepEqual(codes, [[false, 'system-voice'], [false, 'no-text'], [false, 'too-long']]);
});

test('what a quote is for depends on its text and voice, not on the API key', () => {
  const a = settingsFor('openai', { apiKey: 'one' });
  const b = settingsFor('openai', { apiKey: 'two' });
  assert.equal(contentId(a, ['Hi.']), contentId(b, ['Hi.']));
  assert.notEqual(contentId(a, ['Hi.']), contentId(a, ['Hi!']));
  assert.notEqual(contentId(a, ['Hi.']), contentId(settingsFor('openai', { voice: 'cedar' }), ['Hi.']));
  assert.notEqual(contentId(a, ['a', 'b']), contentId(a, ['ab']));
  assert.throws(() => checkQuote(a, ['Hi.'], ''), (e) => e.code === 'no-quote');
  assert.throws(() => checkQuote(a, ['Hi.'], contentId(a, ['Other.'])), (e) => e.code === 'stale-quote');
  checkQuote(a, ['Hi.'], contentId(a, ['Hi.']));
});

// --- The quote gate, in the background's handler ------------------------------------------------

// chrome.storage.session as the handler sees it: every call yields, as the real one does, so steps
// of two requests can interleave.
function memorySession() {
  const data = {};
  const later = () => new Promise((resolve) => setTimeout(resolve, 1));
  return {
    data,
    async get(key) { await later(); return key in data ? { [key]: structuredClone(data[key]) } : {}; },
    async set(values) { await later(); Object.assign(data, structuredClone(values)); },
    async remove(key) { await later(); delete data[key]; },
  };
}

function fakeAlarms() {
  const set = new Map();
  return { set, async create(name, { when }) { set.set(name, when); }, async clear(name) { set.delete(name); } };
}

// The handler with a clock that moves only when told (`clock.now`), and a record of what reached
// the offscreen document and what the key lookup was asked for.
function handler(settings, { session = memorySession(), clock = { now: day.getTime() }, table = costTable, hydrate, toOffscreen, prepareStart } = {}) {
  const sent = [];
  const hydrated = [];
  const alarms = fakeAlarms();
  let ids = 0;
  const handle = createExportHandler({
    getSettings: async () => structuredClone(settings.current),
    session,
    sentencesFrom: async (msg) => msg.sentences,
    priceTable: async () => table.current ?? table,
    prepareStart,
    toOffscreen: toOffscreen ?? (async (msg) => { sent.push(msg); return { started: true, exportId: msg.exportId }; }),
    hydrate: hydrate ? (async (s) => { hydrated.push(structuredClone(s)); return hydrate(s); })
      : async (s) => ({ ...s, [s.engine]: { ...s[s.engine], apiKey: 'synthetic-fixture-key' } }),
    alarms,
    now: () => clock.now,
    newId: () => `quote-${++ids}-${Math.random().toString(36).slice(2, 8)}`,
  });
  return { handle, sent, session, hydrated, alarms, clock };
}

const sentences = [
  { text: 'A heading', blockIndex: 0 },
  { text: 'First sentence.', blockIndex: 1 },
  { text: 'Second sentence.', blockIndex: 1 },
  { text: 'Next paragraph.', blockIndex: 2 },
];

test('a fresh estimate for unfinished clips accepts only the tail held by the player', async () => {
  let remaining = [{ text: 'Only the unfinished paragraph.', newBlock: true }];
  const sent = [];
  const { handle, session } = handler({ current: settingsFor('elevenlabs') }, {
    toOffscreen: async (message, options) => {
      if (message.cmd === 'export-remaining') {
        assert.deepEqual(options, { create: false });
        return { remaining: remaining.length ? { exportId: 'interrupted-job', clips: remaining } : null };
      }
      sent.push(message);
      return { started: true };
    },
  });
  const { quote } = await handle({ type: 'export-quote', remainderOf: 'interrupted-job', sentences });
  assert.equal(quote.requests, 1);
  assert.equal(quote.billedCharacters, [...remaining[0].text].length);
  assert.deepEqual(sent, []);
  assert.ok(!JSON.stringify(quote).includes(remaining[0].text));
  await assert.rejects(handle({ type: 'export-quote', remainderOf: 'another-job' }), { code: 'no-remainder' });
  remaining = [];
  await assert.rejects(handle({ type: 'export-quote', remainderOf: 'expired' }), { code: 'no-remainder' });
  assert.equal(session.data[EXPORT_QUOTE_KEY].id, quote.id);
  await handle({ type: 'export-start', quoteId: quote.id });
  assert.deepEqual(sent[0].clips, [{ text: 'Only the unfinished paragraph.', newBlock: false }]);
});

test('nothing reaches the synthesizer for a quote, nor for an export without its accepted quote', async () => {
  const settings = { current: settingsFor('openai', { apiKey: 'sk-test' }) };
  const { handle, sent, session } = handler(settings);
  const { quote } = await handle({ type: 'export-quote', sentences });
  assert.equal(sent.length, 0, 'quoting sends nothing to be spoken');
  assert.equal(quote.requests, 3);
  await assert.rejects(handle({ type: 'export-start' }), (e) => e.code === 'no-quote');
  await assert.rejects(handle({ type: 'export-start', quoteId: 'made-up' }), (e) => e.code === 'no-quote');
  assert.equal(sent.length, 0);

  // The voice changed after the quote: the quote no longer holds.
  settings.current = settingsFor('openai', { apiKey: 'sk-test', voice: 'cedar' });
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'stale-quote');
  assert.equal(sent.length, 0);

  settings.current = settingsFor('openai', { apiKey: 'sk-test' });
  const res = await handle({ type: 'export-start', quoteId: quote.id });
  assert.equal(res.started, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].clips.map((c) => [c.text, c.newBlock]), [
    ['A heading', false], ['First sentence. Second sentence.', true], ['Next paragraph.', true],
  ]);
  assert.equal(session.data[EXPORT_QUOTE_KEY], undefined, 'a quote is used once');
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'no-quote');
  assert.equal(sent.length, 1);
});

test('choosing a different saved account on the same speech server requires a new quote', async () => {
  const settings = { current: settingsFor('localServer') };
  settings.current.localServerProfiles = [{ id: 'work' }, { id: 'home' }];
  settings.current.activeLocalProfile = 'work';
  const { handle, sent } = handler(settings);
  const { quote } = await handle({ type: 'export-quote', sentences });
  settings.current.activeLocalProfile = 'home';
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), { code: 'stale-quote' });
  assert.equal(sent.length, 0);
});

test('an unsupported quote is not kept', async () => {
  const { handle, session } = handler({ current: settingsFor('system') });
  const { quote } = await handle({ type: 'export-quote', sentences });
  assert.equal(quote.supported, false);
  assert.equal(session.data[EXPORT_QUOTE_KEY], undefined);
});

test('two Start presses at once, in one tab or two, start one export', async () => {
  const { handle, sent } = handler({ current: settingsFor('openai') });
  const { quote } = await handle({ type: 'export-quote', sentences });
  const results = await Promise.allSettled([1, 2, 3].map(() => handle({ type: 'export-start', quoteId: quote.id })));
  assert.equal(sent.length, 1, 'one export reaches the offscreen document');
  assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value.started).length, 1);
  assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => r.reason.code), ['no-quote', 'no-quote']);
});

test("each quote has its own id, and a newer quote from another tab replaces the older one", async () => {
  const { handle, sent } = handler({ current: settingsFor('openai') });
  const [{ quote: inA }, { quote: inB }] = await Promise.all([
    handle({ type: 'export-quote', sentences }),
    handle({ type: 'export-quote', sentences }),
  ]);
  assert.notEqual(inA.id, inB.id, 'the same text quoted twice gets two ids');
  assert.equal(inA.contentId, inB.contentId);
  // Whichever was kept last is the one that starts; the other is refused.
  const outcomes = await Promise.allSettled([inA, inB].map((q) => handle({ type: 'export-start', quoteId: q.id })));
  assert.equal(sent.length, 1);
  assert.equal(outcomes.filter((o) => o.status === 'rejected' && o.reason.code === 'no-quote').length, 1);
  assert.equal(sent[0].exportId, [inA, inB][outcomes.findIndex((o) => o.status === 'fulfilled')].id, "the export's id is its quote's");
});

test('a price that comes into force after the quote needs the new quote accepted', async () => {
  // Gemini 3.8 Flash TTS doubles on 1 January 2027 (models.json).
  const clock = { now: new Date('2026-12-31T23:55:00').getTime() };
  const { handle, sent, session } = handler({ current: settingsFor('gemini', { model: 'gemini-3.8-flash-tts' }) }, { clock });
  const { quote: old } = await handle({ type: 'export-quote', sentences });
  assert.equal(old.perMinute, 0.0135);
  clock.now = new Date('2027-01-01T00:01:00').getTime();
  const changed = await handle({ type: 'export-start', quoteId: old.id });
  assert.equal(changed.code, 'quote-changed');
  assert.equal(changed.quote.perMinute, 0.027);
  assert.ok(changed.quote.usd.likely > old.usd.likely);
  assert.notEqual(changed.quote.id, old.id);
  assert.equal(sent.length, 0, 'nothing is spoken at a price nobody accepted');
  await assert.rejects(handle({ type: 'export-start', quoteId: old.id }), (e) => e.code === 'no-quote', 'the old quote is gone for good');
  assert.equal(session.data[EXPORT_QUOTE_KEY].id, changed.quote.id);
  const res = await handle({ type: 'export-start', quoteId: changed.quote.id });
  assert.equal(res.started, true);
  assert.equal(sent.length, 1);
});

test('a price table that changed or lost the price, or a voice that changed, stops the start', async () => {
  const table = { current: costTable };
  const settings = { current: settingsFor('elevenlabs', { model: 'eleven_v3' }) };
  const { handle, sent } = handler(settings, { table });
  let { quote } = await handle({ type: 'export-quote', sentences });
  assert.equal(quote.per1kCharacters, 0.08);
  table.current = { ...costTable, elevenlabs: { eleven_v3: { prices: [{ per1kCharacters: 0.1 }] } } };
  let res = await handle({ type: 'export-start', quoteId: quote.id });
  assert.equal(res.code, 'quote-changed');
  assert.equal(res.quote.per1kCharacters, 0.1);
  quote = res.quote;
  table.current = { ...costTable, elevenlabs: {} }; // no longer priced: unknown, not free
  res = await handle({ type: 'export-start', quoteId: quote.id });
  assert.equal(res.code, 'quote-changed');
  assert.equal(res.quote.usd, null);
  assert.equal(res.quote.supported, true);
  quote = res.quote;
  settings.current = settingsFor('elevenlabs', { model: 'eleven_flash_v2_5' });
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'stale-quote');
  settings.current = settingsFor('system');
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'stale-quote');
  assert.equal(sent.length, 0);
});

test('a quote expires at a set time, is forgotten when dismissed, and keeps no text after', async () => {
  const { handle, session, alarms, clock, sent } = handler({ current: settingsFor('openai') });
  const { quote } = await handle({ type: 'export-quote', sentences });
  assert.equal(quote.expiresAt, clock.now + QUOTE_TTL_MS);
  assert.equal(alarms.set.get(EXPORT_QUOTE_ALARM), quote.expiresAt, 'an alarm clears it even if nothing else wakes the worker');
  assert.ok(JSON.stringify(session.data).includes('First sentence.'));

  clock.now = quote.expiresAt - 1;
  await handle.expire();
  assert.ok(session.data[EXPORT_QUOTE_KEY], 'kept until it expires');
  clock.now = quote.expiresAt;
  await handle.expire();
  assert.deepEqual(session.data, {}, 'the text is gone');
  assert.equal(alarms.set.size, 0);
  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'no-quote');

  // Expired by the time Start is pressed, with no alarm having gone off.
  const { quote: second } = await handle({ type: 'export-quote', sentences });
  clock.now += QUOTE_TTL_MS + 1;
  await assert.rejects(handle({ type: 'export-start', quoteId: second.id }), (e) => e.code === 'quote-expired');
  assert.deepEqual(session.data, {});

  const { quote: third } = await handle({ type: 'export-quote', sentences });
  assert.deepEqual(await handle({ type: 'export-dismiss', quoteId: 'another' }), { dismissed: false });
  assert.ok(session.data[EXPORT_QUOTE_KEY], "another quote's id doesn't dismiss it");
  assert.deepEqual(await handle({ type: 'export-dismiss', quoteId: third.id }), { dismissed: true });
  assert.deepEqual(session.data, {});
  assert.equal(alarms.set.size, 0);
  await assert.rejects(handle({ type: 'export-start', quoteId: third.id }), (e) => e.code === 'no-quote');
  assert.equal(sent.length, 0);
});

test('a quote outlives the worker stopping before Start, once, and a start cut short is not redone', async () => {
  const session = memorySession();
  const clock = { now: day.getTime() };
  const settings = { current: settingsFor('openai') };
  const before = handler(settings, { session, clock });
  const { quote } = await before.handle({ type: 'export-quote', sentences });
  // A new worker, with the same session storage.
  const after = handler(settings, { session, clock });
  const res = await after.handle({ type: 'export-start', quoteId: quote.id });
  assert.equal(res.started, true);
  await assert.rejects(before.handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'no-quote');

  // The worker stops while handing the clips over: the quote is used up, never handed over twice.
  let calls = 0;
  const cut = handler(settings, { session, clock, toOffscreen: async () => { calls++; throw new Error('The worker stopped.'); } });
  const { quote: next } = await cut.handle({ type: 'export-quote', sentences });
  await assert.rejects(cut.handle({ type: 'export-start', quoteId: next.id }));
  await assert.rejects(cut.handle({ type: 'export-start', quoteId: next.id }), (e) => e.code === 'no-quote');
  assert.equal(calls, 1);
});

test("the voice's key is looked up only for an accepted export, and locked keys keep the quote", async () => {
  // Tellry 1.6: settings come without keys, and only the engine's own key is added at Start.
  const keys = { openai: 'sk-openai-secret', elevenlabs: 'xi-other-secret' };
  let locked = true;
  const hydrate = async (s) => {
    if (locked) throw Object.assign(new Error('locked'), { name: 'SecretsLockedError', code: 'locked' });
    return { ...s, [s.engine]: { ...s[s.engine], apiKey: keys[s.engine] } };
  };
  const settings = { current: settingsFor('openai', { apiKey: '' }) };
  const { handle, sent, session, hydrated, clock } = handler(settings, { hydrate });
  const { quote } = await handle({ type: 'export-quote', sentences });
  await handle({ type: 'export-status', exportId: 'x' });
  await handle.expire();
  assert.equal(hydrated.length, 0, 'no key is looked up for a quote');
  sent.length = 0; // export-status went through

  await assert.rejects(handle({ type: 'export-start', quoteId: quote.id }), (e) => e.code === 'keys-locked');
  assert.equal(sent.length, 0);
  assert.ok(session.data[EXPORT_QUOTE_KEY], 'the quote is kept while the keys are locked');

  // A price change is caught before any key is looked up.
  clock.now += 1;
  locked = false;
  const res = await handle({ type: 'export-start', quoteId: quote.id });
  assert.equal(res.started, true);
  assert.equal(hydrated.length, 2, 'once per Start press that got that far');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].receipt.jobId, quote.id);
  assert.match(sent[0].receipt.account, /^[0-9a-f]{64}$/);
  for (const text of [JSON.stringify(session.data), JSON.stringify(quote), JSON.stringify(res), JSON.stringify(sent)]) {
    assert.ok(!text.includes('secret'), 'no key is stored with a quote or returned');
  }

  // A changed price is never paid for with a key looked up first.
  const gemini = handler({ current: settingsFor('gemini', { model: 'gemini-3.8-flash-tts' }) }, { hydrate, clock: { now: new Date('2026-12-31T23:55:00').getTime() } });
  const { quote: g } = await gemini.handle({ type: 'export-quote', sentences });
  gemini.clock.now = new Date('2027-01-01T00:01:00').getTime();
  assert.equal((await gemini.handle({ type: 'export-start', quoteId: g.id })).code, 'quote-changed');
  assert.equal(gemini.hydrated.length, 0);
});

test('readingClips gives every clip straight through, marking new blocks', () => {
  const clips = readingClips(sentences, CHUNK_LIMITS);
  assert.deepEqual(clips.map((c) => [c.start, c.end, c.newBlock]), [[0, 0, false], [1, 2, true], [3, 3, true]]);
});

// --- Encoding ------------------------------------------------------------------------------------

const tone = (seconds, rate = EXPORT_SAMPLE_RATE, start = 0) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * (start + i)) / rate));
const join = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

test('the encoder makes clean MPEG Layer III frames from pieces of any length', () => {
  const encoder = createMp3Encoder();
  const parts = [];
  let total = 0;
  for (const length of [1, 577, 3000, 1151, 1152, 24000]) {
    const samples = tone(length / EXPORT_SAMPLE_RATE, EXPORT_SAMPLE_RATE, total);
    samples[0] = NaN; // treated as silence, not noise
    parts.push(encoder.encode(samples));
    total += length;
  }
  parts.push(encoder.flush());
  const info = mp3Frames(join(parts));
  assert.ok(info, 'frames run cleanly from start to end');
  assert.equal(info.sampleRate, EXPORT_SAMPLE_RATE);
  const seconds = total / EXPORT_SAMPLE_RATE;
  assert.ok(info.seconds >= seconds && info.seconds < seconds + 0.2, `${info.seconds} s for ${seconds} s of samples`);
  assert.throws(() => encoder.flush(), /finished/);
  assert.equal(mp3Frames(new Uint8Array([1, 2, 3, 4])), null);
});

test('stereo is mixed down to mono', () => {
  const left = Float32Array.of(1, 0.5);
  const right = Float32Array.of(0, 0.5);
  const buffer = { numberOfChannels: 2, length: 2, getChannelData: (c) => (c ? right : left) };
  assert.deepEqual([...toMono(buffer)], [0.5, 0.5]);
});

// exportAudio itself, writing to a file: test/export-writer.test.js.

// --- Cancelling a cloud request -----------------------------------------------------------------

test('a cancelled export request is not retried, and an already-cancelled one is never sent', async () => {
  let calls = 0;
  globalThis.fetch = (_url, init) => {
    calls++;
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  };
  const settings = settingsFor('openai', { apiKey: 'sk-test', model: 'gpt-4o-mini-tts' });
  const controller = new AbortController();
  const run = synthesize(settings, 'Hello.', { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(run, (e) => e.cancelled === true);
  assert.equal(calls, 1);
  await assert.rejects(synthesize(settings, 'Hello.', { signal: AbortSignal.abort() }), (e) => e.cancelled === true);
  assert.equal(calls, 1);
});

test('cancel, status and release reach the export even while a Start is stuck waiting', { timeout: 5000 }, async () => {
  const session = memorySession();
  const { handle, sent } = handler({ current: settingsFor('openai') }, { session });
  const { quote } = await handle({ type: 'export-quote', sentences });
  session.get = () => new Promise(() => {}); // storage stops answering
  handle({ type: 'export-start', quoteId: quote.id }); // stuck in the queue, for good
  for (const type of ['export-cancel', 'export-status', 'export-release']) await handle({ type, exportId: quote.id });
  assert.deepEqual(sent.map((m) => m.cmd), ['export-cancel', 'export-status', 'export-release']);
});

test('Cancel before the offscreen player is ready prevents a late Start', { timeout: 3000 }, async () => {
  const entered = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const { handle, sent, session, hydrated } = handler({ current: settingsFor('openai') }, {
    prepareStart: () => { entered.resolve(); return ready.promise; },
    hydrate: async (settings) => settings,
  });
  const { quote } = await handle({ type: 'export-quote', sentences });
  const start = handle({ type: 'export-start', quoteId: quote.id });
  await entered.promise;
  await handle({ type: 'export-cancel', exportId: quote.id });
  ready.resolve();
  await assert.rejects(start, { code: 'cancelled' });
  assert.equal(hydrated.length, 0);
  assert.deepEqual(sent.map((message) => message.cmd), ['export-cancel']);
  await handle.expire();
  assert.equal(session.data[EXPORT_QUOTE_KEY], undefined);
});

test('Start checks cancellation, expiry and a scheduled price change after waiting for the vault', async () => {
  for (const action of ['cancel', 'expire', 'price']) {
    const entered = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const clock = { now: new Date('2026-12-31T23:59:30').getTime() };
    const { handle, sent } = handler({ current: settingsFor('gemini', { model: 'gemini-3.8-flash-tts' }) }, {
      clock, hydrate: async (settings) => {
        entered.resolve();
        await ready.promise;
        return { ...settings, gemini: { ...settings.gemini, apiKey: 'synthetic-fixture-key' } };
      },
    });
    const { quote } = await handle({ type: 'export-quote', sentences });
    const start = handle({ type: 'export-start', quoteId: quote.id });
    await entered.promise;
    if (action === 'cancel') await handle({ type: 'export-cancel', exportId: quote.id });
    else clock.now += action === 'expire' ? QUOTE_TTL_MS : 60_000;
    ready.resolve();
    if (action === 'price') {
      const reply = await start;
      assert.equal(reply.code, 'quote-changed');
      assert.notEqual(reply.quote.id, quote.id);
      assert.equal(reply.quote.perMinute, 0.027);
    } else {
      await assert.rejects(start, { code: action === 'cancel' ? 'cancelled' : 'quote-expired' });
    }
    assert.equal(sent.filter((message) => message.cmd === 'export-start').length, 0);
  }
});

test('an explicit busy reply leaves the original quote available until its original expiry', async () => {
  let attempts = 0;
  const { handle, session } = handler({ current: settingsFor('openai') }, {
    toOffscreen: async () => ++attempts === 1 ? { error: 'Already exporting', code: 'busy' } : { started: true },
  });
  const { quote } = await handle({ type: 'export-quote', sentences });
  assert.equal((await handle({ type: 'export-start', quoteId: quote.id })).code, 'busy');
  assert.equal(session.data[EXPORT_QUOTE_KEY]?.id, quote.id);
  assert.equal(session.data[EXPORT_QUOTE_KEY]?.expiresAt, quote.expiresAt);
  assert.equal((await handle({ type: 'export-start', quoteId: quote.id })).started, true);
  assert.equal(session.data[EXPORT_QUOTE_KEY], undefined);
});
