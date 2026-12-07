// Usage from other computers: each computer's counts (usage.js) shown beside this one's, so the
// usage page can say what was made and spent on every computer, not just here.
//
// Each computer only ever writes its own counts. Other computers' counts arrive whole, as a copy
// of that computer's counts at one moment, and are kept apart from this computer's (never added to
// the `usage` store, so nothing is counted twice or sent on as this computer's). A newer copy of a
// computer replaces the older one; the usage page adds them up only when it shows them. The
// spending limit (spending.js) only ever counts this computer.
//
// Copies come two ways:
//   - a usage file, downloaded on one computer and merged on another. It holds this computer's
//     counts and the other computers' it knows, so files can be passed along. Works in any browser.
//   - Chrome sync, when preference sync (pref-sync.js) is on and "Also sync usage" is chosen on this
//     computer. Each computer writes its own counts, compressed, into a few chrome.storage.sync items
//     of its own, at most every SHARE_MINUTES, and only when they changed; and reads the others'.
//     With either off, chrome.storage.sync isn't read or written for usage.
//
// Nothing about what was read travels: only what usage.js keeps (engine, model, day, counts), and a
// name for the computer, chosen here ("Mac", "Windows PC", or one typed in).
//
// Kept in chrome.storage.local:
//   COMPUTER_KEY:   { id, name }                       this computer, made the first time it's needed
//   ELSEWHERE_KEY:  { format: 1, computers: { id: { name, at, via, days } } }
//   SHARE_STATE_KEY: { enabled, sentSum, sentParts, syncedAt, error, left }
// and in chrome.storage.sync, per computer: SYNC_PREFIX + id → { v, name, at, parts, sum }, and
// SYNC_PREFIX + id + '.' + n → a part of the counts, in binary (encodeCounts: lengths of audio in
// whole seconds), gzip-compressed and base64-encoded.

import {
  loadUsage, cleanDays, emptyBucket, newRecordId, dayBefore, dayKey, KEEP_DAYS,
} from './usage.js';
import { SYNC_STATE_KEY, SYNC_ITEM } from './pref-sync.js';
import { KEYS_SYNC_ITEM } from './key-sync.js';
import { withLock, defaultLocks } from './locks.js';

export const COMPUTER_KEY = 'usageComputer';
export const ELSEWHERE_KEY = 'usageElsewhere';
export const SHARE_STATE_KEY = 'usageShare';
export const SHARE_LOCK = 'narro-usage-share';
/** The chrome.alarms name the service worker sends this computer's counts with. */
export const SHARE_ALARM = 'narro-usage-share';
/** How often, at most, this computer's counts are written to Chrome sync. */
export const SHARE_MINUTES = 15;
export const SYNC_PREFIX = 'narroUsage.';
export const USAGE_FILE_FORMAT = 'narro-usage';
export const USAGE_FILE_VERSION = 1;
const ELSEWHERE_FORMAT = 1;
const SYNC_VERSION = 1;
/** The most other computers kept; the ones heard from longest ago go first. */
export const MAX_COMPUTERS = 16;
/** chrome.storage.sync items one computer's counts may take: about 24 KB of Chrome's 100 KB. */
export const MAX_PARTS = 3;
const DEFAULT_ITEM_QUOTA = 8192;
const MAX_NAME = 40;
const MAX_FILE_CHARS = 4 * 1024 * 1024;
// What a copy may grow to once decompressed: far above a real year of counts.
const MAX_UNPACKED_BYTES = 2 * 1024 * 1024;
const COMPUTER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
// Names an object would take for its prototype: never a computer's id, so a file or synced copy
// can't reach Object.prototype through one.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const isComputerId = (id) => typeof id === 'string' && COMPUTER_ID.test(id) && !RESERVED.has(id);
// Maps keyed by what other computers send: without a prototype, so no key can reach one.
const map = () => Object.create(null);

/**
 * A bucket's counts on the wire, in this order (usage.js emptyBucket). Only ever added to at the
 * end, so an older Tellry reads what it knows and ignores the rest.
 */
export const WIRE_FIELDS = Object.freeze([
  'clips', 'failed', 'attempts', 'chars', 'ms', 'lostMs', 'estimatedMs', 'heardMs', 'micros', 'unpricedMs', 'estimatedPriceMs',
]);

