// Telling a copy loaded from a zip that a newer release is out (update-check.js, update-frame.js):
// the versions it trusts, when it asks GitHub and from where, what it does with the answer, "Not now"
// and Check now; then the settings page's banner and Updates and the popup's line, over a fake GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  RELEASES, UPDATE_KEY, CHECK_EVERY, FRAME_ANSWER, parseVersion, ownVersion, compareVersions, releasePage, releaseFrom,
  readState, checkDue, noticeFor, checkForUpdate, checkedNow, dismissUpdate, fromStore, askThroughFrame,
} from '../src/update-check.js';
import { askGitHub } from '../src/update-frame.js';
import { inProcessLocks } from '../src/locks.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { PREFERENCES, readPreferences, checkPreferences } from '../src/preferences.js';
import { storageArea } from './fake-chrome.js';
import { openPage, browserProfile, wait, until } from './page-fixture.js';

const UNPACKED = { version: '2.0.1' };
const STORE = { version: '2.0.1', update_url: 'https://clients2.google.com/service/update2/crx' };
const PAGE = (tag) => `https://github.com/jayjay181818/Tellry/releases/tag/${tag}`;
const ON = { notifyUpdates: true };
const OFF = { notifyUpdates: false };
const DAY = CHECK_EVERY;
const NOW = Date.UTC(2026, 11, 7, 12);
const RELEASE = (tag, more = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...more });
const KNOWN = (version) => ({ version, tag: `v${version}` });
// A day's check made yesterday by this version: today's is due.
const YESTERDAY = { checkedAt: NOW - DAY, seen: '2.0.1', latest: null, dismissed: '' };

/** A fake GitHub: answers RELEASES.api with `answer` ({ status, body } or a function giving one), and records each request. */
function github(answer = { body: RELEASE('v2.1.0') }) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    const { status = 200, body, error, json } = typeof answer === 'function' ? await answer() : answer;
    if (error) throw error;
    return { ok: status >= 200 && status < 300, status, json: json ?? (async () => structuredClone(body)) };
  };
  // As a page asks: through update-frame.js's askGitHub.
  return { fetch, requests, ask: () => askGitHub(fetch) };
}

const stateIn = async (storage) => (await storage.get(UPDATE_KEY))[UPDATE_KEY];
const getting = (settings) => async () => settings;

// --- Versions ---

test('only X.Y.Z and vX.Y.Z are versions, and they compare as numbers', () => {
  assert.deepEqual(parseVersion('v2.1.0'), [2, 1, 0]);
  assert.deepEqual(parseVersion('2.10.3'), [2, 10, 3]);
  for (const tag of ['2.1', 'v2', '2.1.0-beta.1', '2.1.0.1', 'V2.1.0', ' 2.1.0', '2.1.0 ', 'v02.1.0', 'latest', '', '2.1.x', '1234567.0.0', null, 2.1, {}]) {
    assert.equal(parseVersion(tag), null, String(tag));
  }
  const newer = (a, b) => compareVersions(parseVersion(a), parseVersion(b)) > 0;
  assert.ok(newer('2.10.0', '2.9.0'), 'not compared as text');
  assert.ok(newer('3.0.0', '2.99.99'));
  assert.ok(newer('2.0.10', '2.0.9'));
  assert.equal(compareVersions(parseVersion('v2.1.0'), parseVersion('2.1.0')), 0);
  assert.ok(!newer('2.0.1', '2.0.1'));
  // This copy's own version is a manifest's: one to four numbers.
  assert.deepEqual(ownVersion({ version: '2.0.1' }), [2, 0, 1]);
  assert.deepEqual(ownVersion({ version: '2.1' }), [2, 1, 0]);
  assert.deepEqual(ownVersion({ version: '2.0.1.7' }), [2, 0, 1]);
  assert.equal(ownVersion({ version: 'dev' }), null);
  assert.equal(ownVersion(null), null);
});

// --- What GitHub says ---

