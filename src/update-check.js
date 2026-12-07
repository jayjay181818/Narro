// Whether a newer release of Narro is out, for a copy that doesn't update itself.
//
// Narro is mostly installed from a release zip and loaded unpacked, and an unpacked extension never
// updates. So when the popup or the settings page opens, at most once a day, Narro asks GitHub's
// public API for the latest release's version number, and the page says when it's newer than this
// copy. Nothing else asks: no timers, no alarms, nothing in the service worker.
//
// - Only a copy that wasn't installed from a store asks: a store install (its manifest has an
//   update_url) updates itself.
// - Only when the person hasn't turned it off (settings.notifyUpdates, in Shortcuts & help).
// - The request carries no key, no cookies and nothing about the person or what they read: a plain
//   GET of RELEASES.api, as any web request, so GitHub sees the computer's address.
// - What comes back is trusted for two things only, each checked: a version of the form X.Y.Z (or
//   vX.Y.Z) and a release page at RELEASES.page. Anything else is ignored.
// - A failure of any kind (offline, a rate limit, an answer that doesn't pass) is silent and counts as
//   that day's check: the time is stored before the request is made.
// - "Not now" hides the notice until a version newer than the one dismissed comes out.
//
// The state is its own item in chrome.storage.local (UPDATE_KEY), never in the settings, so it's
// never in a backup or in Chrome sync: { checkedAt, latest: { version, url } | null, dismissed }.

import { withLock } from './locks.js';

/** The one place the repository is named: where releases come from, and where people read about them. */
export const RELEASES = Object.freeze({
  // GitHub's latest release, drafts and prereleases left out. No key, so 60 requests an hour an address.
  api: 'https://api.github.com/repos/jayjay181818/Narro/releases/latest',
  // A release page must be under this.
  page: 'https://github.com/jayjay181818/Narro/releases/',
  howToUpdate: 'https://github.com/jayjay181818/Narro#updating',
});

export const UPDATE_KEY = 'updateCheck'; // chrome.storage.local
export const CHECK_EVERY = 24 * 60 * 60 * 1000;
const LOCK = 'narro-update-check';
const TIMEOUT = 10_000;

// --- Versions ---

const VERSION = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** A release tag ('v2.1.0' or '2.1.0') as [major, minor, patch], or null for anything else. */
export function parseVersion(tag) {
  const match = typeof tag === 'string' ? VERSION.exec(tag) : null;
  return match ? match.slice(1).map(Number) : null;
}