export class UsageFileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UsageFileError';
    this.code = code;
  }
}

// --- This computer ---------------------------------------------------------------------------------

/** A name for this computer from what the browser says it runs on. */
export function defaultComputerName(nav = globalThis.navigator) {
  const platform = `${nav?.userAgentData?.platform ?? ''} ${nav?.platform ?? ''}`.toLowerCase();
  if (platform.includes('mac')) return 'Mac';
  if (platform.includes('win')) return 'Windows PC';
  if (platform.includes('cros') || platform.includes('chrome os')) return 'Chromebook';
  if (platform.includes('linux')) return 'Linux computer';
  return 'Computer';
}

/** A computer's name as kept: one line of text, at most MAX_NAME characters, or null. */
export function cleanName(name) {
  if (typeof name !== 'string') return null;
  const text = name.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? [...text].slice(0, MAX_NAME).join('') : null;
}

// Under SHARE_LOCK: this computer, made (and saved) the first time.
async function computerHere(local, nav) {
  const raw = (await local.get(COMPUTER_KEY))[COMPUTER_KEY];
  if (raw && isComputerId(raw.id)) {
    return { id: raw.id, name: cleanName(raw.name) ?? defaultComputerName(nav) };
  }
  const computer = { id: newRecordId(), name: defaultComputerName(nav) };
  await local.set({ [COMPUTER_KEY]: computer });
  return computer;
}

/** This computer: { id, name }. Made the first time it's asked for, under the lock, so only once. */
export function thisComputer(local, { locks = defaultLocks(), nav } = {}) {
  return withLock(SHARE_LOCK, () => computerHere(local, nav), locks);
}

/** Names this computer, as other computers will show it. */
export async function renameComputer(local, name, { locks = defaultLocks(), nav } = {}) {
  const clean = cleanName(name);
  if (!clean) throw new RangeError('Give this computer a name.');
  return withLock(SHARE_LOCK, async () => {
    const computer = { ...(await computerHere(local, nav)), name: clean };
    await local.set({ [COMPUTER_KEY]: computer });
    return computer;
  }, locks);
}

// --- Counts on the wire --------------------------------------------------------------------------

/** Daily counts in the compact form a usage file carries: each bucket as WIRE_FIELDS, trailing zeros left off. */
export function packDays(days) {
  const out = {};
  for (const day of Object.keys(days).sort()) {
    for (const [key, bucket] of Object.entries(days[day])) {
      const values = WIRE_FIELDS.map((field) => bucket[field] || 0);
      while (values.length && values[values.length - 1] === 0) values.pop();
      if (!values.length) continue;
      (out[day] ??= {})[key] = values;
    }
  }
  return out;
}

/** Packed counts read back, checked as this computer's own are (usage.js cleanDays). */
export function unpackDays(packed) {
  const raw = map();
  if (!packed || typeof packed !== 'object' || Array.isArray(packed)) return {};
  for (const [day, buckets] of Object.entries(packed)) {
    if (!DAY_KEY.test(day) || !buckets || typeof buckets !== 'object' || Array.isArray(buckets)) continue;
    for (const [key, values] of Object.entries(buckets)) {
      if (!Array.isArray(values)) continue;
      (raw[day] ??= map())[key] = Object.fromEntries(WIRE_FIELDS.map((field, i) => [field, values[i]]));
    }
  }
  return cleanDays(raw);
}

// The days kept: within usage.js's window ending today, and none from after tomorrow.
function withinWindow(days, now) {
  const oldest = dayBefore(now, KEEP_DAYS);
  const latest = dayKey(now + 86_400_000);
  return Object.fromEntries(Object.entries(days).filter(([day]) => day >= oldest && day <= latest));
}

// --- Other computers ---------------------------------------------------------------------------------

const cleanAt = (at) => (Number.isFinite(at) && at > 0 ? Math.round(at) : 0);
// How far ahead of this computer's clock another computer's copy may be dated (clocks differ a little).
const DAY_AHEAD = 86_400_000;