test("a release's page is made here from its exact tag, never taken from the answer", () => {
  assert.equal(RELEASES.tag, 'https://github.com/jayjay181818/Tellry/releases/tag/');
  assert.equal(releasePage('v2.1.0'), PAGE('v2.1.0'));
  assert.equal(releasePage('2.1.0'), PAGE('2.1.0'), 'a tag without its v keeps it so');
  // GitHub's own address for the release is ignored, wherever it points.
  for (const html_url of [PAGE('v1.0.0'), 'https://github.com/jayjay181818/Tellry/releases/edit/v2.1.0', 'https://evil.example/v2.1.0', undefined]) {
    assert.deepEqual(releaseFrom(RELEASE('v2.1.0', { html_url })), { version: '2.1.0', tag: 'v2.1.0' }, String(html_url));
  }
  assert.deepEqual(releaseFrom(RELEASE('2.1.0')), { version: '2.1.0', tag: '2.1.0' });
});

test('an answer is used only when it says outright that the release is neither a draft nor a pre-release', () => {
  assert.equal(releaseFrom(RELEASE('v2.1.0', { draft: true })), null);
  assert.equal(releaseFrom(RELEASE('v2.1.0', { prerelease: true })), null, 'an experimental release, numbered like any other');
  assert.equal(releaseFrom({ tag_name: 'v2.1.0' }), null, 'neither said');
  assert.equal(releaseFrom({ tag_name: 'v2.1.0', draft: false }), null, 'pre-release not said');
  assert.equal(releaseFrom({ tag_name: 'v2.1.0', prerelease: false }), null, 'draft not said');
  assert.equal(releaseFrom(RELEASE('v2.1.0', { prerelease: 'true' })), null, 'said in words');
  assert.equal(releaseFrom(RELEASE('v2.1.0', { prerelease: 0 })), null);
  assert.equal(releaseFrom(RELEASE('v2.1.0-rc.1')), null, 'not X.Y.Z');
  assert.equal(releaseFrom(RELEASE('nightly')), null);
  for (const answer of [null, 'v2.1.0', [], [RELEASE('v2.1.0')], { message: 'API rate limit exceeded' }]) {
    assert.equal(releaseFrom(answer), null, JSON.stringify(answer));
  }
});

test('what is stored is checked again as it is read', () => {
  assert.deepEqual(readState(undefined), { checkedAt: 0, seen: '', latest: null, dismissed: '' });
  assert.deepEqual(readState({ checkedAt: 5, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: 'v2.0.5' }), {
    checkedAt: 5, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '2.0.5',
  });
  assert.deepEqual(readState({ checkedAt: 'soon', seen: 'dev', latest: { version: '9.9.9', tag: 'https://evil.example/' }, dismissed: 'all' }), {
    checkedAt: 0, seen: '', latest: null, dismissed: '',
  });
  assert.equal(readState({ latest: { version: '2.1.0', url: PAGE('v2.1.0') } }).latest, null, 'a release without its tag');
});

// --- Asking, from the frame ---

test('the frame asks with a plain GET, and passes back only the tag and the two flags', async () => {
  const gh = github({ body: RELEASE('v2.1.0', { html_url: 'https://evil.example/', name: 'Tellry', body: '<img src=x onerror=alert(1)>', author: { login: 'someone' } }) });
  assert.deepEqual(await gh.ask(), RELEASE('v2.1.0'));
  assert.equal(gh.requests.length, 1);
  const [{ url, init }] = gh.requests;
  assert.equal(url, 'https://api.github.com/repos/jayjay181818/Tellry/releases/latest');
  assert.equal(init.method, 'GET');
  assert.equal(init.credentials, 'omit', 'no cookies');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.headers, undefined, 'no key, and no header that would need a preflight');
  // Anything else as GitHub gave it is left as null for the page to turn down.
  assert.deepEqual(await github({ body: { tag_name: 'v'.repeat(41), draft: 'no' } }).ask(), { tag_name: null, draft: null, prerelease: null });
  for (const answer of [{ status: 403, body: { message: 'rate limited' } }, { body: [RELEASE('v2.1.0')] }, { error: new TypeError('Failed to fetch') }, { json: async () => { throw new SyntaxError('x'); } }]) {
    assert.equal(await github(answer).ask(), null, JSON.stringify(answer));
  }
});

