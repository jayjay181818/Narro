// Whether a newer release of Tellry is out, for a copy that doesn't update itself.
//
// Tellry is mostly installed from a release zip and loaded unpacked, and an unpacked extension never
// updates. So when the popup or the settings page opens, at most once a day, Tellry asks GitHub's
// public API for the latest release, and the page says when it's newer than this copy. Nothing else
// asks: no timers, no alarms, nothing in the service worker.
//
// - Only a copy that wasn't installed from a store asks: a store install (its manifest has an
//   update_url) updates itself.
// - Only when the person hasn't turned it off (settings.notifyUpdates, in Shortcuts & help), read
//   again just before asking. **Check now**, in the same place, asks at once whatever the switch says.
// - Never on the day a version first opens. A new install or an update starts its day then, so the
//   first check comes a day later, by which time the switch may have been turned off.
// - The request is made from update-frame.html, a sandboxed page whose origin is opaque, so Chrome
//   sends it with `Origin: null`. From the popup or the settings page it would carry
//   `chrome-extension://<id>`, and an unpacked copy's ID comes from the folder it's loaded from. It's
//   a GET with no key, cookies, referrer or headers of Tellry's own: GitHub sees the computer's
//   address and browser, as with any request, and nothing else.
// - Of the answer, only the tag is used: when it's vX.Y.Z (or X.Y.Z), and the answer says the
//   release is neither a draft nor a pre-release. The release page's address is made here, from
//   RELEASES.tag and that tag; any address in the answer is ignored.
// - A failure of any kind (offline, a rate limit, an answer that doesn't pass) is silent and counts
//   as that day's check: the time is stored before asking. The release already known is kept.
// - "Not now" hides the notice until a version newer than the one dismissed comes out.
//
// The state is its own item in chrome.storage.local (UPDATE_KEY), never in the settings, so it's
// never in a backup or in Chrome sync: { checkedAt, seen, latest: { version, tag } | null, dismissed },
// where `seen` is the version of Tellry that made the last check (or started the day).

import { withLock } from './locks.js';

/** The one place the repository is named: where releases come from, and where people read about them. */
export const RELEASES = Object.freeze({
  // GitHub's latest release: drafts and pre-releases left out. No key, so 60 requests an hour an address.
  api: 'https://api.github.com/repos/jayjay181818/Tellry/releases/latest',
  // A release's page is this and its tag.
  tag: 'https://github.com/jayjay181818/Tellry/releases/tag/',
  howToUpdate: 'https://github.com/jayjay181818/Tellry#updating',
});

export const UPDATE_KEY = 'updateCheck'; // chrome.storage.local
export const CHECK_EVERY = 24 * 60 * 60 * 1000;
/** The key of update-frame.html's one message to the page that framed it. */
export const FRAME_ANSWER = 'narroLatestRelease';
export const FRAME_PAGE = 'update-frame.html';
const LOCK = 'narro-update-check';
// The frame gives up on GitHub after 10 seconds (update-frame.js); the page waits a little longer.
const FRAME_TIMEOUT = 12_000;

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

/** A release's page, for a tag that parseVersion takes: made from RELEASES.tag, never from an answer. */
export const releasePage = (tag) => `${RELEASES.tag}${encodeURIComponent(tag)}`;

/**
 * The latest release in an answer from RELEASES.api: { version: 'X.Y.Z', tag }, the tag exactly as
 * GitHub gives it, or null when it isn't one Tellry can use: not an object, a tag not X.Y.Z, or a
 * release the answer doesn't say outright is neither a draft nor a pre-release.
 */
export function releaseFrom(answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  if (answer.draft !== false || answer.prerelease !== false) return null;
  const version = parseVersion(answer.tag_name);
  return version ? { version: versionText(version), tag: answer.tag_name } : null;
}

// --- The stored state ---

