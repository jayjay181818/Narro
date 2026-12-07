// Real-Chrome check of the notice that a newer release is out (update-check.js), with GitHub faked
// by request interception: nothing reaches GitHub (every other host name resolves to nothing anyway,
// see smoke-kit.mjs), and the answer is the one given here.
//
// What it covers:
// - A copy loaded unpacked asks GitHub once, with no cookies, and the settings page shows the notice
//   ("Narro X is out. You have Y.", What's new, How to update, Not now), in light and dark.
// - The popup shows its line under the footer, and the line moves none of the popup's controls,
//   whether it's there as the popup opens or comes with an answer after.
// - "Not now" hides it on both pages, and it stays hidden on opening them again.
// - Opening the pages again the same day asks nothing.
// - With the setting off (and the day's check due) nothing is asked at all; switched on, it asks.
// - A store install (a manifest with update_url) asks nothing and has no switch.
//
//   node build.mjs && node scripts/smoke-update-notice.mjs [dist] [screenshots-dir]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyExtension, launchWithExtension, wait, whenShown, until } from './smoke-kit.mjs';
import { RELEASES, UPDATE_KEY } from '../src/update-check.js';

const dist = resolve(process.argv[2] || 'dist');
const shots = resolve(process.argv[3] || join(tmpdir(), 'narro-update-shots'));
mkdirSync(shots, { recursive: true });
const step = (text) => console.log(`- ${text}`);

const current = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8')).version;
const [major, minor] = current.split('.').map(Number);
const newer = `${major}.${minor + 1}.0`;
const releaseUrl = `https://github.com/jayjay181818/Narro/releases/tag/v${newer}`;

const asked = []; // every request for RELEASES.api, from any page: { url, credentials, cookie }
const problems = [];

/** A page of Narro's at `path`, with GitHub's API answered here (and every request for it counted). */
async function openFaked(browser, id, path, { width = 1100, height = 900, scheme = 'light' } = {}) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => problems.push(`${path}: ${error.message}`));
  await page.setViewport({ width, height });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    if (request.url() !== RELEASES.api) return request.continue();
    asked.push({ url: request.url(), method: request.method(), headers: request.headers() });
    return request.respond({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ tag_name: `v${newer}`, html_url: releaseUrl, draft: false, prerelease: false, name: `Narro ${newer}` }),
    });
  });
  await page.goto(`chrome-extension://${id}/${path}`, { waitUntil: 'load' });
  return page;
}

const stored = (page) => page.evaluate(async (key) => (await chrome.storage.local.get(key))[key], UPDATE_KEY);
const setNotify = (page, on) => page.evaluate(async (value) => {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, notifyUpdates: value } });
}, on);
const forgetCheck = (page) => page.evaluate((key) => chrome.storage.local.remove(key), UPDATE_KEY);
// Where each of the popup's controls is, to compare with and without the line.
const controlBoxes = (page) => page.evaluate(() => [...document.querySelectorAll('.popup button, .popup input, .popup select')]
  .filter((el) => !el.closest('#update-line') && el.getClientRects().length)
  .map((el) => { const r = el.getBoundingClientRect(); return `${el.id || el.className}:${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}`; }));