/** The other computers' counts as stored, checked: { format, computers: { id: { name, at, via, days } } }. */
export function readElsewhere(raw) {
  const out = { format: ELSEWHERE_FORMAT, computers: map() };
  const computers = raw?.computers;
  if (!computers || typeof computers !== 'object' || Array.isArray(computers)) return out;
  for (const [id, computer] of Object.entries(computers)) {
    if (!isComputerId(id) || !computer || typeof computer !== 'object') continue;
    out.computers[id] = {
      name: cleanName(computer.name) ?? 'Another computer',
      at: cleanAt(computer.at),
      via: computer.via === 'sync' ? 'sync' : 'file',
      days: cleanDays(computer.days),
    };
  }
  return out;
}

/** The other computers, newest copy first: [{ id, name, at, via, days }]. Never this computer. */
export async function otherComputers(local) {
  const { [ELSEWHERE_KEY]: raw, [COMPUTER_KEY]: here } = await local.get([ELSEWHERE_KEY, COMPUTER_KEY]);
  return Object.entries(readElsewhere(raw).computers)
    .filter(([id]) => id !== here?.id)
    .map(([id, computer]) => ({ id, ...computer }))
    .sort((a, b) => b.at - a.at);
}

/**
 * Counts of this computer and others added up, as one store the usage page can show (usage-view.js):
 * `here` is this computer's store (usage.js loadUsage), `computers` from otherComputers.
 */
export function combineUsage(here, computers) {
  const days = structuredClone(here.days);
  for (const computer of computers) {
    for (const [day, buckets] of Object.entries(computer.days)) {
      days[day] ??= {};
      for (const [key, bucket] of Object.entries(buckets)) {
        const into = (days[day][key] ??= emptyBucket());
        for (const [field, value] of Object.entries(bucket)) if (typeof value === 'number') into[field] = (into[field] || 0) + value;
      }
    }
  }
  return { ...here, days };
}

// Under SHARE_LOCK: takes other computers' copies, each only if newer than the one kept.
async function takeCopies(local, incoming, { via, now, own }) {
  const store = readElsewhere((await local.get(ELSEWHERE_KEY))[ELSEWHERE_KEY]);
  const result = { added: 0, updated: 0, older: 0, own: 0 };
  for (const copy of incoming) {
    if (copy.id === own) {
      result.own++;
      continue;
    }
    // A copy dated more than a day ahead of this computer's clock is set aside: kept, it would make
    // every real copy after it look older, and freeze that computer's counts here.
    if (copy.at > now + DAY_AHEAD) {
      result.older++;
      continue;
    }
    const kept = store.computers[copy.id];
    if (kept && kept.at >= copy.at && kept.at <= now + DAY_AHEAD) {
      result.older++;
      continue;
    }
    store.computers[copy.id] = {
      name: cleanName(copy.name) ?? kept?.name ?? 'Another computer', at: copy.at, via, days: withinWindow(copy.days, now),
    };
    result[kept ? 'updated' : 'added']++;
  }
  delete store.computers[own];
  const ids = Object.keys(store.computers).sort((a, b) => store.computers[b].at - store.computers[a].at);
  for (const id of ids.slice(MAX_COMPUTERS)) delete store.computers[id];
  if (result.added || result.updated) await local.set({ [ELSEWHERE_KEY]: store });
  return result;
}

/**
 * Forgets one other computer's counts here: { forgotten, unsynced }. With `sync` given and usage
 * sync on here, its counts are deleted from Chrome sync too (`unsynced`), so a computer no longer
 * used stops taking room there. One that still syncs comes back with its next copy.
 */
export function forgetComputer(local, id, { sync = null, locks = defaultLocks() } = {}) {
  return withLock(SHARE_LOCK, async () => {
    const store = readElsewhere((await local.get(ELSEWHERE_KEY))[ELSEWHERE_KEY]);
    if (!Object.hasOwn(store.computers, id)) return { forgotten: false, unsynced: false };
    delete store.computers[id];
    await local.set({ [ELSEWHERE_KEY]: store });
    let unsynced = false;
    if (sync && (await readShareState(local)).enabled && (await prefSyncOn(local))) {
      unsynced = await Promise.resolve(sync.remove(itemKeys(id))).then(() => true, () => false);
    }
    return { forgotten: true, unsynced };
  }, locks);
}

// --- Usage files -----------------------------------------------------------------------------------

/**
 * A usage file: this computer's counts as of `now`, and every other computer's last copy, so a file
 * can be passed on. { file, counts: { computers } }.
 */
