// Telling a copy loaded from a zip that a newer release is out (update-check.js): the versions it
// trusts, when it asks GitHub, what it does with the answer, and "Not now"; then the settings page's
// banner and switch and the popup's line, over a fake GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RELEASES, UPDATE_KEY, CHECK_EVERY, parseVersion, ownVersion, compareVersions, releasePage, releaseFrom, readState, checkDue,
  noticeFor, checkForUpdate, dismissUpdate, fromStore,
} from '../src/update-check.js';
import { inProcessLocks } from '../src/locks.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { PREFERENCES, readPreferences, checkPreferences } from '../src/preferences.js';
import { storageArea } from './fake-chrome.js';
import { openPage, browserProfile, wait, until } from './page-fixture.js';

const UNPACKED = { version: '2.0.1' };
const STORE = { version: '2.0.1', update_url: 'https://clients2.google.com/service/update2/crx' };
const PAGE = (tag) => `https://github.com/jayjay181818/Narro/releases/tag/${tag}`;
const ON = { notifyUpdates: true };
const DAY = CHECK_EVERY;
const NOW = Date.UTC(2026, 11, 7, 12);

/** A fake GitHub: answers RELEASES.api with `answer` ({ status, body } or a function giving one), and records each request. */
function github(answer = { body: { tag_name: 'v2.1.0', html_url: PAGE('v2.1.0') } }) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    const { status = 200, body, error, json } = typeof answer === 'function' ? await answer() : answer;
    if (error) throw error;
    return { ok: status >= 200 && status < 300, status, json: json ?? (async () => structuredClone(body)) };
  };
  return { fetch, requests };
}

const stateIn = async (storage) => (await storage.get(UPDATE_KEY))[UPDATE_KEY];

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

test('a release page is trusted only as https on github.com, under this repository\'s releases', () => {
  assert.equal(releasePage(PAGE('v2.1.0')), PAGE('v2.1.0'));
  assert.equal(releasePage('https://github.com/jayjay181818/Narro/releases/latest'), 'https://github.com/jayjay181818/Narro/releases/latest');
  for (const address of [
    'http://github.com/jayjay181818/Narro/releases/tag/v2.1.0', // not https
    'https://gist.github.com/jayjay181818/Narro/releases/tag/v2.1.0',
    'https://github.com.evil.example/jayjay181818/Narro/releases/tag/v2.1.0',
    'https://evil.example/jayjay181818/Narro/releases/tag/v2.1.0',
    'https://github.com:8443/jayjay181818/Narro/releases/tag/v2.1.0',
    'https://user:pw@github.com/jayjay181818/Narro/releases/tag/v2.1.0',
    'https://github.com/swrdfish/Narro/releases/tag/v2.1.0', // another repository
    'https://github.com/jayjay181818/Narro-evil/releases/tag/v2.1.0',
    'https://github.com/jayjay181818/Narro/releases/', // the list, not a release
    'https://github.com/jayjay181818/Narro/releases/tag/v2.1.0?next=https://evil.example',
    'https://github.com/jayjay181818/Narro/releases/tag/v2.1.0#x',
    'https://github.com/jayjay181818/Narro/issues/1',
    'javascript:alert(1)',
    'not a url',
    '',
    42,
    null,
  ]) assert.equal(releasePage(address), null, String(address));
});

test('an answer is used only with a version tag and a release page here; drafts and prereleases never', () => {
  assert.deepEqual(releaseFrom({ tag_name: 'v2.1.0', html_url: PAGE('v2.1.0') }), { version: '2.1.0', url: PAGE('v2.1.0') });
  assert.deepEqual(releaseFrom({ tag_name: '2.1.0', html_url: PAGE('2.1.0'), draft: false, prerelease: false }), { version: '2.1.0', url: PAGE('2.1.0') });
  assert.equal(releaseFrom({ tag_name: 'v2.1.0-rc.1', html_url: PAGE('v2.1.0-rc.1') }), null, 'not semver X.Y.Z');
  assert.equal(releaseFrom({ tag_name: 'nightly', html_url: PAGE('nightly') }), null);
  assert.equal(releaseFrom({ tag_name: 'v2.1.0', html_url: 'https://evil.example/v2.1.0' }), null, 'the page elsewhere');
  assert.equal(releaseFrom({ tag_name: 'v2.1.0' }), null, 'no page');
  assert.equal(releaseFrom({ tag_name: 'v2.1.0', html_url: PAGE('v2.1.0'), draft: true }), null);
  assert.equal(releaseFrom({ tag_name: 'v2.1.0', html_url: PAGE('v2.1.0'), prerelease: true }), null);
  for (const answer of [null, 'v2.1.0', [], [{ tag_name: 'v2.1.0', html_url: PAGE('v2.1.0') }], { message: 'API rate limit exceeded' }]) {
    assert.equal(releaseFrom(answer), null, JSON.stringify(answer));
  }
});

