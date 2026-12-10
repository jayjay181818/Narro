// Remembers where reading stopped on each page, so pressing Play there again resumes from it.
// Only a short fingerprint of the sentence is stored unless optional metadata (for Continue
// Listening in the side panel) is passed explicitly.

export const POSITIONS_KEY = 'positions';
const STORAGE_KEY = POSITIONS_KEY;
const MAX_PAGES = 200;
const MAX_TITLE_CHARS = 200;
const MAX_URL_CHARS = 2048;
const MAX_PREVIEW_CHARS = 160;

const defaultStorage = () => globalThis.chrome?.storage?.local ?? null;
const isStorage = (value) => !!value && typeof value === 'object' && typeof value.get === 'function';
const safeHttpUrl = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, MAX_URL_CHARS);
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
};

/** The page a position belongs to: the book on Kindle, otherwise the address without its #fragment. */
export function pageKey(location, kindleBook) {
  return kindleBook ? `kindle:${kindleBook}` : `${location.origin}${location.pathname}${location.search}`;
}

/** Short, stable fingerprint of a sentence that ignores case, spacing and punctuation. */
export function fingerprint(text) {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // cyrb53: a small, fast 53-bit string hash.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Index of the saved sentence in `sentences`, or -1. Matches the fingerprint, preferring the
 * occurrence nearest the saved index; with `allowIndex`, falls back to the saved index itself.
 */
export function findPosition(sentences, saved, { allowIndex = false } = {}) {
  if (!saved) return -1;
  let best = -1;
  sentences.forEach((sentence, index) => {
    if (fingerprint(sentence.text) !== saved.sentence) return;
    if (best < 0 || Math.abs(index - saved.index) < Math.abs(best - saved.index)) best = index;
  });
  if (best >= 0) return best;
  return allowIndex && saved.index < sentences.length ? saved.index : -1;
}

async function readAll(storage) {
  return (await storage.get(STORAGE_KEY))[STORAGE_KEY] || {};
}

export async function loadPosition(storage, key) {
  return (await readAll(storage))[key] || null;
}

/**
 * Saves where reading stopped on `key`. When optional `meta` is supplied, also records
 * `{ title, url, sentenceIndex, sentenceCount, preview, updatedAt }` for Continue Listening.
 */
export async function savePosition(storage, key, sentences, index, meta = null) {
  const all = await readAll(storage);
  const now = Date.now();
  const entry = { sentence: fingerprint(sentences[index].text), index, time: now };
  if (meta && typeof meta === 'object') {
    const updatedAt = Number.isFinite(meta.updatedAt) && meta.updatedAt >= 0 ? meta.updatedAt : now;
    entry.time = updatedAt;
    entry.updatedAt = updatedAt;
    entry.sentenceIndex = Number.isInteger(meta.sentenceIndex) && meta.sentenceIndex >= 0 ? meta.sentenceIndex : index;
    const count = Number.isInteger(meta.sentenceCount) && meta.sentenceCount > 0
      ? meta.sentenceCount
      : (Array.isArray(sentences) && sentences.length > 0 ? sentences.length : null);
    if (count !== null) entry.sentenceCount = count;
    const title = typeof meta.title === 'string' ? meta.title.trim().slice(0, MAX_TITLE_CHARS) : '';
    if (title) entry.title = title;
    const url = safeHttpUrl(meta.url);
    if (url) entry.url = url;
    const preview = typeof meta.preview === 'string' ? meta.preview.replace(/\s+/g, ' ').trim().slice(0, MAX_PREVIEW_CHARS) : '';
    if (preview) entry.preview = preview;
  }
  all[key] = entry;
  // Keep the most recently read pages.
  const keys = Object.keys(all).sort((a, b) => (all[b]?.updatedAt ?? all[b]?.time ?? 0) - (all[a]?.updatedAt ?? all[a]?.time ?? 0));
  for (const old of keys.slice(MAX_PAGES)) delete all[old];
  await storage.set({ [STORAGE_KEY]: all });
}

export async function clearPosition(storage, key) {
  const all = await readAll(storage);
  if (!(key in all)) return;
  delete all[key];
  await storage.set({ [STORAGE_KEY]: all });
}

/**
 * Lists recent saved positions, newest first (at most `limit`, default 12).
 * Accepts `listRecentPositions(limit)` (using chrome.storage.local) or `listRecentPositions(storage, limit)`.
 */
export async function listRecentPositions(storageOrLimit = 12, maybeLimit = 12) {
  const hasStorage = isStorage(storageOrLimit);
  const storage = hasStorage ? storageOrLimit : defaultStorage();
  const rawLimit = hasStorage ? maybeLimit : storageOrLimit;
  const limit = rawLimit === undefined ? 12 : Math.max(0, Math.floor(Number(rawLimit) || 0));
  if (!storage || limit === 0) return [];
  const all = await readAll(storage);
  const items = [];
  for (const [key, entry] of Object.entries(all)) {
    if (!entry || typeof entry !== 'object') continue;
    const sentenceIndex = Number.isInteger(entry.sentenceIndex) && entry.sentenceIndex >= 0
      ? entry.sentenceIndex
      : (Number.isInteger(entry.index) && entry.index >= 0 ? entry.index : -1);
    if (sentenceIndex < 0) continue;
    const sentenceCount = Number.isInteger(entry.sentenceCount) && entry.sentenceCount > 0 ? entry.sentenceCount : null;
    const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : (Number.isFinite(entry.time) ? entry.time : 0);
    const url = safeHttpUrl(entry.url) || safeHttpUrl(key);
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const preview = typeof entry.preview === 'string' ? entry.preview.trim() : '';
    const progress = sentenceCount
      ? Math.min(100, Math.max(0, Math.round(((Math.min(sentenceIndex, sentenceCount - 1) + 1) / sentenceCount) * 100)))
      : null;
    items.push({ key, title, url, sentenceIndex, sentenceCount, preview, updatedAt, time: updatedAt, progress });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items.slice(0, limit);
}

/**
 * Removes a saved reading position by `key`. Returns whether an entry was removed.
 * Accepts `removePosition(key)` (using chrome.storage.local) or `removePosition(storage, key)`.
 */
export async function removePosition(storageOrKey, maybeKey) {
  const hasStorage = isStorage(storageOrKey);
  const storage = hasStorage ? storageOrKey : defaultStorage();
  const key = hasStorage ? maybeKey : storageOrKey;
  if (!storage || typeof key !== 'string' || !key) return false;
  const all = await readAll(storage);
  if (!Object.hasOwn(all, key)) return false;
  delete all[key];
  await storage.set({ [STORAGE_KEY]: all });
  return true;
}