export function usageFile({ local, now = Date.now(), locks = defaultLocks(), nav } = {}) {
  return withLock(SHARE_LOCK, async () => {
    const me = await computerHere(local, nav);
    const usage = await loadUsage(local);
    const others = await otherComputers(local);
    const computers = [
      { id: me.id, name: me.name, at: now, days: packDays(withinWindow(usage.days, now)) },
      ...others.map(({ id, name, at, days }) => ({ id, name, at, days: packDays(days) })),
    ];
    const file = { format: USAGE_FILE_FORMAT, version: USAGE_FILE_VERSION, exportedAt: new Date(now).toISOString(), computers };
    return { file, counts: { computers: computers.length } };
  }, locks);
}

/** A file name for usage, such as tellry-usage-2026-12-07.json (local date). */
export const usageFileName = (now = Date.now()) => `tellry-usage-${dayKey(now)}.json`;

/**
 * Reads a usage file, changing nothing: [{ id, name, at, days }]. Throws UsageFileError 'not-usage'
 * or 'newer-version'.
 */
export function readUsageFile(text) {
  const notUsage = () => new UsageFileError('not-usage', "This file isn't a Tellry usage file.");
  if (typeof text !== 'string' || text.length > MAX_FILE_CHARS) throw notUsage();
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw notUsage();
  }
  if (!raw || typeof raw !== 'object' || raw.format !== USAGE_FILE_FORMAT || !Number.isInteger(raw.version) || raw.version < 1) throw notUsage();
  if (raw.version > USAGE_FILE_VERSION) throw new UsageFileError('newer-version', 'This usage file was made by a newer version of Tellry. Update Tellry, then merge it.');
  if (!Array.isArray(raw.computers)) throw notUsage();
  const computers = [];
  for (const computer of raw.computers.slice(0, MAX_COMPUTERS + 1)) {
    if (!computer || typeof computer !== 'object' || !isComputerId(computer.id)) continue;
    const at = cleanAt(computer.at);
    if (!at) continue;
    const same = computers.findIndex((c) => c.id === computer.id);
    if (same >= 0 && computers[same].at >= at) continue; // the same computer twice: the newest copy counts
    const entry = { id: computer.id, name: cleanName(computer.name), at, days: unpackDays(computer.days) };
    if (same >= 0) computers[same] = entry;
    else computers.push(entry);
  }
  return computers;
}

/**
 * Merges a usage file's other computers into the ones kept here: each newer copy replaces the older
 * one. This computer's own counts in the file (one it made) are left out.
 * @returns {Promise<{ added: number, updated: number, older: number, own: number }>}
 */
export async function mergeUsageFile(text, { local, now = Date.now(), locks = defaultLocks(), nav } = {}) {
  const computers = readUsageFile(text);
  return withLock(SHARE_LOCK, async () => {
    const me = await computerHere(local, nav);
    return takeCopies(local, computers, { via: 'file', now, own: me.id });
  }, locks);
}

// --- Chrome sync -------------------------------------------------------------------------------------

function cleanShareState(raw) {
  const state = { enabled: false, sentSum: null, sentParts: 0, sentAt: 0, syncedAt: 0, error: null, left: [], pendingRemoval: false };
  if (!raw || typeof raw !== 'object') return state;
  state.enabled = raw.enabled === true;
  // Usage sync was turned off but Chrome refused to delete this computer's copy: tried again later.
  state.pendingRemoval = !state.enabled && raw.pendingRemoval === true;
  if (Number.isFinite(raw.sentAt)) state.sentAt = raw.sentAt;
  if (typeof raw.sentSum === 'string') state.sentSum = raw.sentSum;
  if (Number.isInteger(raw.sentParts) && raw.sentParts > 0 && raw.sentParts <= MAX_PARTS) state.sentParts = raw.sentParts;
  if (Number.isFinite(raw.syncedAt)) state.syncedAt = raw.syncedAt;
  if (['quota', 'full', 'unavailable'].includes(raw.error)) state.error = raw.error;
  if (Array.isArray(raw.left)) state.left = raw.left.filter((month) => typeof month === 'string' && /^\d{4}-\d{2}$/.test(month));
  return state;
}

const readShareState = async (local) => cleanShareState((await local.get(SHARE_STATE_KEY))[SHARE_STATE_KEY]);
const prefSyncOn = async (local) => (await local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY]?.enabled === true;

