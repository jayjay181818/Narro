import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  thisComputer, renameComputer, defaultComputerName, cleanName, packDays, unpackDays, otherComputers, combineUsage,
  forgetComputer, usageFile, readUsageFile, mergeUsageFile, usageSyncStatus, setUsageSync, shareUsage, collectUsage,
  packForSync, encodeCounts, decodeCounts, isUsageSyncChange, removeAllUsageFromSync, SHARE_MINUTES, UsageFileError, COMPUTER_KEY, ELSEWHERE_KEY, SHARE_STATE_KEY, SYNC_PREFIX, MAX_PARTS,
  MAX_COMPUTERS, USAGE_FILE_FORMAT,
} from '../src/usage-share.js';
import { USAGE_KEY, emptyBucket, loadUsage, dayKey } from '../src/usage.js';
import { SYNC_STATE_KEY } from '../src/pref-sync.js';
import { fakeArea, forbiddenArea } from './helpers/fake-storage.js';

const NOW = new Date(2026, 11, 7, 12).getTime();
const TODAY = dayKey(NOW);
const mac = { userAgentData: { platform: 'macOS' }, platform: 'MacIntel' };
const win = { platform: 'Win32' };
const bucket = (fields) => ({ ...emptyBucket(), ...fields });
const usageStore = (days) => ({ format: 1, days, recent: [] });
const syncOn = { [SYNC_STATE_KEY]: { enabled: true } };

/** A computer: its own chrome.storage.local, with counts and (optionally) preference sync on. */
function computer(days = {}, { prefSync = true, nav = mac } = {}) {
  const local = fakeArea({ [USAGE_KEY]: usageStore(days), ...(prefSync ? syncOn : {}) });
  return { local, nav };
}
const sharedSync = () => fakeArea({}, { name: 'sync', quotaBytesPerItem: 8192 });

test('a computer gets one id, made once, and a name from its platform that can be changed', async () => {
  const { local } = computer();
  const [a, b] = await Promise.all([thisComputer(local, { nav: mac }), thisComputer(local, { nav: mac })]);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.equal(a.name, 'Mac');
  assert.equal(defaultComputerName(win), 'Windows PC');
  assert.equal(defaultComputerName({ platform: 'Linux x86_64' }), 'Linux computer');
  assert.equal(defaultComputerName({}), 'Computer');
  const renamed = await renameComputer(local, '  Study\niMac  ', { nav: mac });
  assert.deepEqual(renamed, { id: a.id, name: 'Study iMac' });
  assert.deepEqual(local.peek(COMPUTER_KEY), renamed);
  await assert.rejects(renameComputer(local, '   '), RangeError);
  assert.equal(cleanName('x'.repeat(100)).length, 40);
});

test('counts pack small and unpack to the same, checked like this computer\'s own', () => {
  const days = {
    [TODAY]: { 'openai|gpt-4o-mini-tts': bucket({ clips: 3, attempts: 3, chars: 900, ms: 60_000, heardMs: 55_000, micros: 12_000 }), 'kokoro|': bucket({ clips: 1, attempts: 1 }) },
    '2026-12-01': { 'kokoro|': bucket() },
  };
  const packed = packDays(days);
  assert.deepEqual(packed[TODAY]['kokoro|'], [1, 0, 1]);
  assert.equal(packed['2026-12-01'], undefined, 'all-zero buckets are left out');
  const back = unpackDays(packed);
  assert.deepEqual(back[TODAY]['openai|gpt-4o-mini-tts'], days[TODAY]['openai|gpt-4o-mini-tts']);
  // Hostile input is cut down to what usage.js keeps.
  const hostile = unpackDays({
    [TODAY]: { 'nope|x': [1], 'kokoro|': [-5, 'x', 1e400, 2.6], 'openai|bad model!': [1] },
    'not-a-day': { 'kokoro|': [1] },
    '2026-12-02': 'junk',
  });
  assert.deepEqual(Object.keys(hostile), [TODAY]);
  assert.deepEqual(Object.keys(hostile[TODAY]), ['kokoro|']);
  assert.equal(hostile[TODAY]['kokoro|'].clips, 0);
  assert.equal(hostile[TODAY]['kokoro|'].attempts, 0);
  assert.equal(hostile[TODAY]['kokoro|'].chars, 3);
});