// --- A copy loaded unpacked ---
const unpacked = await launchWithExtension(dist);
try {
  console.log(unpacked.version);
  const { browser, id } = unpacked;

  step('settings: one request, no cookies, and the notice');
  const settings = await openFaked(browser, id, 'options.html#shortcuts');
  await whenShown(settings, '#update-notice');
  assert.equal(asked.length, 1, 'asked once');
  assert.equal(asked[0].method, 'GET');
  assert.equal(asked[0].headers.cookie, undefined, 'no cookies');
  assert.equal(asked[0].headers.authorization, undefined, 'no key');
  assert.ok(!asked[0].headers.referer, 'no page address');
  assert.equal(asked[0].headers.origin, `chrome-extension://${id}`, 'the browser names the extension, as on any request from its pages');
  console.log(`  sent: GET ${asked[0].url} with ${Object.keys(asked[0].headers).sort().join(', ')}; origin ${asked[0].headers.origin}, referer ${asked[0].headers.referer}`);
  assert.equal(await settings.$eval('#update-text', (el) => el.textContent), `Narro ${newer} is out. You have ${current}.`);
  assert.equal(await settings.$eval('#update-whats-new', (el) => el.href), releaseUrl);
  assert.deepEqual(await settings.$$eval('#update-notice a, #update-notice button', (els) => els.map((el) => el.textContent.trim())), ["What's new", 'How to update', 'Not now']);
  assert.equal(await settings.$eval('#update-switch', (el) => el.hidden), false);
  assert.equal(await settings.$eval('[data-key=notifyUpdates]', (el) => el.checked), true);
  const state = await stored(settings);
  assert.equal(state.latest.version, newer);
  await settings.screenshot({ path: join(shots, 'settings-light.png') });
  await settings.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await wait(100);
  await settings.screenshot({ path: join(shots, 'settings-dark.png') });
  // The banner's text and buttons are readable in both themes: its background isn't the text's colour.
  const contrast = await settings.$eval('#update-notice', (el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector('p')).color]);
  assert.notEqual(contrast[0], contrast[1]);

  step('popup: the line under the footer, and no control moved by it');
  const popup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await whenShown(popup, '#update-line');
  assert.equal(asked.length, 1, 'not asked again the same day');
  assert.equal(await popup.$eval('#update-link', (el) => el.textContent), `Narro ${newer} is out`);
  assert.equal(await popup.$eval('#update-link', (el) => el.href), releaseUrl);
  const footBottom = await popup.$eval('.popup-foot', (el) => el.getBoundingClientRect().bottom);
  const lineTop = await popup.$eval('#update-line', (el) => el.getBoundingClientRect().top);
  assert.ok(lineTop >= footBottom, 'under the footer');
  await wait(500);
  const withLine = await controlBoxes(popup);
  await popup.screenshot({ path: join(shots, 'popup-light.png') });
  const darkPopup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900, scheme: 'dark' });
  await whenShown(darkPopup, '#update-line');
  await wait(500);
  await darkPopup.screenshot({ path: join(shots, 'popup-dark.png') });
  await darkPopup.close();

  step('"Not now" in settings hides it on both pages, and it stays hidden');
  // A page in the background can leave Puppeteer's calls waiting: the one used comes to the front.
  await settings.bringToFront();
  await settings.click('#update-later');
  await until(async () => (await stored(settings))?.dismissed === newer, '"Not now" to be kept');
  await until(() => popup.$eval('#update-line', (el) => el.hidden), 'the popup line to go');

  assert.equal(await settings.$eval('#update-notice', (el) => el.hidden), true);
  assert.equal(await settings.evaluate(() => document.activeElement?.id), 'content', 'focus stays on the page');
  const withoutLine = await controlBoxes(popup);
  assert.deepEqual(withoutLine, withLine, 'the line moves none of the popup\'s controls');
  await popup.close();
  const popupAgain = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  const settingsAgain = await openFaked(browser, id, 'options.html');
  await wait(1500);
  assert.equal(await popupAgain.$eval('#update-line', (el) => el.hidden), true);
  assert.equal(await settingsAgain.$eval('#update-notice', (el) => el.hidden), true);
  assert.equal(asked.length, 1, 'still one request');
  await Promise.all([popupAgain.close(), settingsAgain.close()]);

  step('the setting off: nothing asked, even with the day\'s check due');
  await setNotify(settings, false);
  await forgetCheck(settings);
  await settings.close();
  const offSettings = await openFaked(browser, id, 'options.html#shortcuts');
  const offPopup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await wait(2000);
  await offSettings.bringToFront();
  assert.equal(asked.length, 1, 'no request with the setting off');
  assert.equal(await offSettings.$eval('[data-key=notifyUpdates]', (el) => el.checked), false);
  assert.equal(await stored(offSettings), undefined, 'nothing stored either');

  step('switched on in settings: the day\'s check is made, and the popup follows');
  await offPopup.bringToFront();
  const beforeAnswer = await controlBoxes(offPopup);
  await offSettings.bringToFront();
  await offSettings.click('[data-key=notifyUpdates]');
  await until(() => asked.length === 2, 'the check once it is on');
  await until(async () => (await stored(offSettings))?.latest?.version === newer, 'the answer to be kept');
  await whenShown(offSettings, '#update-notice');
  await offPopup.bringToFront();
  await whenShown(offPopup, '#update-line');
  assert.deepEqual(await controlBoxes(offPopup), beforeAnswer, 'a line that comes later moves no control');
  await offPopup.close();
  await offSettings.close();
} finally {
  await unpacked.close();
}

// --- A store install: an update_url in its manifest ---
const extension = copyExtension(dist);
const manifestPath = join(extension, 'manifest.json');
writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), update_url: 'https://clients2.google.com/service/update2/crx' }));
const store = await launchWithExtension(dist, { extension });
try {
  const { browser, id } = store;
  step('a store install: nothing asked, no switch, a word on why');
  const before = asked.length;
  const settings = await openFaked(browser, id, 'options.html#shortcuts');
  const popup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await wait(2000);
  await settings.bringToFront();
  assert.equal(await settings.evaluate(() => chrome.runtime.getManifest().update_url), 'https://clients2.google.com/service/update2/crx');
  assert.equal(asked.length, before, 'no request from a store install');
  assert.equal(await settings.$eval('#update-switch', (el) => el.hidden), true);
  assert.equal(await settings.$eval('#update-store-note', (el) => el.hidden), false);
  assert.equal(await popup.$eval('#update-line', (el) => el.hidden), true);
  await settings.screenshot({ path: join(shots, 'settings-store.png') });
} finally {
  await store.close();
  rmSync(extension, { recursive: true, force: true });
}

assert.deepEqual(problems, [], 'no page errors');
console.log(`ok: ${asked.length} requests to the faked GitHub; screenshots in ${shots}`);