/**
 * Whether this computer's usage syncs (preference sync on, and usage chosen), when its counts were
 * last sent, and any problem: `error` 'quota' (Chrome refused them), 'full' (Chrome sync has no room
 * left for them beside the other computers', the preferences and the keys) or 'unavailable'; `left` lists
 * the months left out because the counts were too large ('YYYY-MM', oldest first).
 */
export async function usageSyncStatus(local) {
  const state = await readShareState(local);
  const on = state.enabled && (await prefSyncOn(local));
  return {
    enabled: on, syncedAt: on ? state.syncedAt : 0, error: on ? state.error : null, left: on ? state.left : [],
    // This computer's copy is still in Chrome sync, after usage sync was turned off: Tellry tries again.
    pendingRemoval: state.pendingRemoval,
  };
}

const headerKey = (id) => `${SYNC_PREFIX}${id}`;
const partKey = (id, i) => `${SYNC_PREFIX}${id}.${i}`;
/** Every sync item a computer's counts may use. */
const itemKeys = (id) => [headerKey(id), ...Array.from({ length: MAX_PARTS }, (_, i) => partKey(id, i))];
/** chrome.storage.sync.QUOTA_BYTES, for when the area doesn't say. */
const DEFAULT_TOTAL_QUOTA = 102_400;
/**
 * Room in Chrome sync that usage never takes, so the preferences (one 8 KB item) and keys put there
 * (another) always fit, however many computers share their usage.
 */
export const SYNC_RESERVE = 2 * DEFAULT_ITEM_QUOTA + 1024;
const itemBytes = (items) => Object.entries(items).reduce((sum, [key, value]) => sum + key.length + JSON.stringify(value).length, 0);

// FNV-1a: to tell a part read alongside another computer's newer header, not a security check
// (everything read is checked anyway).
function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function fromBase64(text) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new TypeError('Not base64.');
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Stops reading at MAX_UNPACKED_BYTES, so a hostile copy can't fill the memory.
async function gunzip(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_UNPACKED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new RangeError('Too large.');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all;
}

// --- Counts in binary, for Chrome sync, where space is short ---
//
// [count of voice keys] then each key [UTF-8 length][bytes]; [count of days] then each day
// [days after the one before (the first: days since 1 January 2000)][count of buckets] and each
// bucket [key index][which WIRE_FIELDS are set, as bits][each set field's value]. Every number is an
// unsigned LEB128 varint; lengths of audio (ms and the fields ending in Ms) are in whole seconds.

const TIME_FIELDS = new Set(WIRE_FIELDS.filter((field) => field === 'ms' || field.endsWith('Ms')));
const EPOCH = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;
const MAX_KEYS = 512;
const MAX_DAYS = 1000;
const MAX_VALUE = Number.MAX_SAFE_INTEGER;

const dayNumber = (day) => Math.round((Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) - EPOCH) / DAY_MS);
const dayOfNumber = (n) => new Date(EPOCH + n * DAY_MS).toISOString().slice(0, 10);

function writer() {
  const bytes = [];
  const uint = (value) => {
    let n = Math.max(0, Math.min(MAX_VALUE, Math.round(value) || 0));
    while (n >= 128) {
      bytes.push((n % 128) | 128);
      n = Math.floor(n / 128);
    }
    bytes.push(n);
  };
  return { uint, raw: (data) => bytes.push(...data), done: () => Uint8Array.from(bytes) };
}

function reader(bytes) {
  let at = 0;
  const uint = (max = MAX_VALUE) => {
    let n = 0;
    let scale = 1;
    for (;;) {
      if (at >= bytes.length || scale > 2 ** 56) throw new RangeError('Cut short.');
      const byte = bytes[at++];
      n += (byte & 127) * scale;
      if (byte < 128) break;
      scale *= 128;
    }
    if (n > max) throw new RangeError('Out of range.');
    return n;
  };
  const raw = (length) => {
    if (at + length > bytes.length) throw new RangeError('Cut short.');
    const out = bytes.subarray(at, at + length);
    at += length;
    return out;
  };
  return { uint, raw, end: () => at === bytes.length };
}