test('a usage file carries this computer and the others it knows, and merging takes only newer copies', async () => {
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2, ms: 4000 }) } }, { nav: mac });
  const b = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 5, attempts: 5, ms: 9000 }) } }, { nav: win });
  const fromA = await usageFile({ local: a.local, now: NOW, nav: mac });
  assert.equal(fromA.file.format, USAGE_FILE_FORMAT);
  assert.equal(fromA.counts.computers, 1);
  const text = JSON.stringify(fromA.file);

  assert.deepEqual(await mergeUsageFile(text, { local: b.local, now: NOW, nav: win }), { added: 1, updated: 0, older: 0, own: 0 });
  assert.deepEqual(await mergeUsageFile(text, { local: b.local, now: NOW, nav: win }), { added: 0, updated: 0, older: 1, own: 0 });
  // Its own file changes nothing on the computer that made it.
  assert.deepEqual(await mergeUsageFile(text, { local: a.local, now: NOW, nav: mac }), { added: 0, updated: 0, older: 0, own: 1 });
  assert.equal(a.local.peek(ELSEWHERE_KEY), undefined);

  const others = await otherComputers(b.local);
  assert.equal(others.length, 1);
  assert.equal(others[0].name, 'Mac');
  assert.equal(others[0].via, 'file');
  // B's own counts are never touched: the others are added only when shown.
  assert.equal((await loadUsage(b.local)).days[TODAY]['kokoro|'].clips, 5);
  const all = combineUsage(await loadUsage(b.local), others);
  assert.equal(all.days[TODAY]['kokoro|'].clips, 7);
  assert.equal(all.days[TODAY]['kokoro|'].ms, 13_000);

  // B's file passes A's copy on, so a third computer gets both, and A's newer copy replaces it.
  const c = computer({}, { nav: { platform: 'Linux' } });
  const fromB = JSON.stringify((await usageFile({ local: b.local, now: NOW + 1000, nav: win })).file);
  assert.deepEqual(await mergeUsageFile(fromB, { local: c.local, now: NOW }), { added: 2, updated: 0, older: 0, own: 0 });
  a.local.peek(USAGE_KEY);
  await a.local.set({ [USAGE_KEY]: usageStore({ [TODAY]: { 'kokoro|': bucket({ clips: 9, attempts: 9 }) } }) });
  const newerA = JSON.stringify((await usageFile({ local: a.local, now: NOW + 5000, nav: mac })).file);
  assert.deepEqual(await mergeUsageFile(newerA, { local: c.local, now: NOW }), { added: 0, updated: 1, older: 0, own: 0 });
  const total = combineUsage(await loadUsage(c.local), await otherComputers(c.local));
  assert.equal(total.days[TODAY]['kokoro|'].clips, 14);

  assert.deepEqual(await forgetComputer(c.local, others[0].id), { forgotten: true, unsynced: false });
  assert.deepEqual(await forgetComputer(c.local, others[0].id), { forgotten: false, unsynced: false });
  assert.equal((await otherComputers(c.local)).length, 1);
});

test('a file that isn\'t a usage file, or is from a newer Tellry, changes nothing', async () => {
  const { local } = computer();
  for (const text of ['nope', '{}', JSON.stringify({ format: 'narro-keys', version: 1 }), JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1 })]) {
    await assert.rejects(mergeUsageFile(text, { local, now: NOW }), (error) => error instanceof UsageFileError && error.code === 'not-usage');
  }
  await assert.rejects(mergeUsageFile(JSON.stringify({ format: USAGE_FILE_FORMAT, version: 2, computers: [] }), { local, now: NOW }),
    (error) => error.code === 'newer-version');
  // Entries without an id or a time are skipped; days outside the kept window are dropped.
  const computers = readUsageFile(JSON.stringify({
    format: USAGE_FILE_FORMAT,
    version: 1,
    computers: [{ id: 'short', at: NOW }, { id: 'a'.repeat(32), at: 0 }, { id: 'b'.repeat(32), at: NOW, name: 'Laptop', days: { '1990-01-01': { 'kokoro|': [1] }, [TODAY]: { 'kokoro|': [1] } } }],
  }));
  assert.deepEqual(computers.map((c) => c.id), ['b'.repeat(32)]);
  await mergeUsageFile(JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1, computers: [{ id: 'b'.repeat(32), at: NOW, days: { '1990-01-01': { 'kokoro|': [1] }, [TODAY]: { 'kokoro|': [1] } } }] }), { local, now: NOW });
  assert.deepEqual(Object.keys((await otherComputers(local))[0].days), [TODAY]);
});