/** This copy's version (a manifest's: up to four numbers) as [major, minor, patch], or null. */
export function ownVersion(manifest) {
  const match = /^(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?(?:\.\d{1,6})?$/.exec(String(manifest?.version ?? ''));
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : null;
}

/** Below 0, 0 or above 0 as version `a` is older than, the same as or newer than `b`. Numbers, not text: 2.10.0 > 2.9.0. */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

const versionText = (version) => version.join('.');

// --- What GitHub says ---

/** A release page's address, if it's an https page under RELEASES.page on github.com (no port, user, query or fragment), else null. */
export function releasePage(address) {
  if (typeof address !== 'string' || address.length > 300) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const allowed = new URL(RELEASES.page);
  if (url.protocol !== 'https:' || url.hostname !== allowed.hostname || url.port || url.username || url.password || url.search || url.hash) return null;
  if (!url.pathname.startsWith(allowed.pathname) || url.pathname.length === allowed.pathname.length) return null;
  return url.href;
}

/**
 * The latest release in an answer from RELEASES.api: { version: 'X.Y.Z', url }, or null when it isn't
 * one Narro can use (not an object, a draft or prerelease, a tag not X.Y.Z, a page elsewhere).
 */
export function releaseFrom(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  if (answer.draft === true || answer.prerelease === true) return null;
  const version = parseVersion(answer.tag_name);
  const url = releasePage(answer.html_url);
  return version && url ? { version: versionText(version), url } : null;
}

// --- The stored state ---

/** The stored state, each part checked again (storage can hold anything): { checkedAt, latest, dismissed }. */
export function readState(raw) {
  const state = raw && typeof raw === 'object' ? raw : {};
  const checkedAt = Number.isFinite(state.checkedAt) ? state.checkedAt : 0;
  const latest = state.latest && typeof state.latest === 'object'
    ? releaseFrom({ tag_name: state.latest.version, html_url: state.latest.url }) : null;
  const dismissed = parseVersion(state.dismissed) ? state.dismissed : '';
  return { checkedAt, latest, dismissed };
}

async function loadState(storage) {
  return readState((await storage.get(UPDATE_KEY))[UPDATE_KEY]);
}

/** Whether this copy came from a store, which updates it itself. */
export const fromStore = (manifest) => typeof manifest?.update_url === 'string' && manifest.update_url !== '';

/** Whether the notice applies to this copy at all: not from a store, and not turned off. */
export const watching = ({ manifest, settings }) => !!manifest && !fromStore(manifest) && settings?.notifyUpdates !== false;

/** Whether the day's check is due at `now`: never made, made a day ago or more, or stamped in the future (the clock went back). */
export function checkDue(state, now) {
  const since = now - state.checkedAt;
  return !state.checkedAt || since < 0 || since >= CHECK_EVERY;
}

/**
 * The notice to show, or null: { latest, current, url } when the latest release known is newer than
 * this copy and newer than any version dismissed with "Not now". Decided from what's stored each time,
 * so a copy updated since the check says nothing.
 */
export function noticeFor({ state, manifest, settings }) {
  if (!watching({ manifest, settings }) || !state?.latest) return null;
  const current = ownVersion(manifest);
  const latest = parseVersion(state.latest.version);
  if (!current || !latest || compareVersions(latest, current) <= 0) return null;
  const dismissed = parseVersion(state.dismissed);
  if (dismissed && compareVersions(latest, dismissed) <= 0) return null;
  return { latest: versionText(latest), current: versionText(current), url: state.latest.url };
}

/**
 * Asks GitHub for the latest release when the day's check is due, and stores what it says. The time
 * is stored before asking, under a lock, so pages opening together ask once, and a failure, or a page
 * closed before the answer, still counts as the day's check. A failure keeps the release already known.
 * Never throws. Resolves with the state as stored afterwards (or as it was, when nothing was asked).
 */
export async function checkForUpdate({ storage, manifest, settings, fetch = globalThis.fetch, now = Date.now(), locks, timeout = TIMEOUT } = {}) {
  try {
    if (!watching({ manifest, settings })) return null;
    const due = await withLock(LOCK, async () => {
      const state = await loadState(storage);
      if (!checkDue(state, now)) return null;
      await storage.set({ [UPDATE_KEY]: { ...state, checkedAt: now } });
      return true;
    }, locks);
    if (!due) return await loadState(storage);
    const release = await askGitHub(fetch, timeout);
    if (!release) return await loadState(storage);
    return await withLock(LOCK, async () => {
      const state = await loadState(storage);
      const next = { ...state, latest: release };
      await storage.set({ [UPDATE_KEY]: next });
      return next;
    }, locks);
  } catch {
    return null;
  }
}

// The latest release, or null for any failure: a GET with no credentials and no headers of its own
// (so no preflight), given up after `timeout`.
async function askGitHub(fetch, timeout) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeout);
  try {
    const response = await fetch(RELEASES.api, { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: stop.signal });
    if (!response?.ok) return null;
    return releaseFrom(await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** "Not now": hides the notice for `version` and anything older. */
export async function dismissUpdate(storage, version, { locks } = {}) {
  if (!parseVersion(version)) return;
  await withLock(LOCK, async () => {
    const state = await loadState(storage);
    await storage.set({ [UPDATE_KEY]: { ...state, dismissed: version } });
  }, locks);
}

// --- On a page ---

/**
 * Follows the notice for a page: calls `show(notice | null)` with what's stored at once, checks if the
 * day's check is due, and calls it again whenever the state or the setting changes (in this page or
 * another). `getSettings()` gives the settings as they are now. Returns { dismiss() }.
 */
export function followUpdateNotice({ chrome, getSettings, show, now = () => Date.now(), fetch = globalThis.fetch }) {
  const storage = chrome?.storage?.local;
  let manifest = null;
  try {
    manifest = chrome.runtime.getManifest();
  } catch {} // not one of Narro's pages: nothing to check
  let shown;
  const draw = async () => {
    if (!storage || !manifest) return;
    const settings = await getSettings();
    const notice = noticeFor({ state: await loadState(storage).catch(() => readState(null)), manifest, settings });
    if (JSON.stringify(notice) === JSON.stringify(shown)) return;
    shown = notice;
    show(notice);
  };
  const check = async () => {
    if (!storage || !manifest) return;
    await checkForUpdate({ storage, manifest, settings: await getSettings(), fetch, now: now() });
    await draw();
  };
  const ready = draw().catch(() => {}).then(check).catch(() => {});
  chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (UPDATE_KEY in changes) draw().catch(() => {});
    if ('settings' in changes) {
      const was = changes.settings.oldValue?.notifyUpdates;
      const is = changes.settings.newValue?.notifyUpdates;
      // Turned on again with the page open: the day's check, if it's due.
      if (was === false && is !== false) check().catch(() => {});
      else draw().catch(() => {});
    }
  });
  return {
    ready,
    fromStore: fromStore(manifest),
    dismiss: async () => {
      if (shown) await dismissUpdate(storage, shown.latest);
    },
  };
}
