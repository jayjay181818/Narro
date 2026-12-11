// The service worker, loaded with a fake `chrome` and driven by the messages Tellry's pages send.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { fakeChrome } from './helpers/fake-chrome.js';
import { fakeArea } from './helpers/fake-storage.js';
import { readFileSync } from 'node:fs';
import { USAGE_KEY, dayKey, newRecordId } from '../src/usage.js';

const MODELS = readFileSync(new URL('../src/models.json', import.meta.url), 'utf8');

const local = fakeArea({}, { name: 'local' });
// chrome.storage.sync, counting every call: with preference sync off, there must be none.
const sync = fakeArea({}, { name: 'sync' });
let syncCalls = 0;
for (const method of ['get', 'set', 'remove']) {
  const real = sync[method];
  sync[method] = (...args) => {
    syncCalls++;
    return real(...args);
  };
}
const fake = fakeChrome({ local, sync });
const { send, senders } = fake;

before(async () => {
  globalThis.chrome = fake.chrome;
  globalThis.location = fake.location;
  // The worker reads its prices from the packaged models.json.
  globalThis.fetch = async (url) => {
    if (url === fake.chrome.runtime.getURL('models.json')) return new Response(MODELS);
    throw new Error(`unexpected fetch: ${url}`);
  };
  await import('../src/background.js');
});

const clip = (fields = {}) => ({
  id: newRecordId(), engine: 'gemini', model: 'gemini-3.8-flash-tts', startedAt: Date.now(), ok: true, chars: 40, ms: 3000, attempts: 1, ...fields,
});
const clips = () => Object.values(local.peek(USAGE_KEY)?.days ?? {}).flatMap((day) => Object.values(day)).reduce((n, bucket) => n + bucket.clips, 0);

test('Usage: the offscreen document\'s records are saved, once each, and answered only when saved', async () => {
  const before = clips();
  const record = clip();
  assert.deepEqual(await send({ target: 'background', type: 'usage-record', record }, senders.offscreen), { ok: true });
  assert.equal(clips(), before + 1, 'saved before the answer');
  assert.deepEqual(await send({ target: 'background', type: 'usage-record', record }, senders.offscreen), { duplicate: true });
  assert.equal(clips(), before + 1);
  assert.deepEqual(await send({ target: 'background', type: 'usage-record', record: { id: 'x' } }, senders.offscreen), { rejected: 'invalid' });
});

test('Usage: records from anywhere but the offscreen document are ignored', async () => {
  const before = clips();
  for (const sender of [senders.options, senders.tab(), senders.otherExtension]) {
    const answer = await send({ target: 'background', type: 'usage-record', record: clip() }, sender);
    assert.ok(!answer?.ok, JSON.stringify(sender));
  }
  assert.equal(clips(), before);
});