test('at most MAX_COMPUTERS other computers are kept, the longest unheard going first', async () => {
  const { local } = computer();
  const computers = Array.from({ length: MAX_COMPUTERS + 3 }, (_, i) => ({ id: `${String(i).padStart(2, '0')}${'c'.repeat(30)}`, at: NOW - i * 1000, days: {} }));
  await mergeUsageFile(JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1, computers: computers.slice(0, MAX_COMPUTERS) }), { local, now: NOW });
  await mergeUsageFile(JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1, computers: computers.slice(MAX_COMPUTERS) }), { local, now: NOW });
  const kept = await otherComputers(local);
  assert.equal(kept.length, MAX_COMPUTERS);
  assert.ok(!kept.some((c) => c.id === computers.at(-1).id));
});

test('with usage sync off, or preference sync off, Chrome sync is never touched', async () => {
  const { local } = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 1 }) } });
  assert.deepEqual(await shareUsage({ local, sync: forbiddenArea(), now: NOW }), { off: true });
  assert.deepEqual(await collectUsage({ local, sync: forbiddenArea(), now: NOW }), { off: true });
  const noPrefSync = computer({}, { prefSync: false });
  await assert.rejects(setUsageSync({ local: noPrefSync.local, sync: forbiddenArea(), enabled: true, now: NOW }), /Chrome sync/);
  // On, then preference sync turned off elsewhere: usage sync stops too.
  const sync = sharedSync();
  await setUsageSync({ local, sync, enabled: true, now: NOW });
  await local.set({ [SYNC_STATE_KEY]: { enabled: false } });
  assert.deepEqual(await shareUsage({ local, sync: forbiddenArea(), now: NOW }), { off: true });
  assert.equal((await usageSyncStatus(local)).enabled, false);
});

test('two computers share their counts through Chrome sync, each writing only its own', async () => {
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } }, { nav: mac });
  const b = computer({ [TODAY]: { 'openai|gpt-4o-mini-tts': bucket({ clips: 4, attempts: 4, micros: 30_000 }) } }, { nav: win });
  const first = await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  assert.equal(first.sent, true);
  const second = await setUsageSync({ local: b.local, sync, enabled: true, now: NOW + 1, nav: win });
  assert.equal(second.sent, true);
  assert.equal(second.taken.added, 1);
  assert.equal((await collectUsage({ local: a.local, sync, now: NOW + 2, nav: mac })).taken.added, 1);

  const fromA = await otherComputers(b.local);
  assert.equal(fromA[0].name, 'Mac');
  assert.equal(fromA[0].via, 'sync');
  assert.equal(fromA[0].days[TODAY]['kokoro|'].clips, 2);
  assert.equal((await otherComputers(a.local))[0].days[TODAY]['openai|gpt-4o-mini-tts'].micros, 30_000);
  // Nobody's own counts changed.
  assert.equal((await loadUsage(a.local)).days[TODAY]['openai|gpt-4o-mini-tts'], undefined);

  // Nothing new: nothing written.
  const writes = sync.writes();
  assert.equal((await shareUsage({ local: a.local, sync, now: NOW + 3, nav: mac })).sent, false);
  assert.equal(sync.writes(), writes);
  // New counts on A reach B with a newer copy.
  await a.local.set({ [USAGE_KEY]: usageStore({ [TODAY]: { 'kokoro|': bucket({ clips: 6, attempts: 6 }) } }) });
  // Not again within SHARE_MINUTES of the last copy; after that, the new counts go.
  const soon = await shareUsage({ local: a.local, sync, now: NOW + 60_000, nav: mac });
  assert.deepEqual([soon.sent, soon.waiting], [false, true]);
  const later = NOW + SHARE_MINUTES * 60_000 + 4;
  assert.equal((await shareUsage({ local: a.local, sync, now: later, nav: mac })).sent, true);
  assert.equal((await collectUsage({ local: b.local, sync, now: later + 1, nav: win })).taken.updated, 1);
  assert.equal((await otherComputers(b.local))[0].days[TODAY]['kokoro|'].clips, 6);

  const status = await usageSyncStatus(a.local);
  assert.deepEqual(status, { enabled: true, syncedAt: later, error: null, left: [], pendingRemoval: false });

  // Off on A: its copy leaves Chrome sync; B keeps the last one it took.
  await setUsageSync({ local: a.local, sync, enabled: false, now: NOW + 6, nav: mac });
  const id = a.local.peek(COMPUTER_KEY).id;
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}`), undefined);
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}.0`), undefined);
  assert.equal(a.local.peek(SHARE_STATE_KEY).enabled, false);
  assert.equal((await otherComputers(b.local)).length, 1);
});