/** Daily counts as bytes (above). */
export function encodeCounts(days) {
  const keys = [...new Set(Object.values(days).flatMap((buckets) => Object.keys(buckets)))].sort();
  const index = new Map(keys.map((key, i) => [key, i]));
  const out = writer();
  out.uint(keys.length);
  for (const key of keys) {
    const bytes = new TextEncoder().encode(key);
    out.uint(bytes.length);
    out.raw(bytes);
  }
  const sorted = Object.keys(days).filter((day) => Object.keys(days[day]).length).sort();
  out.uint(sorted.length);
  let previous = 0;
  for (const day of sorted) {
    const n = dayNumber(day);
    out.uint(n - previous);
    previous = n;
    const buckets = Object.entries(days[day]);
    out.uint(buckets.length);
    for (const [key, bucket] of buckets) {
      out.uint(index.get(key));
      const values = WIRE_FIELDS.map((field) => (TIME_FIELDS.has(field) ? Math.round((bucket[field] || 0) / 1000) : bucket[field] || 0));
      out.uint(values.reduce((mask, value, i) => (value ? mask | (1 << i) : mask), 0));
      for (const value of values) if (value) out.uint(value);
    }
  }
  return out.done();
}

/** Bytes from encodeCounts read back, checked (usage.js cleanDays). Throws RangeError for bytes that aren't counts. */
export function decodeCounts(bytes) {
  const input = reader(bytes);
  const keyCount = input.uint(MAX_KEYS);
  const keys = [];
  for (let i = 0; i < keyCount; i++) keys.push(new TextDecoder().decode(input.raw(input.uint(256))));
  const dayCount = input.uint(MAX_DAYS);
  const raw = map();
  let n = 0;
  for (let d = 0; d < dayCount; d++) {
    n += input.uint(MAX_DAYS * 100);
    const day = dayOfNumber(n);
    const bucketCount = input.uint(keyCount);
    for (let b = 0; b < bucketCount; b++) {
      const key = keys[input.uint(keyCount - 1)];
      const mask = input.uint(2 ** 31 - 1);
      const bucket = {};
      WIRE_FIELDS.forEach((field, i) => {
        if (!(mask & (1 << i))) return;
        const value = input.uint();
        bucket[field] = TIME_FIELDS.has(field) ? value * 1000 : value;
      });
      // Fields a newer Tellry added are skipped: their values are still read, so the rest lines up.
      for (let i = WIRE_FIELDS.length; i < 31; i++) if (mask & (1 << i)) input.uint();
      (raw[day] ??= map())[key] = bucket;
    }
  }
  if (!input.end()) throw new RangeError('Trailing bytes.');
  return cleanDays(raw);
}

/**
 * This computer's counts as sync items' text: { text, partChars, parts, left }, the oldest months
 * left out until it fits in MAX_PARTS items (`left`), or text null if even one month doesn't.
 */
export async function packForSync(days, { quota = DEFAULT_ITEM_QUOTA, id = 'x'.repeat(64) } = {}) {
  // Room in an item for its text: the quota less the item's name and the quotes around the text.
  const partChars = quota - partKey(id, MAX_PARTS).length - 8;
  let kept = days;
  const left = [];
  for (;;) {
    const text = toBase64(await gzip(encodeCounts(kept)));
    const parts = Math.max(1, Math.ceil(text.length / partChars));
    if (parts <= MAX_PARTS) return { text, partChars, parts, left };
    const months = [...new Set(Object.keys(kept).map((day) => day.slice(0, 7)))].sort();
    if (months.length <= 1) return { text: null, partChars, parts: 0, left: [...left, ...months] };
    left.push(months[0]);
    kept = Object.fromEntries(Object.entries(kept).filter(([day]) => !day.startsWith(months[0])));
  }
}

const quotaOf = (sync) => sync.QUOTA_BYTES_PER_ITEM || DEFAULT_ITEM_QUOTA;

async function saveShareState(local, state, previous) {
  if (JSON.stringify(state) === JSON.stringify(previous)) return;
  await local.set({ [SHARE_STATE_KEY]: state });
}

