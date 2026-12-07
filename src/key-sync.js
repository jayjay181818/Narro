// API keys in Chrome sync: only when asked for, each time, and only as a keys file (key-export.js),
// encrypted on this computer with a passphrase before it leaves. Chrome, and Google, only ever hold
// the encrypted file; another computer takes the keys by typing the same passphrase.
//
// Nothing here is automatic. "Put keys in Chrome sync" writes one item, KEYS_SYNC_ITEM, replacing
// any there; "Take keys from Chrome sync" reads it and imports the keys as a keys file would (server
// keys go only to saved servers at the same address); "Remove" deletes it. A key changed later isn't
// sent until it's put in sync again. All of it needs preference sync on (pref-sync.js): with sync
// off, chrome.storage.sync isn't read or written.
//
// Because the encrypted file sits in Google's servers for as long as it's kept there, it needs a
// longer passphrase than a file kept on a disk (SYNC_PASSPHRASE_MIN_LENGTH): whoever gets the item
// can try passphrases against it at leisure, and only the passphrase's length and PBKDF2's 600,000
// rounds stand in the way.
//
// chrome.storage.sync, KEYS_SYNC_ITEM: { v: 1, from: 'Mac', at: 1796300000000, file: { …keys file… } }

import { exportKeys, readKeys, importKeys, KeyFileError } from './key-export.js';
import { SYNC_STATE_KEY, SYNC_LOCK } from './pref-sync.js';
import { withLock, defaultLocks } from './locks.js';

export const KEYS_SYNC_ITEM = 'narroKeys';
export const SYNC_PASSPHRASE_MIN_LENGTH = 12;
const VERSION = 1;
const DEFAULT_ITEM_QUOTA = 8192;

const prefSyncOn = async (local) => (await local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY]?.enabled === true;
const syncOff = () => new KeyFileError('sync-off', 'Turn on Chrome sync first.');

/**
 * The keys waiting in Chrome sync: { from, at, createdAt } or null for none (or sync off, when Chrome
 * sync isn't read). `newer: true` for keys put there by a newer Tellry.
 */
export async function syncedKeys({ local, sync }) {
  if (!(await prefSyncOn(local))) return null;
  const item = (await sync.get(KEYS_SYNC_ITEM))[KEYS_SYNC_ITEM];
  if (!item || typeof item !== 'object' || !Number.isInteger(item.v) || item.v < 1) return null;
  return {
    from: typeof item.from === 'string' ? item.from.slice(0, 40) : '',
    at: Number.isFinite(item.at) ? item.at : 0,
    createdAt: typeof item.file?.createdAt === 'string' ? item.file.createdAt : '',
    newer: item.v > VERSION,
  };
}

/**
 * Encrypts the API keys here with `passphrase` and puts them in Chrome sync, replacing any keys
 * there. Throws KeyFileError 'sync-off', 'weak-passphrase', 'no-keys', 'locked', 'unreadable',
 * 'too-large' (too many server keys for one sync item) or 'unavailable'.
 * @returns {Promise<{ keys: number, servers: number }>}
 */
export async function sendKeysToSync({
  local, sync, passphrase, servers = true, from = '', now = Date.now(), iterations, keys, locks = defaultLocks(),
} = {}) {
  if (!(await prefSyncOn(local))) throw syncOff();
  if (typeof passphrase !== 'string' || [...passphrase].length < SYNC_PASSPHRASE_MIN_LENGTH) {
    throw new KeyFileError('weak-passphrase', `For keys kept in Chrome sync, use a passphrase of at least ${SYNC_PASSPHRASE_MIN_LENGTH} characters.`);
  }
  const { file, counts } = await exportKeys(passphrase, { servers, now, ...(iterations ? { iterations } : {}), ...(keys ? { keys } : {}) });
  const item = { v: VERSION, from: String(from).slice(0, 40), at: now, file };
  // Chrome counts an item's bytes, not its characters (a computer's name may not be ASCII).
  if (new TextEncoder().encode(KEYS_SYNC_ITEM + JSON.stringify(item)).length > (sync.QUOTA_BYTES_PER_ITEM || DEFAULT_ITEM_QUOTA)) {
    throw new KeyFileError('too-large', 'Too many keys for Chrome sync. Leave out the servers\' keys, or use a keys file.');
  }
  // Encrypting takes a moment, and sync may have been turned off meanwhile: it's checked again, and
  // the keys written, in the same hold as turning sync off (pref-sync.js disableSync), so keys can't
  // land in Chrome sync after it was turned off and their copy deleted.
  await withLock(SYNC_LOCK, async () => {
    if (!(await prefSyncOn(local))) throw syncOff();
    try {
      await sync.set({ [KEYS_SYNC_ITEM]: item });
    } catch (error) {
      throw /quota|MAX_/i.test(error?.message ?? '')
        ? new KeyFileError('too-large', 'Chrome sync has no room for the keys. Leave out the servers\' keys, or use a keys file.')
        : new KeyFileError('unavailable', 'Chrome sync didn\'t take the keys. Try again later.');
    }
  }, locks);
  return counts;
}

/**
 * Decrypts the keys in Chrome sync with `passphrase` and imports them here (key-export.js
 * importKeys). Throws KeyFileError 'sync-off', 'none', 'newer-version', 'wrong-passphrase',
 * 'locked' or 'unreadable'. The keys stay in Chrome sync for other computers.
 */
export async function takeKeysFromSync({ local, sync, passphrase } = {}) {
  if (!(await prefSyncOn(local))) throw syncOff();
  const item = (await sync.get(KEYS_SYNC_ITEM))[KEYS_SYNC_ITEM];
  if (!item || typeof item !== 'object' || !item.file) throw new KeyFileError('none', 'There are no keys in Chrome sync.');
  if (Number.isInteger(item.v) && item.v > VERSION) {
    throw new KeyFileError('newer-version', 'These keys were put in Chrome sync by a newer version of Tellry. Update Tellry here first.');
  }
  return importKeys(await readKeys(JSON.stringify(item.file), passphrase));
}

/**
 * Deletes the keys from Chrome sync, for every computer. Keys already taken stay where they are. In
 * the same hold as sending them, so a send under way finishes first and is deleted too.
 */
export function removeKeysFromSync({ sync, locks = defaultLocks() } = {}) {
  return withLock(SYNC_LOCK, () => sync.remove(KEYS_SYNC_ITEM), locks);
}

/** Whether a chrome.storage change in the sync area is about the keys. */
export const isKeysSyncChange = (changes) => KEYS_SYNC_ITEM in changes;