test('usage never takes the room the preferences and keys need in Chrome sync', async () => {
  const { SYNC_RESERVE } = await import('../src/usage-share.js');
  // A sync area that reports the bytes it holds, nearly full of another computer's usage.
  const sync = sharedSync();
  sync.QUOTA_BYTES = SYNC_RESERVE + 4000;
  sync.getBytesInUse = async (keys) => {
    const items = await sync.get(keys);
    return Object.entries(items).reduce((sum, [key, value]) => sum + key.length + JSON.stringify(value).length, 0);
  };
  await sync.set({ [`${SYNC_PREFIX}${'e'.repeat(32)}.0`]: 'x'.repeat(3950) });
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const result = await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  assert.equal(result.error, 'full');
  assert.equal((await usageSyncStatus(a.local)).error, 'full');
  const id = a.local.peek(COMPUTER_KEY).id;
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}`), undefined, 'nothing written');
  // Room made (a retired computer's counts deleted): it goes.
  await sync.remove(`${SYNC_PREFIX}${'e'.repeat(32)}.0`);
  assert.equal((await shareUsage({ local: a.local, sync, now: NOW + 1, nav: mac })).sent, true);
  assert.equal((await usageSyncStatus(a.local)).error, null);
});

test('forgetting a computer that synced, with usage sync on, deletes its counts from Chrome sync too', async () => {
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const b = computer({}, { nav: win });
  await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  await setUsageSync({ local: b.local, sync, enabled: true, now: NOW, nav: win });
  const id = a.local.peek(COMPUTER_KEY).id;
  assert.ok(sync.peek(`${SYNC_PREFIX}${id}`));
  assert.deepEqual(await forgetComputer(b.local, id, { sync }), { forgotten: true, unsynced: true });
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}`), undefined);
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}.0`), undefined);
  assert.equal((await otherComputers(b.local)).length, 0);
});

test('a copy whose parts don\'t match its header, or that is from a newer Tellry, is left alone', async () => {
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const b = computer({}, { nav: win });
  await setUsageSync({ local: b.local, sync, enabled: true, now: NOW, nav: win });
  await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  const id = a.local.peek(COMPUTER_KEY).id;
  const header = sync.peek(`${SYNC_PREFIX}${id}`);
  await sync.set({ [`${SYNC_PREFIX}${id}.0`]: 'AAAA' });
  assert.equal((await collectUsage({ local: b.local, sync, now: NOW, nav: win })).taken.added, 0);
  await sync.set({ [`${SYNC_PREFIX}${id}.0`]: 'not base64!', [`${SYNC_PREFIX}${id}`]: { ...header, sum: 'x' } });
  assert.equal((await collectUsage({ local: b.local, sync, now: NOW, nav: win })).taken.added, 0);
  await sync.set({ [`${SYNC_PREFIX}${id}`]: { ...header, v: 2 } });
  assert.equal((await collectUsage({ local: b.local, sync, now: NOW, nav: win })).taken.added, 0);
  assert.equal((await otherComputers(b.local)).length, 0);
});

// A seeded generator, so the sizes below are the same every run.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const VOICES = ['openai|gpt-4o-mini-tts', 'elevenlabs|eleven_multilingual_v2', 'gemini|gemini-2.5-flash-preview-tts', 'kokoro|', 'piper|', 'system|', 'localServer|', 'openai|tts-1-hd'];
// A year of counts with irregular figures (which compress far worse than tidy ones): `voices` voices
// on a share `active` of the days in the kept window.
function year({ voices, active, seed = 7 }) {
  const random = seeded(seed);
  const between = (a, b) => a + Math.floor(random() * (b - a));
  const days = {};
  for (let i = 0; i < 400; i++) {
    if (random() > active) continue;
    days[dayKey(NOW - i * 86_400_000)] = Object.fromEntries(VOICES.slice(0, voices).map((voice) => {
      const clips = between(5, 400);
      const paid = /^(openai|elevenlabs|gemini)/.test(voice);
      return [voice, bucket({
        clips, failed: between(0, 3), attempts: clips + between(0, 5), chars: clips * between(100, 400), ms: clips * between(5000, 25000),
        lostMs: between(0, 3) ? 0 : between(0, 20_000), heardMs: clips * between(3000, 20_000), micros: paid ? clips * between(100, 2000) : 0,
        unpricedMs: voice === 'localServer|' ? clips * between(5000, 25_000) : 0,
      })];
    }));
  }
  return days;
}

test('counts for Chrome sync go as bytes, lengths of audio in whole seconds, and anything else is refused', () => {
  const days = { [TODAY]: { 'openai|gpt-4o-mini-tts': bucket({ clips: 3, attempts: 3, chars: 900, ms: 61_499, heardMs: 55_500, micros: 12_345_678_901 }) }, '2025-12-01': { 'kokoro|': bucket({ clips: 1 }) } };
  const back = decodeCounts(encodeCounts(days));
  assert.deepEqual(Object.keys(back).sort(), ['2025-12-01', TODAY]);
  assert.equal(back[TODAY]['openai|gpt-4o-mini-tts'].ms, 61_000);
  assert.equal(back[TODAY]['openai|gpt-4o-mini-tts'].heardMs, 56_000);
  assert.equal(back[TODAY]['openai|gpt-4o-mini-tts'].micros, 12_345_678_901, 'money stays exact');
  assert.equal(back['2025-12-01']['kokoro|'].clips, 1);
  for (const bytes of [Uint8Array.of(), Uint8Array.of(200), Uint8Array.of(1, 50, 65), Uint8Array.from([...encodeCounts(days), 0])]) {
    assert.throws(() => decodeCounts(bytes), RangeError);
  }
  // Unknown voices in well-formed bytes are dropped, as everywhere else.
  assert.deepEqual(decodeCounts(encodeCounts({ [TODAY]: { 'nope|x': bucket({ clips: 1 }) } })), { [TODAY]: {} });
});

test('a busy year of counts fits in the sync items one computer may use', async () => {
  // Three voices, on half the days, every count irregular.
  const packed = await packForSync(year({ voices: 3, active: 0.5 }));
  assert.ok(packed.text);
  assert.ok(packed.parts <= MAX_PARTS);
  assert.deepEqual(packed.left, []);
  // Two voices every day of the year, too.
  assert.deepEqual((await packForSync(year({ voices: 2, active: 1 }))).left, []);
});

test('counts too large for the sync items leave the oldest months out, and say which', async () => {
  const packed = await packForSync(year({ voices: 8, active: 1 }));
  assert.ok(packed.text, 'the newer months still go');
  assert.ok(packed.parts <= MAX_PARTS);
  assert.ok(packed.left.length > 0);
  assert.deepEqual(packed.left, [...packed.left].sort(), 'oldest first');
  assert.ok(packed.left.every((month) => month < TODAY.slice(0, 7)), 'never this month');
});

test('sync changes are recognised by their item names', () => {
  assert.equal(isUsageSyncChange({ [`${SYNC_PREFIX}abc`]: {} }), true);
  assert.equal(isUsageSyncChange({ narroPrefs: {} }), false);
});

test('nothing a usage file or synced copy holds can reach Object.prototype', async () => {
  const { local } = computer();
  const hostile = {
    format: USAGE_FILE_FORMAT,
    version: 1,
    computers: [
      { id: '__proto__', at: NOW, days: {} },
      { id: 'constructor', at: NOW, days: {} },
      { id: 'prototype', at: NOW, days: {} },
      { id: 'c'.repeat(32), at: NOW, name: 'Laptop', days: { __proto__: { polluted: [1] }, constructor: { polluted: [1] }, [TODAY]: { __proto__: [1], 'kokoro|': [2, 0, 2] } } },
    ],
  };
  // JSON keeps "__proto__" as an ordinary key, as a crafted file would.
  const text = JSON.stringify(hostile).replace('"days":{"constructor"', '"days":{"__proto__":{"polluted":[1]},"constructor"');
  const result = await mergeUsageFile(text, { local, now: NOW });
  assert.equal(result.added, 1, 'only the computer with an ordinary id');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  const [laptop] = await otherComputers(local);
  assert.deepEqual(Object.keys(laptop.days), [TODAY]);
  assert.deepEqual(Object.keys(laptop.days[TODAY]), ['kokoro|']);
  assert.equal(laptop.days[TODAY]['kokoro|'].clips, 2);
  // The same through the packed form, directly.
  const unpacked = unpackDays(JSON.parse('{"__proto__":{"polluted":[1]},"2026-12-07":{"__proto__":[1]}}'));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(unpacked), ['2026-12-07']);
});

test('a copy dated in the future never freezes a computer\'s counts; a sender\'s dates only move forward', async () => {
  const { local } = computer();
  const id = 'f'.repeat(32);
  const file = (at, clips) => JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1, computers: [{ id, at, name: 'Laptop', days: { [TODAY]: { 'kokoro|': [clips, 0, clips] } } }] });
  // Dated far ahead: set aside.
  assert.equal((await mergeUsageFile(file(9e15, 1), { local, now: NOW })).older, 1);
  assert.equal((await otherComputers(local)).length, 0);
  // An hour ahead is a clock running fast: taken.
  assert.equal((await mergeUsageFile(file(NOW + 3_600_000, 2), { local, now: NOW })).added, 1);
  // A far-future copy kept by an older Tellry gives way to the next real one.
  await local.set({ [ELSEWHERE_KEY]: { format: 1, computers: { [id]: { name: 'Laptop', at: 9e15, via: 'file', days: {} } } } });
  assert.equal((await mergeUsageFile(file(NOW + 10, 3), { local, now: NOW })).updated, 1);
  assert.equal((await otherComputers(local))[0].days[TODAY]['kokoro|'].clips, 3);
  // Two entries for one computer in a file: the newest counts, wherever it is.
  const twice = JSON.stringify({ format: USAGE_FILE_FORMAT, version: 1, computers: [{ id: 'e'.repeat(32), at: NOW + 5, days: { [TODAY]: { 'kokoro|': [9] } } }, { id: 'e'.repeat(32), at: NOW, days: {} }] });
  await mergeUsageFile(twice, { local, now: NOW });
  assert.equal((await otherComputers(local)).find((c) => c.id === 'e'.repeat(32)).days[TODAY]['kokoro|'].clips, 9);

  // A computer whose clock went back: its next copy is still dated after the last, so it's taken.
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const b = computer({}, { nav: win });
  await setUsageSync({ local: b.local, sync, enabled: true, now: NOW, nav: win });
  await setUsageSync({ local: a.local, sync, enabled: true, now: NOW + 3_600_000, nav: mac }); // an hour fast
  await collectUsage({ local: b.local, sync, now: NOW, nav: win });
  await a.local.set({ [USAGE_KEY]: usageStore({ [TODAY]: { 'kokoro|': bucket({ clips: 7, attempts: 7 }) } }) });
  assert.equal((await shareUsage({ local: a.local, sync, now: NOW + SHARE_MINUTES * 60_000 * 5, nav: mac })).sent, true); // the clock is right again, and earlier
  assert.equal((await collectUsage({ local: b.local, sync, now: NOW + 1, nav: win })).taken.updated, 1);
  assert.equal((await otherComputers(b.local))[0].days[TODAY]['kokoro|'].clips, 7);
});

test('turning usage sync off: the copy goes first; if Chrome refuses, it says so and tries again; off when it wasn\'t on touches nothing', async () => {
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  const id = a.local.peek(COMPUTER_KEY).id;
  const realRemove = sync.remove;
  sync.remove = async () => { throw new Error('MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded'); };
  await assert.rejects(setUsageSync({ local: a.local, sync, enabled: false, now: NOW, nav: mac }), /quota/);
  assert.equal((await usageSyncStatus(a.local)).pendingRemoval, true, 'owed, and the page can say so');
  assert.ok(sync.peek(`${SYNC_PREFIX}${id}`), 'still there for now');
  sync.remove = realRemove;
  // The service worker's next go deletes it, even with usage sync off.
  assert.deepEqual(await shareUsage({ local: a.local, sync, now: NOW + 1, nav: mac }), { off: true });
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}`), undefined);
  assert.equal((await usageSyncStatus(a.local)).pendingRemoval, false);
  // Off again, with nothing of this computer's in sync: Chrome sync isn't touched.
  await setUsageSync({ local: a.local, sync: forbiddenArea(), enabled: false, now: NOW + 2, nav: mac });
});