test('the frame gives up on an answer that never comes', async () => {
  const fetch = (url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  assert.equal(await askGitHub(fetch, 20), null);
});

test('a page takes only its own frame\'s message, from an opaque origin, then removes the frame', async () => {
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'chrome-extension://narro/options.html' });
  const chrome = { runtime: { getURL: (path) => `chrome-extension://narro/${path}` } };
  const asking = askThroughFrame({ document: window.document, chrome, timeout: 2000 });
  const frame = window.document.querySelector('iframe');
  assert.equal(frame.src, 'chrome-extension://narro/update-frame.html');
  assert.equal(frame.hidden, true);
  const send = (data, { origin = 'null', source = frame.contentWindow } = {}) => window.dispatchEvent(new window.MessageEvent('message', { data, origin, source }));
  send({ [FRAME_ANSWER]: RELEASE('v9.0.0') }, { source: window }); // another window
  send({ [FRAME_ANSWER]: RELEASE('v9.0.0') }, { origin: 'chrome-extension://narro' }); // not the sandbox
  await wait(10);
  assert.ok(frame.isConnected, 'still waiting');
  send({ [FRAME_ANSWER]: RELEASE('v2.1.0') });
  assert.deepEqual(await asking, RELEASE('v2.1.0'));
  assert.equal(window.document.querySelector('iframe'), null, 'removed');

  const silent = askThroughFrame({ document: window.document, chrome, timeout: 20 });
  assert.equal(await silent, null, 'no answer in time');
  assert.equal(window.document.querySelector('iframe'), null);
});

// --- When to ask ---

test('the check is due once a day: a day old, never made, or stamped in the future', () => {
  assert.ok(checkDue(readState(null), NOW), 'never checked');
  assert.ok(!checkDue({ checkedAt: NOW - DAY + 1 }, NOW), 'within the day');
  assert.ok(checkDue({ checkedAt: NOW - DAY }, NOW), 'a day on');
  assert.ok(checkDue({ checkedAt: NOW + 60_000 }, NOW), 'the clock went back');
});

test('the day a version first opens nothing is asked: the first check comes a day later', async () => {
  const storage = storageArea();
  const gh = github();
  const check = (at, manifest = UNPACKED) => checkForUpdate({ storage, manifest, getSettings: getting(ON), ask: gh.ask, at, locks: inProcessLocks() });
  assert.equal((await check(NOW)).result, 'started', 'a new install');
  assert.deepEqual(await stateIn(storage), { checkedAt: NOW, seen: '2.0.1', latest: null, dismissed: '' });
  assert.equal((await check(NOW + DAY - 1)).result, 'waiting');
  assert.equal(gh.requests.length, 0);
  assert.equal((await check(NOW + DAY)).result, 'newer');
  assert.equal(gh.requests.length, 1);
  // Updated: its day starts again, keeping what was known and dismissed.
  await storage.set({ [UPDATE_KEY]: { ...(await stateIn(storage)), dismissed: '2.1.0' } });
  assert.equal((await check(NOW + 3 * DAY, { version: '2.1.0' })).result, 'started');
  assert.deepEqual(await stateIn(storage), { checkedAt: NOW + 3 * DAY, seen: '2.1.0', latest: KNOWN('2.1.0'), dismissed: '2.1.0' });
  assert.equal(gh.requests.length, 1);
});

test('only a copy not from a store asks, only with the switch on, and at most once a day', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const gh = github();
  await storage.set({ [UPDATE_KEY]: YESTERDAY });
  const check = (options) => checkForUpdate({ storage, ask: gh.ask, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW, ...options });

  assert.equal(fromStore(STORE), true);
  assert.equal(fromStore(UNPACKED), false);
  for (const options of [{ manifest: STORE }, { getSettings: getting(OFF) }, { manifest: null }, { manifest: { version: 'dev' } }]) {
    assert.equal((await check(options)).result, 'off', JSON.stringify(options));
  }
  assert.equal(gh.requests.length, 0, 'a store install, the switch off, or no manifest: nothing asked');
  assert.deepEqual(await stateIn(storage), YESTERDAY, 'and nothing stored');

  const { result, state } = await check();
  assert.equal(result, 'newer');
  assert.equal(gh.requests.length, 1);
  assert.deepEqual(state, { checkedAt: NOW, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '' });
  assert.deepEqual(await stateIn(storage), state);

  assert.equal((await check({ at: NOW + DAY - 1 })).result, 'waiting', 'not again the same day');
  assert.equal(gh.requests.length, 1);
  await check({ at: NOW + DAY });
  assert.equal(gh.requests.length, 2, 'again a day later');
  assert.equal((await check({ at: NOW + 2 * DAY, manifest: { version: '2.1.0' } })).result, 'started', 'updated meanwhile');
  assert.equal((await check({ at: NOW + 3 * DAY, manifest: { version: '2.1.0' } })).result, 'current');
});