test('what is stored is checked again as it is read', () => {
  assert.deepEqual(readState(undefined), { checkedAt: 0, latest: null, dismissed: '' });
  assert.deepEqual(readState({ checkedAt: 5, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '2.0.5' }), {
    checkedAt: 5, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '2.0.5',
  });
  assert.deepEqual(readState({ checkedAt: 'soon', latest: { version: '2.1.0', url: 'https://evil.example/' }, dismissed: 'all' }), { checkedAt: 0, latest: null, dismissed: '' });
});

// --- When to ask ---

test('the check is due once a day: never made, a day old, or stamped in the future', () => {
  assert.ok(checkDue(readState(null), NOW), 'never checked');
  assert.ok(!checkDue({ checkedAt: NOW - DAY + 1 }, NOW), 'within the day');
  assert.ok(checkDue({ checkedAt: NOW - DAY }, NOW), 'a day on');
  assert.ok(checkDue({ checkedAt: NOW + 60_000 }, NOW), 'the clock went back');
});

test('only a copy not from a store asks, only with the setting on, and at most once a day', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const gh = github();
  const check = (options) => checkForUpdate({ storage, fetch: gh.fetch, locks, manifest: UNPACKED, settings: ON, now: NOW, ...options });

  assert.equal(fromStore(STORE), true);
  assert.equal(fromStore(UNPACKED), false);
  await check({ manifest: STORE });
  await check({ settings: { notifyUpdates: false } });
  await check({ manifest: null });
  assert.equal(gh.requests.length, 0, 'a store install, the setting off, or no manifest: nothing asked');
  assert.equal(await stateIn(storage), undefined, 'and nothing stored');

  const state = await check();
  assert.equal(gh.requests.length, 1);
  assert.equal(gh.requests[0].url, RELEASES.api);
  assert.equal(RELEASES.api, 'https://api.github.com/repos/jayjay181818/Narro/releases/latest');
  assert.equal(gh.requests[0].init.credentials, 'omit', 'no cookies');
  assert.equal(gh.requests[0].init.headers, undefined, 'no key, and no header that would need a preflight');
  assert.deepEqual(state, { checkedAt: NOW, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '' });
  assert.deepEqual(await stateIn(storage), state);

  await check({ now: NOW + DAY - 1 });
  assert.equal(gh.requests.length, 1, 'not again the same day');
  await check({ now: NOW + DAY });
  assert.equal(gh.requests.length, 2, 'again a day later');
});

test('pages opening together ask once', async () => {
  const storage = storageArea();
  const locks = inProcessLocks();
  const gh = github();
  await Promise.all([1, 2, 3].map(() => checkForUpdate({ storage, fetch: gh.fetch, locks, manifest: UNPACKED, settings: ON, now: NOW })));
  assert.equal(gh.requests.length, 1);
});

// --- What comes back ---

test('a failure of any kind is silent, counts as the day\'s check, and keeps the release already known', async () => {
  const known = { version: '2.0.5', url: PAGE('v2.0.5') };
  const failures = {
    offline: { error: new TypeError('Failed to fetch') },
    'rate limited': { status: 403, body: { message: 'API rate limit exceeded' } },
    'not found': { status: 404, body: { message: 'Not Found' } },
    'not JSON': { json: async () => { throw new SyntaxError('Unexpected token'); } },
    'not a release': { body: ['v2.1.0'] },
    'a tag that is not a version': { body: { tag_name: 'v2.1.0-beta', html_url: PAGE('v2.1.0-beta') } },
    'a page on another host': { body: { tag_name: 'v2.1.0', html_url: 'https://evil.example/narro/v2.1.0' } },
    'a page in another repository': { body: { tag_name: 'v9.0.0', html_url: 'https://github.com/someone/Narro/releases/tag/v9.0.0' } },
  };
  for (const [what, answer] of Object.entries(failures)) {
    const storage = storageArea();
    await storage.set({ [UPDATE_KEY]: { checkedAt: NOW - 2 * DAY, latest: known, dismissed: '' } });
    const gh = github(answer);
    const check = () => checkForUpdate({ storage, fetch: gh.fetch, locks: inProcessLocks(), manifest: UNPACKED, settings: ON, now: NOW });
    const state = await check(); // never throws
    assert.deepEqual(state, { checkedAt: NOW, latest: known, dismissed: '' }, what);
    await check();
    assert.equal(gh.requests.length, 1, `${what}: not asked again that day`);
  }
});