/** The stored state, each part checked again (storage can hold anything): { checkedAt, seen, latest, dismissed }. */
export function readState(raw) {
  const state = raw && typeof raw === 'object' ? raw : {};
  const checkedAt = Number.isFinite(state.checkedAt) ? state.checkedAt : 0;
  const seen = typeof state.seen === 'string' && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(state.seen) ? state.seen : '';
  const latest = state.latest && typeof state.latest === 'object'
    ? releaseFrom({ tag_name: state.latest.tag, draft: false, prerelease: false }) : null;
  const dismissed = parseVersion(state.dismissed) ? versionText(parseVersion(state.dismissed)) : '';
  return { checkedAt, seen, latest, dismissed };
}

async function loadState(storage) {
  return readState((await storage.get(UPDATE_KEY))[UPDATE_KEY]);
}

/** Whether this copy came from a store, which updates it itself. */
export const fromStore = (manifest) => typeof manifest?.update_url === 'string' && manifest.update_url !== '';

/** Whether this copy asks at all: one of Tellry's pages, with a version, and not from a store. */
export const asks = (manifest) => !!ownVersion(manifest) && !fromStore(manifest);

/** Whether the notice applies: a copy that asks, with the switch on. */
export const watching = ({ manifest, settings }) => asks(manifest) && settings?.notifyUpdates !== false;

/** Whether the day's check is due at `now`: made a day ago or more, or stamped in the future (the clock went back). */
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
  return { latest: versionText(latest), current: versionText(current), url: releasePage(state.latest.tag) };
}

/**
 * Asks GitHub when the day's check is due, or at once for Check now (`asked`), and stores what it
 * says. Resolves with { result, state }, the state as stored afterwards, and never throws. The result:
 * - 'off': this copy doesn't ask, or (unless `asked`) the switch is off. Nothing stored.
 * - 'started': the first time this version opens. The day starts now; nothing is asked.
 * - 'waiting': the day's check was made less than a day ago.
 * - 'newer' or 'current': GitHub answered, and the release is newer than this copy, or isn't.
 * - 'failed': no answer Tellry can use. The release already known is kept.
 * - 'overtaken': another check stamped the time since this one asked, and only its answer counts.
 *
 * The time is stored, under a lock, before asking: pages opening together ask once, and a failure,
 * or a page closed before the answer, still counts as the day's check. `getSettings` is read under
 * that lock, so a switch turned off while this check waited its turn is obeyed. `ask()` resolves
 * with GitHub's answer, or null (askThroughFrame, on a page).
 */
export async function checkForUpdate({ storage, manifest, getSettings, ask, at = Date.now(), asked = false, locks } = {}) {
  try {
    if (!asks(manifest)) return { result: 'off', state: null };
    const version = String(manifest.version);
    const early = await withLock(LOCK, async () => {
      const state = await loadState(storage);
      if (!asked) {
        if ((await getSettings())?.notifyUpdates === false) return { result: 'off', state };
        if (state.seen !== version) {
          const started = { ...state, checkedAt: at, seen: version };
          await storage.set({ [UPDATE_KEY]: started });
          return { result: 'started', state: started };
        }
        if (!checkDue(state, at)) return { result: 'waiting', state };
      }
      await storage.set({ [UPDATE_KEY]: { ...state, checkedAt: at, seen: version } });
      return null;
    }, locks);
    if (early) return early;
    const release = releaseFrom(await Promise.resolve().then(ask).catch(() => null));
    return await withLock(LOCK, async () => {
      const state = await loadState(storage);
      // The clock moved back, or Check now was pressed, while this check waited for its answer: the
      // later stamp's check writes, and this answer, maybe older, is dropped.
      if (state.checkedAt !== at) return { result: 'overtaken', state };
      if (!release) return { result: 'failed', state };
      const next = { ...state, latest: release };
      await storage.set({ [UPDATE_KEY]: next });
      const newer = compareVersions(parseVersion(release.version), ownVersion(manifest)) > 0;
      return { result: newer ? 'newer' : 'current', state: next };
    }, locks);
  } catch {
    return { result: 'failed', state: null };
  }
}