test('pages opening together ask once', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const gh = github();
  await storage.set({ [UPDATE_KEY]: YESTERDAY });
  await Promise.all([1, 2, 3].map(() => checkForUpdate({ storage, ask: gh.ask, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW })));
  assert.equal(gh.requests.length, 1);
});

test('a check waiting its turn reads the switch when its turn comes, and asks nothing once it is off', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const gh = github();
  await storage.set({ [UPDATE_KEY]: YESTERDAY });
  let settings = ON;
  let release;
  const held = locks.request('narro-update-check', () => new Promise((resolve) => { release = resolve; }));
  const waiting = checkForUpdate({ storage, ask: gh.ask, locks, manifest: UNPACKED, getSettings: async () => settings, at: NOW });
  await wait(10);
  settings = OFF; // turned off in Shortcuts & help while the check waited
  release();
  await held;
  assert.equal((await waiting).result, 'off');
  assert.equal(gh.requests.length, 0);
  assert.deepEqual(await stateIn(storage), YESTERDAY, 'not even stamped');
});

test('an answer overtaken by a later check is dropped, not written over it', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  await storage.set({ [UPDATE_KEY]: YESTERDAY });
  let answerFirst;
  const first = checkForUpdate({
    storage, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW,
    ask: () => new Promise((resolve) => { answerFirst = resolve; }),
  });
  await until(() => answerFirst, 'the first check to ask');
  // The clock went back an hour while the first waited: the stamp is in the future, so the next page
  // to open checks again, and hears 2.2.0.
  const second = await checkForUpdate({ storage, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW - 3_600_000, ask: async () => RELEASE('v2.2.0') });
  assert.equal(second.result, 'newer');
  answerFirst(RELEASE('v2.1.0'));
  assert.equal((await first).result, 'overtaken');
  assert.deepEqual(await stateIn(storage), { checkedAt: NOW - 3_600_000, seen: '2.0.1', latest: KNOWN('2.2.0'), dismissed: '' });
});

// --- What comes back ---

test("a failure of any kind is silent, counts as the day's check, and keeps the release already known", async () => {
  const failures = {
    offline: { error: new TypeError('Failed to fetch') },
    'rate limited': { status: 403, body: { message: 'API rate limit exceeded' } },
    'not found': { status: 404, body: { message: 'Not Found' } },
    'not JSON': { json: async () => { throw new SyntaxError('Unexpected token'); } },
    'not a release': { body: [RELEASE('v2.1.0')] },
    'a tag that is not a version': { body: RELEASE('v2.1.0-beta') },
    'a pre-release': { body: RELEASE('v2.2.0', { prerelease: true }) },
    'flags left out': { body: { tag_name: 'v2.2.0' } },
  };
  for (const [what, answer] of Object.entries(failures)) {
    const storage = storageArea();
    await storage.set({ [UPDATE_KEY]: { ...YESTERDAY, checkedAt: NOW - 2 * DAY, latest: KNOWN('2.0.5') } });
    const gh = github(answer);
    const check = () => checkForUpdate({ storage, ask: gh.ask, locks: inProcessLocks(), manifest: UNPACKED, getSettings: getting(ON), at: NOW });
    const { result, state } = await check(); // never throws
    assert.equal(result, 'failed', what);
    assert.deepEqual(state, { checkedAt: NOW, seen: '2.0.1', latest: KNOWN('2.0.5'), dismissed: '' }, what);
    await check();
    assert.equal(gh.requests.length, 1, `${what}: not asked again that day`);
  }
  // A frame that never answers, or an ask that throws, is the same.
  for (const ask of [async () => null, async () => { throw new Error('gone'); }]) {
    const storage = storageArea();
    await storage.set({ [UPDATE_KEY]: YESTERDAY });
    assert.equal((await checkForUpdate({ storage, ask, locks: inProcessLocks(), manifest: UNPACKED, getSettings: getting(ON), at: NOW })).result, 'failed');
    assert.equal((await stateIn(storage)).checkedAt, NOW);
  }
});

// --- What is shown, "Not now" and Check now ---