test('Usage: a system voice sentence is counted when it starts, with no model and no length', async () => {
  await local.set({ settings: { engine: 'system' } });
  const before = clips();
  await send({ type: 'speak', seq: 1, text: 'Short sentence.' }, senders.tab(5));
  const { options } = fake.spoken.at(-1);
  options.onEvent({ type: 'start' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(clips(), before + 1);
  const today = Object.values(local.peek(USAGE_KEY).days).at(-1);
  assert.equal(today['system|'].chars, 15);
  assert.equal(today['system|'].ms, 0);
});

test('Usage: a system voice counts the time it spoke as heard, leaving out pauses', async (t) => {
  await local.set({ settings: { engine: 'system', rate: 2 } });
  await send({ type: 'speak', seq: 2, text: 'Another sentence.' }, senders.tab(5));
  const { options } = fake.spoken.at(-1);
  const heardMs = () => Object.values(local.peek(USAGE_KEY).days).at(-1)['system|'].heardMs;
  const before = heardMs();
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  options.onEvent({ type: 'start' });
  clock += 60;
  options.onEvent({ type: 'pause' });
  clock += 300; // paused: not heard
  options.onEvent({ type: 'resume' });
  clock += 60;
  options.onEvent({ type: 'end' });
  options.onEvent({ type: 'end' }); // told once, however many end events arrive
  for (let i = 0; i < 1000 && heardMs() === before; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(heardMs() - before, 240, '120 ms spoken at double speed');
  await local.set({ settings: { engine: 'gemini' } });
});

test('a system voice sentence asked for while paused starts: Chrome would hold it paused', async () => {
  await local.set({ settings: { engine: 'system' } });
  await send({ type: 'speak', seq: 3, text: 'The last sentence of a paragraph.' }, senders.tab(5));
  await send({ type: 'pause' }, senders.tab(5)); // in the silence after it
  await send({ type: 'speak', seq: 4, text: 'The next paragraph.' }, senders.tab(5)); // Play
  const { text, held } = fake.spoken.at(-1);
  assert.equal(text, 'The next paragraph.');
  assert.equal(held, false);
  await local.set({ settings: { engine: 'gemini' } });
});

// --- Spending ----------------------------------------------------------------------------------------

test('Spending: clips are priced from models.json when recorded', async (t) => {
  const pricedAt = new Date(2026, 11, 3, 12).getTime();
  t.mock.method(Date, 'now', () => pricedAt);
  const today = () => local.peek(USAGE_KEY)?.days[dayKey(pricedAt)];
  const before = today()?.['gemini|gemini-3.8-flash-tts']?.micros ?? 0;
  await send({ target: 'background', type: 'usage-record', record: clip({ ms: 60_000 }) }, senders.offscreen);
  assert.equal(today()['gemini|gemini-3.8-flash-tts'].micros - before, 13_500);
  // ElevenLabs bills the text: 500 characters of Flash at $0.04 per 1,000.
  await send({ target: 'background', type: 'usage-record', record: clip({ engine: 'elevenlabs', model: 'eleven_flash_v2_5', chars: 500, ms: 2000 }) }, senders.offscreen);
  assert.equal(today()['elevenlabs|eleven_flash_v2_5'].micros, 20_000);
  await send({ target: 'background', type: 'usage-record', record: clip({ engine: 'openrouter', model: 'google/gemini-3.8-flash-tts', ms: 2000 }) }, senders.offscreen);
  assert.equal(today()['openrouter|google/gemini-3.8-flash-tts'].unpricedMs, 2000);
});

test('Spending: with no limit set, every check allows the clip and tells nothing', async () => {
  await local.set({ settings: { engine: 'gemini' } });
  assert.deepEqual(await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.offscreen), { allow: true });
});

test('Spending: past a limit set to stop, paid voices are refused, told once; others are not', async () => {
  await local.set({ settings: { engine: 'gemini', budget: { monthlyLimit: 0.000001, whenReached: 'stop' } } });
  await send({ target: 'background', type: 'usage-record', record: clip({ ms: 60_000 }) }, senders.offscreen);
  const first = await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.offscreen);
  assert.equal(first.allow, false);
  assert.match(first.message, /spending limit/);
  assert.match(first.notice, /limit is reached/);
  const second = await send({ target: 'background', type: 'budget-check', engine: 'openrouter' }, senders.offscreen);
  assert.equal(second.allow, false);
  assert.equal(second.notice, undefined, 'told once');
  assert.equal((await send({ target: 'background', type: 'budget-check', engine: 'kokoro' }, senders.offscreen)).allow, true);
  assert.equal(await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.tab()), undefined, 'a page gets no answer');
  await local.set({ settings: { engine: 'gemini' } });
});