// Under SHARE_LOCK: writes this computer's counts, if they changed since they were last sent.
async function send(local, sync, now, nav) {
  const previous = await readShareState(local);
  const state = { ...previous };
  const me = await computerHere(local, nav);
  const usage = await loadUsage(local);
  const packed = await packForSync(withinWindow(usage.days, now), { quota: quotaOf(sync), id: me.id });
  state.left = packed.left;
  if (!packed.text) {
    state.error = 'quota';
    await saveShareState(local, state, previous);
    return { sent: false, error: state.error };
  }
  const sum = `${fingerprint(packed.text)}:${packed.parts}:${me.name}`;
  // Nothing new since the last copy, and it's still there (another computer may have forgotten this
  // one, deleting it from Chrome sync): nothing to send.
  if (sum === previous.sentSum && !previous.error && (await sync.get(headerKey(me.id)))[headerKey(me.id)]) {
    await saveShareState(local, state, previous);
    return { sent: false, error: null };
  }
  // At most one copy every SHARE_MINUTES, however often the service worker starts; the first copy, a
  // copy that failed, and one that went missing go at once.
  const missing = !(await sync.get(headerKey(me.id)))[headerKey(me.id)];
  if (previous.sentSum && !previous.error && !missing && now < previous.syncedAt + SHARE_MINUTES * 60_000) {
    await saveShareState(local, state, previous);
    return { sent: false, error: null, waiting: true };
  }
  // A copy's date only moves forward, so other computers take it even if this clock went back.
  const at = Math.max(now, previous.sentAt + 1);
  const items = {
    [headerKey(me.id)]: { v: SYNC_VERSION, name: me.name, at, parts: packed.parts, sum: fingerprint(packed.text) },
  };
  for (let i = 0; i < packed.parts; i++) items[partKey(me.id, i)] = packed.text.slice(i * packed.partChars, (i + 1) * packed.partChars);
  // Chrome sync's total is shared by every computer's usage, the preferences and any keys: this
  // computer's counts go only if SYNC_RESERVE, the most the preferences and keys can take, still
  // fits beside them (counting what the preferences and keys take now within it, not twice).
  if (typeof sync.getBytesInUse === 'function') {
    try {
      const [used, ours, reserved] = await Promise.all([
        sync.getBytesInUse(null), sync.getBytesInUse(itemKeys(me.id)), sync.getBytesInUse([SYNC_ITEM, KEYS_SYNC_ITEM]),
      ]);
      if (used - ours - reserved + itemBytes(items) > (sync.QUOTA_BYTES || DEFAULT_TOTAL_QUOTA) - SYNC_RESERVE) {
        state.error = 'full';
        await saveShareState(local, state, previous);
        return { sent: false, error: state.error };
      }
    } catch {
      // Can't tell: Chrome refuses a write that doesn't fit anyway.
    }
  }
  try {
    await sync.set(items);
  } catch (error) {
    state.error = /quota|MAX_/i.test(error?.message ?? '') ? 'quota' : 'unavailable';
    await saveShareState(local, state, previous);
    return { sent: false, error: state.error };
  }
  // Parts a larger copy used before and this one doesn't.
  const stale = [];
  for (let i = packed.parts; i < MAX_PARTS; i++) stale.push(partKey(me.id, i));
  await Promise.resolve(sync.remove(stale)).catch(() => {});
  Object.assign(state, { sentSum: sum, sentParts: packed.parts, sentAt: at, syncedAt: now, error: null });
  await saveShareState(local, state, previous);
  return { sent: true, error: null };
}

// Under SHARE_LOCK: reads every other computer's copy from Chrome sync and keeps the newer ones.
async function receive(local, sync, now, nav) {
  const me = await computerHere(local, nav);
  const all = await sync.get(null);
  const incoming = [];
  for (const [key, header] of Object.entries(all)) {
    if (!key.startsWith(SYNC_PREFIX)) continue;
    const id = key.slice(SYNC_PREFIX.length);
    // Part items have a dot after the id, which no id has, so only headers get here.
    if (!isComputerId(id) || id === me.id) continue;
    if (!header || typeof header !== 'object' || header.v !== SYNC_VERSION) continue; // a newer Tellry's: left alone
    if (!Number.isInteger(header.parts) || header.parts < 1 || header.parts > MAX_PARTS || !cleanAt(header.at)) continue;
    let text = '';
    for (let i = 0; i < header.parts && text !== null; i++) {
      const part = all[partKey(id, i)];
      text = typeof part === 'string' ? text + part : null;
    }
    // A part still on its way: the copy is read again when it arrives.
    if (!text || fingerprint(text) !== header.sum) continue;
    let days;
    try {
      days = decodeCounts(await gunzip(fromBase64(text)));
    } catch {
      continue;
    }
    incoming.push({ id, name: cleanName(header.name), at: cleanAt(header.at), days });
  }
  return takeCopies(local, incoming, { via: 'sync', now, own: me.id });
}