test('the notice shows only for a newer release than this copy, until "Not now", and again for a newer one', async () => {
  const state = (version, dismissed = '') => readState({ checkedAt: NOW, seen: '2.0.1', latest: KNOWN(version), dismissed });
  assert.deepEqual(noticeFor({ state: state('2.1.0'), manifest: UNPACKED, settings: ON }), { latest: '2.1.0', current: '2.0.1', url: PAGE('v2.1.0') });
  assert.equal(noticeFor({ state: state('2.0.1'), manifest: UNPACKED, settings: ON }), null, 'the same version');
  assert.equal(noticeFor({ state: state('2.0.0'), manifest: UNPACKED, settings: ON }), null, 'older');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: { version: '2.1.0' }, settings: ON }), null, 'updated since the check');
  assert.equal(noticeFor({ state: state('2.10.0'), manifest: { version: '2.9.0' }, settings: ON }).latest, '2.10.0');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: STORE, settings: ON }), null, 'a store install');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: UNPACKED, settings: OFF }), null, 'turned off');
  assert.equal(noticeFor({ state: state('2.1.0', '2.1.0'), manifest: UNPACKED, settings: ON }), null, 'dismissed');
  assert.equal(noticeFor({ state: state('2.1.0', '2.2.0'), manifest: UNPACKED, settings: ON }), null, 'a later version dismissed');
  assert.equal(noticeFor({ state: state('2.1.1', '2.1.0'), manifest: UNPACKED, settings: ON }).latest, '2.1.1', 'a newer one than dismissed');
  assert.equal(noticeFor({ state: readState({ latest: { version: '2.1.0', tag: '2.1.0' } }), manifest: UNPACKED, settings: ON }).url, PAGE('2.1.0'));

  const storage = storageArea();
  const locks = inProcessLocks();
  await storage.set({ [UPDATE_KEY]: { checkedAt: NOW, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '' } });
  await dismissUpdate(storage, '2.1.0', { locks });
  await dismissUpdate(storage, 'everything', { locks }); // not a version: ignored
  assert.deepEqual(await stateIn(storage), { checkedAt: NOW, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '2.1.0' });
  assert.equal(noticeFor({ state: readState(await stateIn(storage)), manifest: UNPACKED, settings: ON }), null);
  // The next day's check finds 2.1.1: shown again.
  const gh = github({ body: RELEASE('v2.1.1') });
  const { state: next } = await checkForUpdate({ storage, ask: gh.ask, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW + DAY });
  assert.equal(next.dismissed, '2.1.0', 'a check keeps what was dismissed');
  assert.equal(noticeFor({ state: next, manifest: UNPACKED, settings: ON }).latest, '2.1.1');
});

test('"Not now" on an older page never lowers a later version dismissed elsewhere', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  await storage.set({ [UPDATE_KEY]: { checkedAt: NOW, seen: '2.0.1', latest: KNOWN('2.2.0'), dismissed: '' } });
  await dismissUpdate(storage, '2.2.0', { locks }); // on a page that heard of 2.2.0
  await dismissUpdate(storage, '2.1.0', { locks }); // on one still showing 2.1.0
  assert.equal((await stateIn(storage)).dismissed, '2.2.0');
  assert.equal(noticeFor({ state: readState(await stateIn(storage)), manifest: UNPACKED, settings: ON }), null);
});

test('Check now asks at once, switch on or off, and leaves "Not now" as it was', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const dismissed = { checkedAt: NOW - 60_000, seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '2.1.0' };
  await storage.set({ [UPDATE_KEY]: dismissed });
  const now = (answer, at = NOW, settings = OFF) => checkForUpdate({ storage, ask: github(answer).ask, locks, manifest: UNPACKED, getSettings: getting(settings), at, asked: true });

  const found = await now({ body: RELEASE('v2.1.0') });
  assert.equal(found.result, 'newer', 'asked within the day, with the switch off');
  assert.deepEqual(checkedNow(found, UNPACKED), { found: 'newer', latest: '2.1.0', url: PAGE('v2.1.0') }, 'named, though put off');
  assert.equal((await stateIn(storage)).dismissed, '2.1.0', 'still put off');
  assert.equal(noticeFor({ state: readState(await stateIn(storage)), manifest: UNPACKED, settings: ON }), null, 'no banner for it');

  const failed = await now({ error: new TypeError('Failed to fetch') }, NOW + 1000);
  assert.deepEqual(checkedNow(failed, UNPACKED), { found: 'failed' });
  assert.deepEqual(await stateIn(storage), { ...dismissed, checkedAt: NOW + 1000 }, 'a failure changes nothing but the time');

  assert.deepEqual(checkedNow(await now({ body: RELEASE('v2.0.1') }, NOW + 2000), UNPACKED), { found: 'current' });
  assert.deepEqual(checkedNow({ result: 'overtaken', state: readState(dismissed) }, UNPACKED).found, 'newer', 'overtaken: what is known');
  assert.deepEqual(checkedNow({ result: 'overtaken', state: readState(null) }, UNPACKED), { found: 'failed' });
  // The first time a version opens, Check now still asks.
  const fresh = storageArea();
  const first = await checkForUpdate({ storage: fresh, ask: github().ask, locks, manifest: UNPACKED, getSettings: getting(ON), at: NOW, asked: true });
  assert.equal(first.result, 'newer');
});

