import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  syncedKeys, sendKeysToSync, takeKeysFromSync, removeKeysFromSync, isKeysSyncChange, KEYS_SYNC_ITEM, SYNC_PASSPHRASE_MIN_LENGTH,
} from '../src/key-sync.js';
import { KeyFileError } from '../src/key-export.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { SYNC_STATE_KEY } from '../src/pref-sync.js';
import { vaultEnv } from './vault-env.js';
import { forbiddenArea } from './helpers/fake-storage.js';

// Keys put in Chrome sync on one computer and taken on another: always encrypted with a passphrase
// first, only when asked, and only while preference sync is on.
const env = vaultEnv();
const KEY = 'CANARY-SECRET-sk-live-1234';
const PASS = 'a long sync passphrase';
const FAST = { iterations: 1_000 };
const NOW = new Date(2026, 11, 7, 12).getTime();
const settings = () => structuredClone(DEFAULT_SETTINGS);
const syncOn = () => env.local.set({ [SYNC_STATE_KEY]: { enabled: true } });
const deps = () => ({ local: env.local, sync: env.sync });
const code = (expected) => (error) => error instanceof KeyFileError && error.code === expected;

test('keys go to Chrome sync encrypted, and another computer takes them with the passphrase', async () => {
  await env.reset(settings(), { keys: { openai: KEY, gemini: `${KEY}-g` } });
  await syncOn();
  const counts = await sendKeysToSync({ ...deps(), passphrase: PASS, from: 'Mac', now: NOW, ...FAST });
  assert.deepEqual(counts, { keys: 2, servers: 0 });
  const item = env.sync.data.get(KEYS_SYNC_ITEM);
  assert.ok(!JSON.stringify(item).includes('CANARY'), 'no key is readable in Chrome sync');
  assert.equal(item.file.format, 'narro-keys');
  assert.deepEqual(await syncedKeys(deps()), { from: 'Mac', at: NOW, createdAt: item.file.createdAt, newer: false });

  // Another computer: no keys, sync on, the same synced item.
  await env.reset(settings());
  await syncOn();
  await env.sync.set({ [KEYS_SYNC_ITEM]: item });
  await assert.rejects(takeKeysFromSync({ ...deps(), passphrase: 'not the passphrase' }), code('wrong-passphrase'));
  assert.ok(!(await env.vault().get('openai')), 'a wrong passphrase changes nothing');
  const result = await takeKeysFromSync({ ...deps(), passphrase: PASS });
  assert.equal(result.keys, 2);
  assert.equal(await env.vault().get('openai'), KEY);
  assert.equal(await env.vault().get('gemini'), `${KEY}-g`);
  assert.ok(env.sync.data.get(KEYS_SYNC_ITEM), 'the keys stay in sync for other computers');

  await removeKeysFromSync(deps());
  assert.equal(await syncedKeys(deps()), null);
  await assert.rejects(takeKeysFromSync({ ...deps(), passphrase: PASS }), code('none'));
});

test('with preference sync off, Chrome sync is never read or written for keys', async () => {
  await env.reset(settings(), { keys: { openai: KEY } });
  const off = { local: env.local, sync: forbiddenArea() };
  assert.equal(await syncedKeys(off), null);
  await assert.rejects(sendKeysToSync({ ...off, passphrase: PASS, ...FAST }), code('sync-off'));
  await assert.rejects(takeKeysFromSync({ ...off, passphrase: PASS }), code('sync-off'));
});

test('a passphrase shorter than a synced copy needs is refused before anything is encrypted or sent', async () => {
  await env.reset(settings(), { keys: { openai: KEY } });
  await syncOn();
  const short = 'x'.repeat(SYNC_PASSPHRASE_MIN_LENGTH - 1);
  await assert.rejects(sendKeysToSync({ ...deps(), passphrase: short, ...FAST }), code('weak-passphrase'));
  assert.equal(env.sync.data.get(KEYS_SYNC_ITEM), undefined);
  // Nothing to send.
  await env.reset(settings());
  await syncOn();
  await assert.rejects(sendKeysToSync({ ...deps(), passphrase: PASS, ...FAST }), code('no-keys'));
});

test('keys too large for one sync item, or put there by a newer Tellry, are refused', async () => {
  await env.reset(settings(), { keys: { openai: 'k'.repeat(8000) } });
  await syncOn();
  await assert.rejects(sendKeysToSync({ ...deps(), passphrase: PASS, ...FAST }), code('too-large'));
  assert.equal(env.sync.data.get(KEYS_SYNC_ITEM), undefined);
  await env.sync.set({ [KEYS_SYNC_ITEM]: { v: 2, from: 'Future', at: NOW, file: { format: 'narro-keys' } } });
  assert.equal((await syncedKeys(deps())).newer, true);
  await assert.rejects(takeKeysFromSync({ ...deps(), passphrase: PASS }), code('newer-version'));
  assert.equal(isKeysSyncChange({ [KEYS_SYNC_ITEM]: {} }), true);
  assert.equal(isKeysSyncChange({ narroPrefs: {} }), false);
});