test('an answer that never comes is given up, and still counts as the day\'s check', async () => {
  const storage = storageArea();
  const fetch = (url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  const state = await checkForUpdate({ storage, fetch, locks: inProcessLocks(), manifest: UNPACKED, settings: ON, now: NOW, timeout: 20 });
  assert.deepEqual(state, { checkedAt: NOW, latest: null, dismissed: '' });
});

// --- What is shown, and "Not now" ---

test('the notice shows only for a newer release than this copy, until "Not now", and again for a newer one', async () => {
  const state = (version, dismissed = '') => readState({ checkedAt: NOW, latest: { version, url: PAGE(`v${version}`) }, dismissed });
  assert.deepEqual(noticeFor({ state: state('2.1.0'), manifest: UNPACKED, settings: ON }), { latest: '2.1.0', current: '2.0.1', url: PAGE('v2.1.0') });
  assert.equal(noticeFor({ state: state('2.0.1'), manifest: UNPACKED, settings: ON }), null, 'the same version');
  assert.equal(noticeFor({ state: state('2.0.0'), manifest: UNPACKED, settings: ON }), null, 'older');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: { version: '2.1.0' }, settings: ON }), null, 'updated since the check');
  assert.equal(noticeFor({ state: state('2.10.0'), manifest: { version: '2.9.0' }, settings: ON }).latest, '2.10.0');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: STORE, settings: ON }), null, 'a store install');
  assert.equal(noticeFor({ state: state('2.1.0'), manifest: UNPACKED, settings: { notifyUpdates: false } }), null, 'turned off');
  assert.equal(noticeFor({ state: state('2.1.0', '2.1.0'), manifest: UNPACKED, settings: ON }), null, 'dismissed');
  assert.equal(noticeFor({ state: state('2.1.0', '2.2.0'), manifest: UNPACKED, settings: ON }), null, 'a later version dismissed');
  assert.equal(noticeFor({ state: state('2.1.1', '2.1.0'), manifest: UNPACKED, settings: ON }).latest, '2.1.1', 'a newer one than dismissed');

  const storage = storageArea();
  const locks = inProcessLocks();
  await storage.set({ [UPDATE_KEY]: { checkedAt: NOW, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '' } });
  await dismissUpdate(storage, '2.1.0', { locks });
  await dismissUpdate(storage, 'everything', { locks }); // not a version: ignored
  assert.deepEqual(await stateIn(storage), { checkedAt: NOW, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '2.1.0' });
  assert.equal(noticeFor({ state: readState(await stateIn(storage)), manifest: UNPACKED, settings: ON }), null);
  // The next day's check finds 2.1.1: shown again.
  const gh = github({ body: { tag_name: 'v2.1.1', html_url: PAGE('v2.1.1') } });
  const next = await checkForUpdate({ storage, fetch: gh.fetch, locks, manifest: UNPACKED, settings: ON, now: NOW + DAY });
  assert.equal(next.dismissed, '2.1.0', 'a check keeps what was dismissed');
  assert.equal(noticeFor({ state: next, manifest: UNPACKED, settings: ON }).latest, '2.1.1');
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

const LATEST = { body: { tag_name: 'v2.1.0', html_url: PAGE('v2.1.0'), name: 'Narro 2.1.0', body: '<img src=x onerror=alert(1)>' } };
const toGithub = (page) => page.record.fetched.filter((url) => url === RELEASES.api);

test('the settings page says a newer version is out, with what\'s new, how to update and "Not now"', async () => {
  const gh = github(LATEST);
  const profile = await browserProfile();
  const page = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !page.$('#update-notice').hidden, 'the notice');
  assert.equal(toGithub(page).length, 1);
  assert.equal(page.$('#update-text').textContent, 'Narro 2.1.0 is out. You have 2.0.1.');
  assert.equal(page.$('#update-whats-new').getAttribute('href'), PAGE('v2.1.0'));
  assert.equal(page.$('#update-whats-new').target, '_blank');
  const how = page.$$('#update-notice a').find((a) => a.textContent === 'How to update');
  assert.equal(how.getAttribute('href'), RELEASES.howToUpdate);
  assert.equal(RELEASES.howToUpdate, 'https://github.com/jayjay181818/Narro#updating');
  assert.equal(page.$('#update-how a').getAttribute('href'), RELEASES.howToUpdate);
  assert.equal(page.$('.update-region').getAttribute('role'), 'status', 'announced when it appears');
  assert.equal(page.$('#update-notice img'), null, 'nothing from the answer but its version and page');

  // The switch, in Shortcuts & help, with what it sends.
  assert.equal(page.$('#update-switch').hidden, false);
  assert.match(page.$('#update-switch').textContent, /Tell me when a new version is out/);
  assert.match(page.$('#update-switch').textContent, /Once a day, when you open Narro, it asks GitHub for the latest version number\. Nothing about you or what you read is sent\./);
  assert.equal(page.$('#section-shortcuts').contains(page.$('#update-switch')), true);
  assert.equal(page.$('[data-key=notifyUpdates]').checked, true);
  assert.equal(page.$('#update-version').textContent, 'You have Narro 2.0.1.');

  page.$('#update-later').click();
  assert.equal(page.$('#update-notice').hidden, true);
  assert.equal(page.document.activeElement, page.$('#content'), 'focus stays on the page');
  await until(async () => (await profile.local.get(UPDATE_KEY))[UPDATE_KEY]?.dismissed === '2.1.0', '"Not now" to be kept');

  // Opened again: not shown, and not asked again today.
  const again = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await wait(100);
  assert.equal(again.$('#update-notice').hidden, true);
  assert.equal(toGithub(again).length, 0);
});