// --- The setting ---

test('the setting is on by default, and travels in backups and sync; what was found never does', () => {
  assert.equal(DEFAULT_SETTINGS.notifyUpdates, true);
  assert.deepEqual(PREFERENCES.notifyUpdates && { sync: PREFERENCES.notifyUpdates.sync }, { sync: true });
  assert.equal(readPreferences({ ...structuredClone(DEFAULT_SETTINGS), notifyUpdates: false }, 'sync').notifyUpdates, false);
  assert.deepEqual(checkPreferences({ notifyUpdates: 'yes' }, 'backup'), { values: {}, skipped: 1 });
  assert.deepEqual(checkPreferences({ notifyUpdates: false, updateCheck: { latest: '9.9.9' } }, 'sync'), { values: { notifyUpdates: false }, skipped: 1 });
});

// --- The settings page and the popup ---

const LATEST = { body: RELEASE('v2.1.0', { html_url: PAGE('v1.0.0'), name: 'Tellry 2.1.0', body: '<img src=x onerror=alert(1)>' }) };
// A profile whose day's check was made yesterday by this version, so the pages ask as they open.
async function dueProfile(options = {}, state = {}) {
  const profile = await browserProfile(options);
  await profile.local.set({ [UPDATE_KEY]: { ...YESTERDAY, checkedAt: Date.now() - DAY, ...state } });
  return profile;
}
const fromPages = (...pages) => pages.flatMap((page) => page.record.fetched).filter((url) => URL.canParse(url) && new URL(url).hostname === 'api.github.com');
const fromFrames = (...pages) => pages.flatMap((page) => page.record.frameRequests);

test('a new install opens without asking: its day starts then', async () => {
  const gh = github(LATEST);
  const profile = await browserProfile();
  const settings = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  const popup = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(async () => (await profile.local.get(UPDATE_KEY))[UPDATE_KEY]?.seen === '2.0.1', 'the day to start');
  await wait(50);
  assert.equal(gh.requests.length, 0);
  assert.equal(settings.$('#update-notice').hidden, true);
  assert.equal(popup.$('#update-line').hidden, true);
});

test('the settings page says a newer version is out, with what\'s new, how to update and "Not now"', async () => {
  const gh = github(LATEST);
  const profile = await dueProfile();
  const page = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !page.$('#update-notice').hidden, 'the notice');
  assert.equal(fromFrames(page).length, 1, 'asked from the frame');
  assert.equal(fromPages(page).length, 0, 'never from the page itself');
  assert.equal(page.$('iframe'), null, 'the frame is gone once it has answered');
  assert.equal(page.$('#update-text').textContent, 'Tellry 2.1.0 is out. You have 2.0.1.');
  assert.equal(page.$('#update-whats-new').getAttribute('href'), PAGE('v2.1.0'), "made from the tag, not GitHub's address");
  assert.equal(page.$('#update-whats-new').target, '_blank');
  const how = page.$$('#update-notice a').find((a) => a.textContent === 'How to update');
  assert.equal(how.getAttribute('href'), RELEASES.howToUpdate);
  assert.equal(RELEASES.howToUpdate, 'https://github.com/jayjay181818/Tellry#updating');
  assert.equal(page.$('#update-notice img'), null, 'nothing from the answer but its tag');
  // Found while the page was open: said once, by a status that was there, empty, all along.
  assert.equal(page.$('#update-said').getAttribute('role'), 'status');
  assert.equal(page.$('#update-said').textContent, 'Tellry 2.1.0 is out.');
  assert.equal(page.$('#update-notice').closest('[role=status], [aria-live]'), null, 'the banner itself is not read out whole');

  // Updates, in Shortcuts & help, with what it sends.
  assert.equal(page.$('#section-shortcuts').contains(page.$('#update-asks')), true);
  assert.equal(page.$('#update-asks').hidden, false);
  assert.match(page.$('#update-switch').textContent, /Tell me when a new version is out/);
  assert.match(page.$('#update-switch').textContent, /GitHub sees your IP address and browser, as any website does\. Tellry sends nothing else\./);
  assert.equal(page.$('[data-key=notifyUpdates]').checked, true);
  assert.equal(page.$('#update-version').textContent, 'You have Tellry 2.0.1.');
  assert.equal(page.$('#update-asks a').getAttribute('href'), RELEASES.howToUpdate);

  page.$('#update-later').click();
  assert.equal(page.$('#update-notice').hidden, true);
  assert.equal(page.document.activeElement, page.$('#content'), 'focus stays on the page');
  await until(async () => (await profile.local.get(UPDATE_KEY))[UPDATE_KEY]?.dismissed === '2.1.0', '"Not now" to be kept');

  // Opened again: not shown, and not asked again today.
  const again = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await wait(100);
  assert.equal(again.$('#update-notice').hidden, true);
  assert.equal(gh.requests.length, 1);
});