test('a copy deleted by another computer is sent again; the room check doesn\'t count the preferences and keys twice', async () => {
  const sync = sharedSync();
  const a = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const b = computer({}, { nav: win });
  await setUsageSync({ local: a.local, sync, enabled: true, now: NOW, nav: mac });
  await setUsageSync({ local: b.local, sync, enabled: true, now: NOW, nav: win });
  const id = a.local.peek(COMPUTER_KEY).id;
  await forgetComputer(b.local, id, { sync });
  assert.equal(sync.peek(`${SYNC_PREFIX}${id}`), undefined);
  assert.equal((await shareUsage({ local: a.local, sync, now: NOW + 1, nav: mac })).sent, true, 'sent again at once, though nothing changed');
  assert.ok(sync.peek(`${SYNC_PREFIX}${id}`));

  // Preferences and keys at their full 8 KB each, plus another computer: this copy still fits.
  const { SYNC_RESERVE } = await import('../src/usage-share.js');
  const roomy = sharedSync();
  const bytes = async (keys) => {
    const items = await roomy.get(keys);
    return Object.entries(items).reduce((sum, [key, value]) => sum + key.length + JSON.stringify(value).length, 0);
  };
  roomy.getBytesInUse = bytes;
  await roomy.set({ narroPrefs: 'p'.repeat(8000), narroKeys: 'k'.repeat(8000) });
  await roomy.set({ [`${SYNC_PREFIX}${'d'.repeat(32)}.0`]: 'x'.repeat(8000) });
  roomy.QUOTA_BYTES = (await bytes(null)) + SYNC_RESERVE - 16_000 + 2000; // room for this copy, once the reserve isn't counted twice
  const c = computer({ [TODAY]: { 'kokoro|': bucket({ clips: 2, attempts: 2 }) } });
  const result = await setUsageSync({ local: c.local, sync: roomy, enabled: true, now: NOW, nav: mac });
  assert.equal(result.error, null);
  assert.equal(result.sent, true);
});

test('deleting every computer\'s usage from Chrome sync leaves the rest', async () => {
  const sync = sharedSync();
  await sync.set({ narroPrefs: { v: 1 }, narroKeys: { v: 1 }, [`${SYNC_PREFIX}${'a'.repeat(32)}`]: {}, [`${SYNC_PREFIX}${'a'.repeat(32)}.0`]: 'x', [`${SYNC_PREFIX}${'b'.repeat(32)}`]: {} });
  assert.equal(await removeAllUsageFromSync({ sync }), 3);
  assert.deepEqual(Object.keys(await sync.get(null)).sort(), ['narroKeys', 'narroPrefs']);
});
