import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizeClip, exportReceipt } from '../src/export-authority.js';
import { setServerCost } from '../src/local-profiles.js';
import { quoteExport } from '../src/export-quote.js';
import { synthesize } from '../src/engines.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

async function job(engine = 'gemini', key = 'synthetic-fixture-key') {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), engine };
  let time = new Date('2026-12-31T23:59:59');
  const price = engine === 'elevenlabs' ? { per1kCharacters: 0.04 } : { perMinute: 0.009 };
  const model = settings[engine].model;
  const prices = [price];
  const table = { [engine]: { [model]: { prices } } };
  const hydrate = async () => ({ ...settings, [engine]: { ...settings[engine], apiKey: key } });
  const quote = quoteExport(settings, ['A passage.'], table, { today: time });
  const receipt = await exportReceipt(await hydrate(), quote, 'job-one');
  const deps = { getSettings: async () => settings, hydrate, priceTable: async () => table, today: () => time };
  return { settings, receipt, prices, deps, check: () => authorizeClip(receipt, deps),
    setKey: (value) => { key = value; }, midnight: () => { time = new Date('2027-01-01T00:00:00'); } };
}

test('each paid clip checks the rate in force after key access, including midnight during a lookup', async () => {
  const run = await job();
  run.prices.push({ perMinute: 0.018, from: '2027-01-01' });
  assert.deepEqual(Object.keys(await run.check()).sort(), ['engine', 'gemini', 'modelIdleMinutes']);
  const hydrate = run.deps.hydrate;
  run.deps.hydrate = async () => { run.midnight(); return hydrate(); };
  await assert.rejects(run.check, { code: 'quote-changed' });
  run.prices[1].perMinute = 0.008;
  assert.equal((await run.check()).engine, 'gemini');
  run.prices.length = 0;
  await assert.rejects(run.check, { code: 'quote-changed' });
});

test('the submitted character rate controls ElevenLabs exports', async () => {
  const run = await job('elevenlabs');
  run.prices[0].perMinute = 1;
  assert.equal((await run.check()).engine, 'elevenlabs');
  run.prices[0].per1kCharacters = 0.08;
  await assert.rejects(run.check, { code: 'quote-changed' });
});

test('a locked, removed or rotated key cannot start another clip', async () => {
  const run = await job();
  const hydrate = run.deps.hydrate;
  run.deps.hydrate = async () => { throw Object.assign(new Error('locked'), { code: 'locked' }); };
  await assert.rejects(run.check, { code: 'keys-locked' });
  run.deps.hydrate = async () => ({ ...await hydrate(), unlockId: 'another-session' });
  await assert.rejects(run.check, { code: 'key-changed' });
  run.deps.hydrate = hydrate;
  run.setKey('');
  await assert.rejects(run.check, { code: 'no-key' });
  run.setKey('different-synthetic-account');
  await assert.rejects(run.check, { code: 'key-changed' });
  assert.ok(!JSON.stringify(run.receipt).includes('synthetic'));
});

test('a key-free server can finish while a keyed server cannot silently switch account or address', async () => {
  const free = await job('localServer', '');
  assert.equal((await free.check()).localServer.apiKey, '');
  const keyed = await job('localServer');
  keyed.setKey('');
  await assert.rejects(keyed.check, { code: 'key-changed' });
  keyed.settings.localServer.baseUrl = 'https://other.invalid/';
  await assert.rejects(keyed.check, { code: 'stale-quote' });
});

test('each export provider gets at most one attempt when it refuses a request', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('Busy', { status: 429 }); });
  for (const [engine, model] of [['openai', 'gpt-realtime-2.1-mini'], ['openai', 'gpt-4o-mini-tts'],
    ['elevenlabs', 'eleven_v4'], ['localServer', 'kokoro'], ['openrouter', 'custom'], ['gemini', 'gemini-3.8-flash-tts']]) {
    const before = calls;
    const settings = { engine, [engine]: { ...DEFAULT_SETTINGS[engine], model, apiKey: 'fixture-only' } };
    await assert.rejects(synthesize(settings, 'Test', { singleAttempt: true }));
    assert.equal(calls - before, 1, model);
  }
});

test('only an endpoint marked Free gets a free export quote and keeps it until reclassified', async () => {
  const run = await job('localServer', '');
  const profile = { id: 'home', baseUrl: run.settings.localServer.baseUrl };
  run.settings.activeLocalProfile = profile.id;
  run.settings.localServerProfiles = [profile];
  assert.equal(quoteExport(run.settings, ['Sample.']).usd, null);
  setServerCost(profile, 'free');
  const free = quoteExport(run.settings, ['Sample.']);
  assert.equal(free.billing, 'none');
  const receipt = await exportReceipt(await run.deps.hydrate(), free, 'free-job');
  assert.equal((await authorizeClip(receipt, run.deps)).engine, 'localServer');
  setServerCost(profile, 'paid');
  assert.equal(quoteExport(run.settings, ['Sample.']).usd, null);
  await assert.rejects(authorizeClip(receipt, run.deps), { code: 'quote-changed' });
});

test('export authorisation respects hard and warn-only limits, cached reuse and unsettled usage', async () => {
  const run = await job();
  run.settings.budget = { monthlyLimit: 1, whenReached: 'stop' };
  const options = { ...run.deps, forSynthesis: true, checkBudget: async () => ({ allow: false }) };
  await assert.rejects(authorizeClip(run.receipt, options), { code: 'budget-reached' });
  assert.equal((await authorizeClip(run.receipt, { ...options, forSynthesis: false })).engine, 'gemini');
  options.checkBudget = async () => ({ allow: true });
  options.pendingUsage = [{ id: 'unsettled' }];
  options.countUsage = async () => ({ rejected: 'read-only' });
  await assert.rejects(authorizeClip(run.receipt, options), { code: 'budget-unavailable' });
  run.settings.budget.whenReached = 'warn';
  assert.equal((await authorizeClip(run.receipt, options)).engine, 'gemini');
  run.settings.budget.whenReached = 'stop';
  options.countUsage = async () => ({ duplicate: true });
  assert.equal((await authorizeClip(run.receipt, options)).engine, 'gemini');
});