test('a notice known as the page opens is shown, not read out', async () => {
  const profile = await browserProfile();
  await profile.local.set({ [UPDATE_KEY]: { checkedAt: Date.now(), seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '' } });
  const settings = await openPage('options.html', { profile, manifest: UNPACKED });
  const popup = await openPage('popup.html', { profile, manifest: UNPACKED });
  await until(() => !settings.$('#update-notice').hidden && !popup.$('#update-line').hidden, 'both');
  assert.equal(settings.$('#update-said').textContent, '');
  assert.equal(popup.$('#update-said').textContent, '');
});

test('the popup has a small line under its footer, opening the release page, with "Not now" too', async () => {
  const gh = github(LATEST);
  const profile = await dueProfile();
  const page = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !page.$('#update-line').hidden, 'the line');
  assert.equal(page.$('#update-link').textContent, 'Tellry 2.1.0 is out');
  assert.equal(page.$('#update-link').getAttribute('href'), PAGE('v2.1.0'));
  assert.equal(page.$('.popup-foot').nextElementSibling, page.$('#update-line'), 'under the footer');
  assert.equal(page.$('#update-said').textContent, 'Tellry 2.1.0 is out.', 'found as it opened: said');

  page.$('#update-link').click();
  assert.equal(page.record.tabsCreated.at(-1).url, PAGE('v2.1.0'));
  assert.equal(page.record.closed, 1);

  // "Not now" in a settings page hides the popup's line as well.
  const settings = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !settings.$('#update-notice').hidden, 'the notice in settings');
  settings.$('#update-later').click();
  await until(() => page.$('#update-line').hidden, 'the popup\'s line to go');
  assert.equal(page.$('#update-said').textContent, '', 'and its word');

  const later = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await wait(100);
  assert.equal(later.$('#update-line').hidden, true);
  assert.equal(gh.requests.length, 1, 'one request in the day');
});

test('the popup\'s own "Not now" hides the line and keeps focus in the popup', async () => {
  const profile = await dueProfile();
  const page = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: github(LATEST).fetch });
  await until(() => !page.$('#update-line').hidden, 'the line');
  page.$('#update-later').click();
  assert.equal(page.$('#update-line').hidden, true);
  assert.equal(page.document.activeElement, page.$('#settings-link'));
  await until(async () => (await profile.local.get(UPDATE_KEY))[UPDATE_KEY]?.dismissed === '2.1.0', '"Not now" to be kept');
});

test('a change to another setting redraws nothing, so the focus stays where it was', async () => {
  const profile = await dueProfile();
  const page = await openPage('options.html', { profile, manifest: UNPACKED, fetch: github(LATEST).fetch });
  await until(() => !page.$('#update-notice').hidden, 'the notice');
  page.$('#update-whats-new').focus();
  const { settings } = await profile.local.get('settings');
  await profile.local.set({ settings: { ...settings, rate: 1.25 } });
  await wait(50);
  assert.equal(page.document.activeElement, page.$('#update-whats-new'));
});