test('Spending: set to switch to a free fallback, paid voices are refused at the limit; an unclassified server is held too', async () => {
  await local.set({ settings: { engine: 'gemini', budget: { monthlyLimit: 0.000001, whenReached: 'fallback' } } });
  try {
    await send({ target: 'background', type: 'usage-record', record: clip({ ms: 60_000 }) }, senders.offscreen);
    const paid = await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.offscreen);
    assert.equal(paid.allow, false);
    assert.match(paid.message, /no free fallback voice could read on/);
    assert.equal((await send({ target: 'background', type: 'budget-check', engine: 'localServer', paid: true }, senders.offscreen)).allow, false);
    assert.equal((await send({ target: 'background', type: 'budget-check', engine: 'localServer' }, senders.offscreen)).allow, false);
    assert.equal((await send({ target: 'background', type: 'budget-check', engine: 'gemini', paid: false }, senders.offscreen)).allow, false, 'a cloud voice is never let through as unpaid');
    assert.equal((await send({ target: 'background', type: 'budget-check', engine: 'kitten' }, senders.offscreen)).allow, true);
  } finally {
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Spending: a preview\'s check gives the decision only, and leaves the month\'s notice for reading', async () => {
  await local.set({ settings: { engine: 'gemini', budget: { monthlyLimit: 0.000001, whenReached: 'warn' } } });
  try {
    await fake.chrome.storage.session.remove('budgetTold');
    await send({ target: 'background', type: 'usage-record', record: clip({ ms: 60_000 }) }, senders.offscreen);
    const preview = await send({ target: 'background', type: 'budget-check', engine: 'gemini', paid: true, quiet: true }, senders.offscreen);
    assert.deepEqual(preview, { allow: true });
    const reading = await send({ target: 'background', type: 'budget-check', engine: 'gemini', paid: true }, senders.offscreen);
    assert.match(reading.notice, /limit is reached .* Tellry keeps reading/);
  } finally {
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Spending: while the limit holds paid voices back, a paid backup is skipped for a free one, whatever failed', async () => {
  const gemini = { engine: 'gemini', options: { model: 'gemini-3.8-flash-tts', voice: 'Kore' } };
  const kokoro = { engine: 'kokoro', options: { voice: 'af_heart', device: 'auto' } };
  const session = fake.chrome.storage.session;
  const failure = async (settings) => {
    await local.set({ settings });
    await session.remove('readingFallback');
    await session.set({ readingSpeech: { tabId: 7, seq: 4 }, readerTab: 7 });
    const before = fake.sentToTabs.length;
    await send({ target: 'background', type: 'tts-event', tabId: 7, seq: 4, event: 'error', message: 'OpenAI 429: quota', reason: 'credit' }, senders.offscreen);
    for (let i = 0; i < 50 && fake.sentToTabs.length === before; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return { sent: fake.sentToTabs.at(-1).msg, state: (await session.get('readingFallback')).readingFallback };
  };
  try {
    await local.set({ settings: { engine: 'openai', budget: { monthlyLimit: 0.000001, whenReached: 'stop' } } });
    await send({ target: 'background', type: 'usage-record', record: clip({ ms: 60_000 }) }, senders.offscreen);
    const atLimit = await failure({ engine: 'openai', fallbacks: [gemini, kokoro], budget: { monthlyLimit: 0.000001, whenReached: 'stop' } });
    assert.equal(atLimit.sent.event, 'fallback', 'no question about a voice the limit would refuse');
    assert.match(atLimit.sent.notice, /^Using backup: Kokoro/);
    assert.deepEqual(atLimit.state.skipped, [{ index: 0, code: 'budget' }]);
    // Only warning at the limit: the paid backup isn't held back by it (here it has no key saved).
    const warned = await failure({ engine: 'openai', fallbacks: [gemini, kokoro], budget: { monthlyLimit: 0.000001, whenReached: 'warn' } });
    assert.deepEqual(warned.state.skipped, [{ index: 0, code: 'no-key' }]);
  } finally {
    await session.remove(['readingFallback', 'readingSpeech', 'readerTab']);
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Spending: losing session storage for a notice preserves the stop decision', async (t) => {
  await local.set({ settings: { engine: 'gemini', budget: { monthlyLimit: 0.01, whenReached: 'stop' } } });
  try {
    await send({ target: 'background', type: 'usage-record', record: clip({ ms: 3_600_000 }) }, senders.offscreen);
    const session = fake.chrome.storage.session;
    const get = session.get;
    t.mock.method(session, 'get', (key) => {
      if (key === 'budgetTold') throw new Error('session unavailable');
      return get(key);
    });
    const answer = await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.offscreen);
    assert.equal(answer.allow, false);
    assert.match(answer.message, /spending limit/);
  } finally {
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Spending: a failed ledger read cannot approve a cloud request', async (t) => {
  const get = local.get;
  t.mock.method(local, 'get', (key) => {
    if (key === USAGE_KEY) throw new Error('storage unavailable');
    return get(key);
  });
  const answer = await send({ target: 'background', type: 'budget-check', engine: 'gemini' }, senders.offscreen);
  assert.deepEqual(answer, { unavailable: true });
});

// Sync reconciles a second after a change; these wait a little longer.
const afterSync = () => new Promise((resolve) => setTimeout(resolve, 1300));

test('Sync: while off, the worker never touches chrome.storage.sync, on start or after a change', async () => {
  const settings = (await local.get('settings')).settings ?? {};
  await local.set({ settings: { ...settings, rate: 1.2 } });
  await afterSync();
  assert.equal(syncCalls, 0);
});

test('Sync: once on, a change to the settings reaches the synced copy, without keys', async () => {
  await local.set({ prefSync: { enabled: true } });
  const settings = (await local.get('settings')).settings ?? {};
  await local.set({ settings: { ...settings, rate: 1.7, openai: { ...settings.openai, apiKey: 'CANARY-KEY' } } });
  await afterSync();
  const item = sync.peek('narroPrefs');
  assert.equal(item?.prefs.rate, 1.7);
  assert.ok(!JSON.stringify(item).includes('CANARY-KEY'));
  await local.set({ prefSync: { enabled: false } });
});

test('Sync: a reconcile that fails is tried again by an alarm, later after each failure; in step, the alarm goes', async () => {
  const { alarms } = fake.chrome;
  await local.set({ prefSync: { enabled: true } });
  await afterSync(); // in step first
  const set = sync.set;
  sync.set = async () => { throw new Error('Chrome sync is unavailable'); };
  const settings = (await local.get('settings')).settings ?? {};
  await local.set({ settings: { ...settings, rate: 1.4 } });
  await afterSync();
  assert.equal(local.peek('prefSync').error, 'unavailable');
  assert.deepEqual(alarms.scheduled.get('narro-sync-retry'), { delayInMinutes: 1 });

  // The alarm fires with Chrome sync still refusing: tried again later.
  for (const listener of alarms.onAlarm.listeners) listener({ name: 'narro-sync-retry' });
  await afterSync();
  assert.deepEqual(alarms.scheduled.get('narro-sync-retry'), { delayInMinutes: 2 });

  // It fires once Chrome sync works again: the change made here is sent, nothing else changed.
  sync.set = set;
  for (const listener of alarms.onAlarm.listeners) listener({ name: 'narro-sync-retry' });
  await afterSync();
  assert.equal(sync.peek('narroPrefs')?.prefs.rate, 1.4);
  assert.equal(local.peek('prefSync').error, null);
  assert.equal(alarms.scheduled.has('narro-sync-retry'), false, 'nothing left to try again');
  await local.set({ prefSync: { enabled: false } });
});

test('Stop: a Stop while the offscreen document is being made means the sentence is never sent', async (t) => {
  const { runtime, offscreen } = fake.chrome;
  const realContexts = runtime.getContexts;
  const realCreate = offscreen.createDocument;
  let finish;
  runtime.getContexts = async () => [];
  offscreen.createDocument = () => new Promise((resolve) => { finish = resolve; });
  t.after(() => {
    runtime.getContexts = realContexts;
    offscreen.createDocument = realCreate;
  });
  await local.set({ settings: { ...(local.peek('settings') ?? {}), engine: 'kokoro' } });
  const sentBefore = fake.runtimeMessages.length;
  const speaking = send({ type: 'speak', seq: 1, text: 'The river bent twice.' }, senders.tab(7));
  for (let i = 0; i < 200 && !finish; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(finish, 'the document is being made');
  assert.deepEqual(await send({ type: 'stop' }, senders.tab(7)), { ok: true });
  finish();
  assert.deepEqual(await speaking, { ok: true });
  const speaks = fake.runtimeMessages.slice(sentBefore).filter((m) => m.cmd === 'speak' || m.cmd === 'prefetch');
  assert.deepEqual(speaks, [], 'nothing sent to be spoken after Stop');
});

test('Stop: a tab closed while its next sentence is being set up means that sentence is never sent', async () => {
  await local.set({ settings: { ...(local.peek('settings') ?? {}), engine: 'kokoro' } });
  const disconnected = [];
  const port = {
    name: 'reader',
    sender: { tab: { id: 5 } },
    onDisconnect: { addListener: (listener) => disconnected.push(listener) },
  };
  for (const listener of fake.chrome.runtime.onConnect.listeners) listener(port);
  await send({ type: 'speak', seq: 1, text: 'First sentence.' }, senders.tab(5));
  const sentBefore = fake.runtimeMessages.length;
  const speaking = send({ type: 'speak', seq: 2, text: 'Second sentence.' }, senders.tab(5));
  const closing = Promise.all(disconnected.map((listener) => listener()));
  await Promise.all([speaking, closing]);
  const commands = fake.runtimeMessages.slice(sentBefore).map((m) => (m.cmd === 'speak' ? `speak#${m.seq}` : m.cmd)).filter(Boolean);
  assert.ok(!commands.includes('speak#2'), `nothing spoken once the tab is gone: ${commands.join(', ')}`);
});

test('Stop: another tab closing doesn\'t stop the sentence this tab is setting up', async () => {
  await local.set({ settings: { ...(local.peek('settings') ?? {}), engine: 'kokoro' } });
  const disconnected = [];
  const port = {
    name: 'reader',
    sender: { tab: { id: 6 } },
    onDisconnect: { addListener: (listener) => disconnected.push(listener) },
  };
  for (const listener of fake.chrome.runtime.onConnect.listeners) listener(port);
  const sentBefore = fake.runtimeMessages.length;
  const speaking = send({ type: 'speak', seq: 3, text: 'Third sentence.' }, senders.tab(8));
  const closing = Promise.all(disconnected.map((listener) => listener()));
  await Promise.all([speaking, closing]);
  const speaks = fake.runtimeMessages.slice(sentBefore).filter((m) => m.cmd === 'speak').map((m) => m.seq);
  assert.deepEqual(speaks, [3]);
});

test('Callers: a page\'s content script can\'t send player events to a tab, or start reading in another tab', async () => {
  const before = fake.sentToTabs.length;
  await send({ target: 'background', type: 'tts-event', tabId: 9, seq: 1, event: 'end' }, senders.tab(3));
  assert.equal(fake.sentToTabs.length, before, 'nothing relayed from a tab');
  await send({ target: 'background', type: 'tts-event', tabId: 9, seq: 1, event: 'end' }, senders.offscreen);
  assert.equal(fake.sentToTabs.length, before + 1, 'the offscreen document\'s events are relayed');
  const injected = [];
  const realExecute = fake.chrome.scripting.executeScript;
  fake.chrome.scripting.executeScript = async (details) => { injected.push(details); };
  try {
    await send({ type: 'start-reading', tabId: 11, mode: 'toggle' }, senders.tab(3));
    assert.deepEqual(injected, [], 'a content script can\'t start reading anywhere');
  } finally {
    fake.chrome.scripting.executeScript = realExecute;
  }
});

// A canvas enough for action-icon.js: the worker's OffscreenCanvas.
class FakeCanvas {
  constructor(width, height) { Object.assign(this, { width, height }); }
  getContext() {
    const nothing = () => {};
    return {
      clearRect: nothing, beginPath: nothing, rect: nothing, roundRect: nothing, fill: nothing, drawImage: nothing,
      getImageData: (x, y, width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    };
  }
}

test('Theme colour: the toolbar icon is drawn when a colour is chosen, and the packaged one comes back with green', async (t) => {
  const { icons } = fake.chrome.action;
  assert.equal(icons.length, 0, 'started with green: the packaged icon is left alone');
  assert.ok(fake.chrome.runtime.onStartup.listeners.length >= 1, 'Chrome starts the worker as the browser opens, to draw the icon');
  globalThis.OffscreenCanvas = FakeCanvas;
  t.after(() => { globalThis.OffscreenCanvas = undefined; });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const settings = (await local.get('settings')).settings ?? {};
  await local.set({ settings: { ...settings, display: { ...settings.display, accent: 'purple' } } });
  await settle();
  assert.equal(icons.length, 1);
  assert.deepEqual(Object.entries(icons[0].imageData).map(([size, image]) => [size, image.width]), [['16', 16], ['32', 32]]);
  await local.set({ settings: { ...settings, rate: 1.1, display: { ...settings.display, accent: 'purple' } } });
  await settle();
  assert.equal(icons.length, 1, 'another setting changing draws nothing');
  await local.set({ settings: { ...settings, display: { ...settings.display, accent: 'green' } } });
  await settle();
  assert.deepEqual(icons[1], { path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
});

test('Sleep timer: set, status, extend, clear, and alarm fade-pause preserve reading position', async () => {
  await fake.chrome.storage.session.set({ readerTab: 5, readerState: { tabId: 5, status: 'playing', title: 'Page' } });
  const setRes = await send({ type: 'sleep-timer-set', mode: 'minutes', minutes: 15 }, senders.options);
  assert.equal(setRes.ok, true);
  assert.equal(setRes.timer.mode, 'minutes');
  assert.equal(setRes.timer.minutes, 15);
  assert.ok(fake.chrome.alarms.scheduled.has('tellry-sleep-timer'));

  const statusRes = await send({ type: 'sleep-timer-status' }, senders.tab(5));
  assert.equal(statusRes.timer.mode, 'minutes');

  const extRes = await send({ type: 'sleep-timer-extend', minutes: 5 }, senders.options);
  assert.equal(extRes.ok, true);
  assert.ok(extRes.timer.endsAt > setRes.timer.endsAt);

  // Fire the sleep timer alarm: offscreen gets fade-pause, reading tab gets pause, timer clears.
  const beforeTabs = fake.sentToTabs.length;
  const beforeRuntime = fake.runtimeMessages.length;
  for (const listener of fake.chrome.alarms.onAlarm.listeners) listener({ name: 'tellry-sleep-timer' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const offscreenMsgs = fake.runtimeMessages.slice(beforeRuntime).filter((m) => m.target === 'offscreen');
  assert.ok(offscreenMsgs.some((m) => m.cmd === 'fade-pause'));
  const tabMsgs = fake.sentToTabs.slice(beforeTabs).filter((m) => m.tabId === 5);
  assert.ok(tabMsgs.some((m) => m.msg.type === 'control' && m.msg.action === 'pause' && m.msg.reason === 'sleep-timer'));
  assert.equal((await send({ type: 'sleep-timer-status' }, senders.options)).timer, null);

  // Clear works for non-minute modes too.
  await send({ type: 'sleep-timer-set', mode: 'paragraph' }, senders.tab(5));
  assert.equal((await send({ type: 'sleep-timer-status' }, senders.options)).timer.mode, 'paragraph');
  await send({ type: 'sleep-timer-clear' }, senders.options);
  assert.equal((await send({ type: 'sleep-timer-status' }, senders.options)).timer, null);
  await fake.chrome.storage.session.remove(['readerTab', 'readerState']);
});

test('Per-site overrides: background applies host rate/voice override and enforces host permission', async () => {
  await local.set({
    settings: {
      engine: 'system',
      rate: 1.0,
      siteOverrides: [
        { host: 'fast.example.org', rate: 1.8 },
        { host: 'cloud.example.org', voice: { engine: 'openai', options: { model: 'gpt-realtime-2.1-mini', voice: 'cedar' } } },
      ],
    },
  });
  const fastSender = { ...senders.tab(8), url: 'https://fast.example.org/article' };
  await send({ type: 'speak', seq: 10, text: 'Fast reading.' }, fastSender);
  assert.equal(fake.spoken.at(-1).options.rate, 1.8);

  // Host permission check blocks per-site cloud voice override when permission is not granted.
  const realContains = fake.chrome.permissions.contains;
  fake.chrome.permissions.contains = async () => false;
  try {
    const cloudSender = { ...senders.tab(9), url: 'https://cloud.example.org/post' };
    const refused = await send({ type: 'speak', seq: 11, text: 'Needs access.' }, cloudSender);
    assert.equal(refused.code, 'no-access');
  } finally {
    fake.chrome.permissions.contains = realContains;
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Global commands: stop-reading stops the reading tab', async () => {
  await fake.chrome.storage.session.set({ readerState: { tabId: 42, status: 'playing', title: 'Doc' } });
  const before = fake.sentToTabs.length;
  for (const listener of fake.chrome.commands.onCommand.listeners) await listener('stop-reading', { id: 99 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fake.sentToTabs.slice(before).some((m) => m.tabId === 42 && m.msg.type === 'control' && m.msg.action === 'stop'));
  await fake.chrome.storage.session.remove('readerState');
});

test('Offscreen creation race: concurrent callers wait for createDocument even if getContexts sees the new document early', async () => {
  const realGetContexts = fake.chrome.runtime.getContexts;
  const realCreateDocument = fake.chrome.offscreen.createDocument;
  const realSendMessage = fake.chrome.runtime.sendMessage;
  let created = false;
  let finishedCreate = false;
  let resolveCreate;
  const sentBeforeReady = [];

  fake.chrome.runtime.getContexts = async () => (created ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []);
  fake.chrome.offscreen.createDocument = () => {
    created = true; // Chrome registers the context before offscreen.js finishes module evaluation
    return new Promise((resolve) => {
      resolveCreate = () => {
        finishedCreate = true;
        resolve();
      };
    });
  };
  fake.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.target === 'offscreen' && !finishedCreate) sentBeforeReady.push(msg.cmd);
    return realSendMessage(msg);
  };

  try {
    await local.set({ settings: { engine: 'localServer', localServer: { baseUrl: 'http://127.0.0.1:8880', model: 'kokoro', voice: 'af_heart' } } });
    const docsSender = { ...senders.tab(55), frameId: 0, url: 'https://docs.google.com/document/d/synthetic-editor-fixture-12345/edit' };
    const pOcr = send({ type: 'ocr-page-image', requestId: 'race-1', dataUrl: 'data:image/png;base64,AA==' }, docsSender);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(created, true, 'ocr-page-image starts offscreen creation');
    const pCached = send({ type: 'cached', texts: ['Hello world.'] }, docsSender);
    const pSpeak = send({ type: 'speak', seq: 99, text: 'Hello world.' }, docsSender);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(await pCached, { index: -1 }, 'create:false calls return immediately without messaging a booting offscreen doc');
    assert.deepEqual(sentBeforeReady, [], 'no offscreen message may fire before createDocument settles');
    resolveCreate();
    await Promise.all([pOcr, pSpeak]);
    assert.deepEqual(sentBeforeReady, []);
  } finally {
    fake.chrome.runtime.getContexts = realGetContexts;
    fake.chrome.offscreen.createDocument = realCreateDocument;
    fake.chrome.runtime.sendMessage = realSendMessage;
    await local.set({ settings: { engine: 'gemini' } });
  }
});

test('Incognito privacy, paused-tab navigation cleanup, pick-mode transcript protection, and sleep fade-cancel', async () => {
  // 1. Incognito tab: title is masked in readerState and transcript is never stored.
  const incogSender = { id: fake.chrome.runtime.id, url: 'https://secret.example/private', frameId: 0, tab: { id: 70, title: 'Secret Medical Record', url: 'https://secret.example/private', incognito: true } };
  await send({ type: 'reader-state', status: 'playing', sentenceIndex: 0, sentenceCount: 2, paragraphIndex: 0, paragraphCount: 1 }, incogSender);
  const incogState = (await fake.chrome.storage.session.get('readerState')).readerState;
  assert.equal(incogState.title, 'Private page', 'incognito page title never leaks into session readerState');
  const incogTx = await send({ type: 'reader-transcript', url: 'https://secret.example/private', title: 'Secret', source: 'page', sentences: [{ text: 'Private text.', paragraphIndex: 0 }] }, incogSender);
  assert.equal(incogTx.ok, false);
  assert.equal((await fake.chrome.storage.session.get('readerTranscript')).readerTranscript, undefined);
  await send({ type: 'reader-state', status: 'idle' }, incogSender);

  // 2. Active reading tab transcript cannot be overwritten by an idle tab; navigating a paused tab clears stale state & transcript.
  const tabA = { ...senders.tab(80), tab: { id: 80, title: 'Article A', url: 'https://a.example/' }, url: 'https://a.example/' };
  const tabB = { ...senders.tab(81), tab: { id: 81, title: 'Article B', url: 'https://b.example/' }, url: 'https://b.example/' };
  await send({ type: 'reader-state', status: 'paused', sentenceIndex: 1, sentenceCount: 3, paragraphIndex: 0, paragraphCount: 1 }, tabA);
  await send({ type: 'reader-transcript', url: 'https://a.example/', title: 'Article A', source: 'page', sentences: [{ text: 'One.', paragraphIndex: 0 }, { text: 'Two.', paragraphIndex: 0 }, { text: 'Three.', paragraphIndex: 0 }] }, tabA);
  const ignored = await send({ type: 'reader-transcript', url: 'https://b.example/', title: 'Article B', source: 'page', sentences: [{ text: 'Clobber?', paragraphIndex: 0 }] }, tabB);
  assert.equal(ignored.ignored, true);
  assert.equal((await fake.chrome.storage.session.get('readerTranscript')).readerTranscript.tabId, 80);

  // Navigating paused tab A (tabs.onUpdated status: 'loading') clears stale readerState & readerTranscript.
  for (const fn of fake.chrome.tabs.onUpdated.listeners) fn(80, { status: 'loading' }, { id: 80 });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await fake.chrome.storage.session.get('readerState')).readerState, undefined);
  assert.equal((await fake.chrome.storage.session.get('readerTranscript')).readerTranscript, undefined);

  // 3. Renewing a sleep timer during fade-out sends fade-cancel so audio resumes instead of staying paused.
  const realSendMessage = fake.chrome.runtime.sendMessage;
  const realGetContexts = fake.chrome.runtime.getContexts;
  const cmds = [];
  let resolveFade;
  fake.chrome.runtime.getContexts = async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }];
  fake.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.target === 'offscreen') {
      cmds.push(msg.cmd);
      if (msg.cmd === 'fade-pause') {
        return new Promise((resolve) => { resolveFade = resolve; });
      }
      return { ok: true };
    }
    return realSendMessage(msg);
  };
  try {
    const popupSender = { id: fake.chrome.runtime.id, url: fake.chrome.runtime.getURL('popup.html') };
    await send({ type: 'sleep-timer-set', mode: 'minutes', minutes: 1, fadeOut: true }, popupSender);
    // Trigger alarm while fade-pause is pending, then extend timer mid-fade.
    for (const fn of fake.chrome.alarms.onAlarm.listeners) fn({ name: 'tellry-sleep-timer' });
    for (let k = 0; k < 20 && !resolveFade; k++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(resolveFade, 'sleep timer alarm initiated fade-pause');
    await send({ type: 'sleep-timer-set', mode: 'minutes', minutes: 10, fadeOut: true }, popupSender);
    resolveFade({ faded: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(cmds.includes('fade-cancel'), 'renewing timer during fade-out issues fade-cancel to restore audio');
  } finally {
    fake.chrome.runtime.sendMessage = realSendMessage;
    fake.chrome.runtime.getContexts = realGetContexts;
    await send({ type: 'sleep-timer-clear' }, { id: fake.chrome.runtime.id, url: fake.chrome.runtime.getURL('popup.html') });
  }
});