/**
 * What Check now found, from checkForUpdate's { result, state }: { found: 'newer', latest, url } when
 * the latest release known is newer than this copy (dismissed or not), { found: 'current' } when it
 * isn't, or { found: 'failed' } when GitHub gave no usable answer. Overtaken by a later check, it
 * tells what's known so far.
 */
export function checkedNow({ result, state } = {}, manifest) {
  const latest = state?.latest;
  if (result === 'failed' || result === 'off' || !latest) return { found: 'failed' };
  const current = ownVersion(manifest);
  if (current && compareVersions(parseVersion(latest.version), current) > 0) {
    return { found: 'newer', latest: latest.version, url: releasePage(latest.tag) };
  }
  return { found: 'current' };
}

/** "Not now": hides the notice for `version` and anything older. A later version dismissed (on another page, say) stays dismissed. */
export async function dismissUpdate(storage, version, { locks } = {}) {
  const dismissing = parseVersion(version);
  if (!dismissing) return;
  await withLock(LOCK, async () => {
    const state = await loadState(storage);
    const already = parseVersion(state.dismissed);
    if (already && compareVersions(already, dismissing) >= 0) return;
    await storage.set({ [UPDATE_KEY]: { ...state, dismissed: versionText(dismissing) } });
  }, locks);
}

// --- On a page ---

/**
 * Asks GitHub from update-frame.html: frames it out of sight, takes its one message (or nothing,
 * after `timeout`), and removes it. Resolves with the answer it passed back, or null.
 */
export function askThroughFrame({ document = globalThis.document, chrome = globalThis.chrome, timeout = FRAME_TIMEOUT } = {}) {
  return new Promise((resolve) => {
    const view = document.defaultView;
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    let timer;
    const heard = (event) => {
      // Only the frame made here, whose origin is opaque, is listened to.
      if (event.source !== frame.contentWindow || event.origin !== 'null') return;
      const data = event.data;
      done(data && typeof data === 'object' && FRAME_ANSWER in data ? data[FRAME_ANSWER] : null);
    };
    function done(answer) {
      clearTimeout(timer);
      view.removeEventListener('message', heard);
      frame.remove();
      resolve(answer ?? null);
    }
    view.addEventListener('message', heard);
    timer = setTimeout(() => done(null), timeout);
    frame.src = chrome.runtime.getURL(FRAME_PAGE);
    document.body.append(frame);
  });
}

/**
 * Follows the notice for a page: calls `show(notice | null)` with what's stored at once, makes the
 * day's check if it's due, and calls it again whenever the state or the setting changes (in this page
 * or another). `getSettings()` gives the settings as they are now. Returns { ready, asks, fromStore,
 * dismiss(), checkNow() }; checkNow resolves with checkForUpdate's result.
 */
export function followUpdateNotice({ chrome, document = globalThis.document, getSettings, show, now = () => Date.now(), ask = () => askThroughFrame({ document, chrome }) }) {
  const storage = chrome?.storage?.local;
  let manifest = null;
  try {
    manifest = chrome.runtime.getManifest();
  } catch {} // not one of Tellry's pages: nothing to check
  let shown;
  const draw = async () => {
    if (!storage || !manifest) return;
    const settings = await getSettings();
    const notice = noticeFor({ state: await loadState(storage).catch(() => readState(null)), manifest, settings });
    if (JSON.stringify(notice) === JSON.stringify(shown)) return;
    shown = notice;
    show(notice);
  };
  const check = async (asked = false) => {
    if (!storage || !manifest) return { result: 'off', state: null };
    const done = await checkForUpdate({ storage, manifest, getSettings, ask, at: now(), asked });
    await draw();
    return done;
  };
  const ready = draw().catch(() => {}).then(() => check()).catch(() => {});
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
    asks: asks(manifest),
    fromStore: fromStore(manifest),
    dismiss: async () => {
      if (shown) await dismissUpdate(storage, shown.latest);
    },
    checkNow: () => check(true),
  };
}