test('the popup has a small line under its footer, opening the release page, with "Not now" too', async () => {
  const gh = github(LATEST);
  const profile = await browserProfile();
  const page = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !page.$('#update-line').hidden, 'the line');
  assert.equal(page.$('#update-link').textContent, 'Narro 2.1.0 is out');
  assert.equal(page.$('#update-link').getAttribute('href'), PAGE('v2.1.0'));
  assert.equal(page.$('.popup').lastElementChild, page.$('#update-line'), 'last of all, under the controls');
  assert.equal(page.$('.popup-foot').nextElementSibling, page.$('#update-line'));

  page.$('#update-link').click();
  assert.equal(page.record.tabsCreated.at(-1).url, PAGE('v2.1.0'));
  assert.equal(page.record.closed, 1);

  // "Not now" in a settings page hides the popup's line as well.
  const settings = await openPage('options.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await until(() => !settings.$('#update-notice').hidden, 'the notice in settings');
  settings.$('#update-later').click();
  await until(() => page.$('#update-line').hidden, 'the popup\'s line to go');

  const later = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: gh.fetch });
  await wait(100);
  assert.equal(later.$('#update-line').hidden, true);
  assert.equal(toGithub(page).length + toGithub(settings).length + toGithub(later).length, 1, 'one request in the day');
});

test('the popup\'s own "Not now" hides the line and keeps focus in the popup', async () => {
  const profile = await browserProfile();
  const page = await openPage('popup.html', { profile, manifest: UNPACKED, fetch: github(LATEST).fetch });
  await until(() => !page.$('#update-line').hidden, 'the line');
  page.$('#update-later').click();
  assert.equal(page.$('#update-line').hidden, true);
  assert.equal(page.document.activeElement, page.$('#settings-link'));
  await until(async () => (await profile.local.get(UPDATE_KEY))[UPDATE_KEY]?.dismissed === '2.1.0', '"Not now" to be kept');
});

test('with the setting off nothing is asked, and nothing shown even with a newer version known', async () => {
  const gh = github(LATEST);
  const profile = await browserProfile({ settings: { notifyUpdates: false } });
  await profile.local.set({ [UPDATE_KEY]: { checkedAt: 0, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '' } });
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

test('a store install never asks: the switch is replaced by a word on why', async () => {
  const gh = github(LATEST);
  const profile = await browserProfile();
  await profile.local.set({ [UPDATE_KEY]: { checkedAt: 0, latest: { version: '2.1.0', url: PAGE('v2.1.0') }, dismissed: '' } });
  const settings = await openPage('options.html', { profile, manifest: STORE, fetch: gh.fetch, hash: '#shortcuts' });
  const popup = await openPage('popup.html', { profile, manifest: STORE, fetch: gh.fetch });
  await wait(100);
  assert.equal(gh.requests.length, 0);
  assert.equal(settings.$('#update-notice').hidden, true);
  assert.equal(popup.$('#update-line').hidden, true);
  assert.equal(settings.$('#update-switch').hidden, true);
  assert.equal(settings.$('#update-how').hidden, true);
  assert.equal(settings.$('#update-store-note').hidden, false);
  assert.match(settings.$('#update-store-note').textContent, /keeps this copy up to date by itself/);
});

test('a page whose Chrome gives no manifest never asks', async () => {
  const gh = github(LATEST);
  const popup = await openPage('popup.html', { fetch: gh.fetch });
  const settings = await openPage('options.html', { fetch: gh.fetch });
  await wait(100);
  assert.equal(gh.requests.length, 0);
  assert.equal(popup.$('#update-line').hidden, true);
  assert.equal(settings.$('#update-notice').hidden, true);
});