test('with the switch off nothing is asked, and nothing shown even with a newer version known', async () => {
  const gh = github(LATEST);
  const profile = await dueProfile({ settings: OFF }, { latest: KNOWN('2.1.0') });
  const settings = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  const popup = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await wait(100);
  assert.equal(settings.$('[data-key=notifyUpdates]').checked, false);
  assert.equal(settings.$('#update-notice').hidden, true);
  assert.equal(popup.$('#update-line').hidden, true);
  assert.equal(gh.requests.length, 0, 'no request at all');

  // Switched on with the page open: the day's check is due, so it asks, and the notice shows.
  settings.$('[data-key=notifyUpdates]').click();
  await until(() => !settings.$('#update-notice').hidden, 'the notice once it\'s on');
  assert.equal(gh.requests.length, 1);
  await until(() => !popup.$('#update-line').hidden, 'the popup\'s line too');
  // And off again: gone from both at once.
  settings.$('[data-key=notifyUpdates]').click();
  await until(() => settings.$('#update-notice').hidden && popup.$('#update-line').hidden, 'both to go');
  assert.equal(gh.requests.length, 1);
});

test('Check now says what it found beside the button, keeps the focus there, and leaves "Not now" alone', async () => {
  let answer = { body: RELEASE('v2.1.0') };
  const gh = github(() => answer);
  const profile = await browserProfile({ settings: OFF });
  await profile.local.set({ [UPDATE_KEY]: { checkedAt: Date.now(), seen: '2.0.1', latest: KNOWN('2.1.0'), dismissed: '2.1.0' } });
  const page = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch, hash: '#shortcuts' });
  const button = page.$('#update-check');
  const status = page.$('#update-check-status');
  assert.equal(button.textContent, 'Check now');
  assert.equal(status.getAttribute('role'), 'status');

  button.focus();
  button.click();
  assert.equal(status.textContent, 'Checking…');
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  button.click(); // pressed again while it asks: nothing more
  await until(() => status.textContent !== 'Checking…', 'the answer');
  assert.equal(gh.requests.length, 1, 'asked once, with the switch off and the day not over');
  assert.equal(status.textContent, "Tellry 2.1.0 is out. What's new");
  assert.equal(status.querySelector('a').getAttribute('href'), PAGE('v2.1.0'));
  assert.equal(page.document.activeElement, button, 'the focus stays on the button');
  assert.equal(button.hasAttribute('aria-disabled'), false);
  assert.equal(page.$('#update-notice').hidden, true, 'put off, it stays off the banner');
  assert.equal((await profile.local.get(UPDATE_KEY))[UPDATE_KEY].dismissed, '2.1.0');

  answer = { error: new TypeError('Failed to fetch') };
  button.click();
  await until(() => status.textContent !== 'Checking…', 'the failure');
  assert.equal(status.textContent, "Couldn't reach GitHub. Try again later.");
  assert.equal(page.$('#update-notice').hidden, true, 'a failure revives nothing');

  answer = { body: RELEASE('v2.0.1') };
  button.click();
  await until(() => status.textContent !== 'Checking…', 'the answer');
  assert.equal(status.textContent, 'You have the newest version.');
});

test('a store install never asks: Updates says why instead', async () => {
  const gh = github(LATEST);
  const profile = await dueProfile({}, { latest: KNOWN('2.1.0') });
  const settings = await openPage('options.html', { profile, manifest: STORE, fetch: gh.fetch, hash: '#shortcuts' });
  const popup = await openPage('popup.html', { profile, manifest: STORE, fetch: gh.fetch });
  await wait(100);
  assert.equal(gh.requests.length, 0);
  assert.equal(settings.$('#update-notice').hidden, true);
  assert.equal(popup.$('#update-line').hidden, true);
  assert.equal(settings.$('#update-asks').hidden, true, 'no switch, Check now or how to update');
  assert.equal(settings.$('#update-store-note').hidden, false);
  assert.match(settings.$('#update-store-note').textContent, /keeps this copy up to date by itself/);
  assert.equal(settings.$('#update-version').textContent, 'You have Tellry 2.0.1.');
});

test('a page whose Chrome gives no manifest never asks', async () => {
  const gh = github(LATEST);
  const popup = await openPage('popup.html', { fetch: gh.fetch, profile: await dueProfile() });
  const settings = await openPage('options.html', { fetch: gh.fetch, profile: await dueProfile() });
  await wait(100);
  assert.equal(gh.requests.length, 0);
  assert.equal(popup.$('#update-line').hidden, true);
  assert.equal(settings.$('#update-notice').hidden, true);
});