/**
 * Sends this computer's counts to Chrome sync if they changed, and takes the other computers' newer
 * copies, if usage sync is on; otherwise returns { off: true } without touching chrome.storage.sync.
 */
export function shareUsage({ local, sync, now = Date.now(), locks = defaultLocks(), nav } = {}) {
  return withLock(SHARE_LOCK, async () => {
    const state = await readShareState(local);
    if (state.pendingRemoval) {
      await removeOwn(local, sync, state, nav).catch(() => {});
      return { off: true };
    }
    if (!state.enabled || !(await prefSyncOn(local))) return { off: true };
    const sent = await send(local, sync, now, nav);
    let taken = null;
    try {
      taken = await receive(local, sync, now, nav);
    } catch {
      // Read again with the next change or the next time.
    }
    return { ...sent, taken };
  }, locks);
}

/** Takes the other computers' newer copies from Chrome sync, if usage sync is on (for a change Chrome reports). */
export function collectUsage({ local, sync, now = Date.now(), locks = defaultLocks(), nav } = {}) {
  return withLock(SHARE_LOCK, async () => {
    const state = await readShareState(local);
    if (!state.enabled || !(await prefSyncOn(local))) return { off: true };
    return { taken: await receive(local, sync, now, nav) };
  }, locks);
}

// Under SHARE_LOCK: deletes this computer's copy from Chrome sync, then notes usage sync off. If
// Chrome refuses, the removal is owed (`pendingRemoval`): the service worker tries again, and the
// page says so, rather than saying it's gone.
async function removeOwn(local, sync, previous, nav) {
  const { id } = await computerHere(local, nav);
  try {
    await sync.remove(itemKeys(id));
  } catch (error) {
    await saveShareState(local, { ...cleanShareState(null), pendingRemoval: true, error: 'unavailable' }, previous);
    throw error;
  }
  await saveShareState(local, cleanShareState(null), previous);
}

/**
 * Turns usage sync on or off on this computer. On needs preference sync on (pref-sync.js), and
 * sends this computer's counts and takes the others' at once. Off removes this computer's counts
 * from Chrome sync (the other computers keep the last copy they took, until forgotten there), and
 * throws if Chrome refuses: the removal is then tried again later (`pendingRemoval`). Off when usage
 * sync wasn't on touches nothing.
 */
export async function setUsageSync({ local, sync, enabled, now = Date.now(), locks = defaultLocks(), nav } = {}) {
  if (enabled) {
    const started = await withLock(SHARE_LOCK, async () => {
      // Checked in the hold: sync turned off in another tab meanwhile means usage stays off.
      if (!(await prefSyncOn(local))) return false;
      const previous = await readShareState(local);
      await saveShareState(local, { ...previous, enabled: true, pendingRemoval: false, sentSum: null }, previous);
      return true;
    }, locks);
    if (!started) throw new Error('Turn on Chrome sync first.');
    return shareUsage({ local, sync, now, locks, nav });
  }
  await withLock(SHARE_LOCK, async () => {
    const previous = await readShareState(local);
    if (!previous.enabled && !previous.pendingRemoval) return; // nothing of this computer's in sync
    await removeOwn(local, sync, previous, nav);
  }, locks);
  return { off: true };
}

/**
 * Deletes every computer's usage from Chrome sync (turning sync off with its synced copy deleted).
 * Each computer still keeps the copies it took, until forgotten there.
 */
export function removeAllUsageFromSync({ sync, locks = defaultLocks() } = {}) {
  return withLock(SHARE_LOCK, async () => {
    const keys = Object.keys(await sync.get(null)).filter((key) => key.startsWith(SYNC_PREFIX));
    if (keys.length) await sync.remove(keys);
    return keys.length;
  }, locks);
}

/** Whether a chrome.storage change in the sync area holds another computer's usage. */
export const isUsageSyncChange = (changes) => Object.keys(changes).some((key) => key.startsWith(SYNC_PREFIX));
