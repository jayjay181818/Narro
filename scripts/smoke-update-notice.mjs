// Real-Chrome check of the notice that a newer release is out (update-check.js, update-frame.js), with
// GitHub faked by request interception: nothing reaches GitHub (every other host name resolves to
// nothing anyway, see smoke-kit.mjs), and the answer is the one given here.
//
// What it covers:
// - A new install asks nothing the day it first opens.
// - With the day's check due, the request goes from the sandboxed frame: `Origin: null`, and no
//   header carries the extension's ID, a cookie, a key or a page address. The frame is gone after.
// - The settings page shows the notice ("Tellry X is out. You have Y.", What's new, How to update,
//   Not now) and says it for screen readers, in light and dark, wide and narrow (no sideways scroll at
//   390 or 320 pixels). Updates has the switch, Check now (whose answer shows beside it) and How to
//   update.
// - The popup shows its line under the footer, and the line moves none of the popup's controls,
//   whether it's there as the popup opens or comes with an answer after.
// - "Not now" hides it on both pages, and it stays hidden on opening them again, the same day.
// - With the switch off (and the day's check due) nothing is asked at all; switched on, it asks.
// - The popup opened alone makes the day's check from its frame, and a slow answer's line moves
//   nothing.
// - A store install (a manifest with update_url) asks nothing and has no switch.
//
//   node build.mjs && node scripts/smoke-update-notice.mjs [dist] [screenshots-dir]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyExtension, launchWithExtension, wait, whenShown, until } from './smoke-kit.mjs';
import { RELEASES, UPDATE_KEY, CHECK_EVERY } from '../src/update-check.js';

const dist = resolve(process.argv[2] || 'dist');
const shots = resolve(process.argv[3] || join(tmpdir(), 'narro-update-shots'));
mkdirSync(shots, { recursive: true });
const step = (text) => console.log(`- ${text}`);

const current = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8')).version;
const [major, minor] = current.split('.').map(Number);
const newer = `${major}.${minor + 1}.0`;
const releaseUrl = `https://github.com/jayjay181818/Tellry/releases/tag/v${newer}`;

const asked = []; // every request for RELEASES.api, from any page or frame: { url, method, headers, frame }
const problems = [];
let answerAfter = 0; // ms the faked GitHub takes to answer

/** A page of Tellry's at `path`, with GitHub's API answered here (and every request for it counted). */
async function openFaked(browser, id, path, { width = 1100, height = 900, scheme = 'light' } = {}) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => problems.push(`${path}: ${error.message}`));
  await page.setViewport({ width, height });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    if (request.url() !== RELEASES.api) return request.continue();
    asked.push({ url: request.url(), method: request.method(), headers: request.headers(), frame: request.frame()?.url() });
    if (answerAfter) await wait(answerAfter);
    return request.respond({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      // GitHub's own address for the release is ignored: Tellry makes it from the tag.
      body: JSON.stringify({ tag_name: `v${newer}`, html_url: 'https://github.com/jayjay181818/Tellry/releases/tag/v1.0.0', draft: false, prerelease: false, name: `Tellry ${newer}` }),
    });
  });
  await page.goto(`chrome-extension://${id}/${path}`, { waitUntil: 'load' });
  return page;
}

const stored = (page) => page.evaluate(async (key) => (await chrome.storage.local.get(key))[key], UPDATE_KEY);
const store = (page, value) => page.evaluate((key, state) => chrome.storage.local.set({ [key]: state }), UPDATE_KEY, value);
// This version's check, made a day ago: the next page to open asks.
const due = () => ({ checkedAt: Date.now() - CHECK_EVERY - 1000, seen: current, latest: null, dismissed: '' });
const setNotify = (page, on) => page.evaluate(async (value) => {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, notifyUpdates: value } });
}, on);
// Where each of the popup's controls is, to compare with and without the line.
const controlBoxes = (page) => page.evaluate(() => [...document.querySelectorAll('.popup button, .popup input, .popup select')]
  .filter((el) => !el.closest('#update-line') && el.getClientRects().length)
  .map((el) => { const r = el.getBoundingClientRect(); return `${el.id || el.className}:${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}`; }));
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

// --- A copy loaded unpacked ---
const unpacked = await launchWithExtension(dist);
try {
  console.log(unpacked.version);
  const { browser, id } = unpacked;

  step('a new install: its day starts, nothing asked');
  const first = await openFaked(browser, id, 'options.html');
  await until(async () => (await stored(first))?.seen === current, 'the day to start');
  await wait(500);
  assert.equal(asked.length, 0, 'nothing asked the day it first opens');
  await store(first, due());
  await first.close();

  step('settings: one request, from the sandboxed frame, with nothing that names this copy');
  const settings = await openFaked(browser, id, 'options.html#shortcuts');
  await whenShown(settings, '#update-notice');
  assert.equal(asked.length, 1, 'asked once');
  const [request] = asked;
  assert.equal(request.method, 'GET');
  assert.equal(request.frame, `chrome-extension://${id}/update-frame.html`, 'from the frame');
  assert.equal(request.headers.origin, 'null', 'an opaque origin, not the extension\'s');
  for (const [name, value] of Object.entries(request.headers)) assert.ok(!value.includes(id), `${name} doesn't carry the extension's ID`);
  for (const name of ['cookie', 'authorization', 'referer']) assert.ok(!request.headers[name], `no ${name}`);
  console.log(`  sent: GET ${request.url} with ${Object.keys(request.headers).sort().join(', ')}; origin ${request.headers.origin}`);
  await until(() => settings.evaluate(() => !document.querySelector('iframe')), 'the frame to go');
  assert.equal(await settings.$eval('#update-text', (el) => el.textContent), `Tellry ${newer} is out. You have ${current}.`);
  assert.equal(await settings.$eval('#update-whats-new', (el) => el.href), releaseUrl, 'made from the tag');
  assert.deepEqual(await settings.$$eval('#update-notice a, #update-notice button', (els) => els.map((el) => el.textContent.trim())), ["What's new", 'How to update', 'Not now']);
  assert.equal(await settings.$eval('#update-said', (el) => el.textContent), `Tellry ${newer} is out.`, 'said for screen readers');
  assert.equal(await settings.$eval('#update-asks', (el) => el.hidden), false);
  assert.equal(await settings.$eval('[data-key=notifyUpdates]', (el) => el.checked), true);
  assert.equal((await stored(settings)).latest.tag, `v${newer}`);
  await settings.screenshot({ path: join(shots, 'settings-light.png') });
  await settings.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await wait(100);
  await settings.screenshot({ path: join(shots, 'settings-dark.png') });
  // The banner's text and buttons are readable in both themes: its background isn't the text's colour.
  const contrast = await settings.$eval('#update-notice', (el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector('p')).color]);
  assert.notEqual(contrast[0], contrast[1]);

  step('narrow windows: the banner and Updates wrap, with nothing off the side');
  for (const width of [390, 320]) {
    await settings.setViewport({ width, height: 900 });
    await wait(150);
    assert.ok(await sideways(settings) <= 0, `no sideways scroll at ${width}px`);
    const actions = await settings.$$eval('#update-notice .b-actions > *', (els) => els.map((el) => el.getBoundingClientRect().right));
    assert.ok(actions.every((right) => right <= width), `every action in view at ${width}px`);
    await settings.screenshot({ path: join(shots, `settings-${width}-dark.png`) });
  }
  await settings.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await settings.setViewport({ width: 390, height: 900 });
  await wait(400); // the buttons' colours ease into the light theme
  await settings.screenshot({ path: join(shots, 'settings-390-light.png') });
  await settings.setViewport({ width: 1100, height: 900 });

  step('Check now: asks again at once, and says what it found beside the button');
  await settings.$eval('#update-check', (el) => el.scrollIntoView({ block: 'center' }));
  await settings.focus('#update-check');
  await settings.keyboard.press('Enter');
  await until(async () => (await settings.$eval('#update-check-status', (el) => el.textContent)).startsWith(`Tellry ${newer}`), 'the answer');
  assert.equal(asked.length, 2, 'asked at once, though the day\'s check is done');
  assert.equal(await settings.$eval('#update-check-status', (el) => el.textContent), `Tellry ${newer} is out. What's new`);
  assert.equal(await settings.$eval('#update-check-status a', (el) => el.href), releaseUrl);
  assert.equal(await settings.evaluate(() => document.activeElement?.id), 'update-check', 'the focus stays on the button');
  const updates = await settings.$('#update-asks');
  await updates.evaluate((el) => el.closest('.group').scrollIntoView({ block: 'center' }));
  await (await updates.evaluateHandle((el) => el.closest('.group'))).screenshot({ path: join(shots, 'updates-light.png') });
  await settings.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await wait(100);
  await (await updates.evaluateHandle((el) => el.closest('.group'))).screenshot({ path: join(shots, 'updates-dark.png') });
  await settings.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  step('popup: the line under the footer, and no control moved by it');
  const popup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await whenShown(popup, '#update-line');
  assert.equal(asked.length, 2, 'not asked again the same day');
  assert.equal(await popup.$eval('#update-link', (el) => el.textContent), `Tellry ${newer} is out`);
  assert.equal(await popup.$eval('#update-link', (el) => el.href), releaseUrl);
  assert.equal(await popup.$eval('#update-said', (el) => el.textContent), '', 'known as it opened: shown, not said');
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
  await settings.$eval('#update-later', (el) => el.scrollIntoView({ block: 'center' }));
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
  assert.equal(asked.length, 2, 'no more requests');
  await Promise.all([popupAgain.close(), settingsAgain.close()]);

  step('the switch off: nothing asked, even with the day\'s check due');
  await setNotify(settings, false);
  await store(settings, due());
  await settings.close();
  const offSettings = await openFaked(browser, id, 'options.html#shortcuts');
  const offPopup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await wait(2000);
  await offSettings.bringToFront();
  assert.equal(asked.length, 2, 'no request with the switch off');
  assert.equal(await offSettings.$eval('[data-key=notifyUpdates]', (el) => el.checked), false);
  assert.equal((await stored(offSettings)).latest, null, 'nothing found, nothing stored');

  step('switched on in settings: the day\'s check is made, and the popup follows');
  await offPopup.bringToFront();
  const beforeAnswer = await controlBoxes(offPopup);
  await offSettings.bringToFront();
  await offSettings.click('[data-key=notifyUpdates]');
  await until(() => asked.length === 3, 'the check once it is on');
  await until(async () => (await stored(offSettings))?.latest?.version === newer, 'the answer to be kept');
  await whenShown(offSettings, '#update-notice');
  await offPopup.bringToFront();
  await whenShown(offPopup, '#update-line');
  assert.equal(await offPopup.$eval('#update-said', (el) => el.textContent), `Tellry ${newer} is out.`, 'found while open: said');
  assert.deepEqual(await controlBoxes(offPopup), beforeAnswer, 'a line that comes later moves no control');
  await offPopup.close();
  await store(offSettings, due());
  await offSettings.close();

  step('the popup alone makes the day\'s check: from its frame, and the line comes without moving a control');
  answerAfter = 1500;
  const alone = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await until(() => asked.length === 4, 'the popup to ask');
  assert.equal(asked[3].frame, `chrome-extension://${id}/update-frame.html`, 'from the frame');
  assert.equal(asked[3].headers.origin, 'null');
  for (const [name, value] of Object.entries(asked[3].headers)) assert.ok(!value.includes(id), `${name} doesn't carry the extension's ID`);
  assert.equal(await alone.$eval('#update-line', (el) => el.hidden), true, 'nothing shown before the answer');
  await wait(300);
  const waitingBoxes = await controlBoxes(alone);
  await whenShown(alone, '#update-line');
  assert.equal(await alone.$eval('#update-said', (el) => el.textContent), `Tellry ${newer} is out.`, 'said as it comes');
  assert.deepEqual(await controlBoxes(alone), waitingBoxes, 'no control moved');
  await until(() => alone.evaluate(() => !document.querySelector('iframe')), 'the frame to go');
  answerAfter = 0;
  await alone.close();
} finally {
  await unpacked.close();
}

// --- A store install: an update_url in its manifest ---
const extension = copyExtension(dist);
const manifestPath = join(extension, 'manifest.json');
writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), update_url: 'https://clients2.google.com/service/update2/crx' }));
const storeInstall = await launchWithExtension(dist, { extension });
try {
  const { browser, id } = storeInstall;
  step('a store install: nothing asked, no switch, a word on why');
  const before = asked.length;
  const settings = await openFaked(browser, id, 'options.html#shortcuts');
  await store(settings, due());
  const popup = await openFaked(browser, id, 'popup.html', { width: 420, height: 900 });
  await wait(2000);
  await settings.bringToFront();
  assert.equal(await settings.evaluate(() => chrome.runtime.getManifest().update_url), 'https://clients2.google.com/service/update2/crx');
  assert.equal(asked.length, before, 'no request from a store install');
  assert.equal(await settings.$eval('#update-asks', (el) => el.hidden), true);
  assert.equal(await settings.$eval('#update-store-note', (el) => el.hidden), false);
  assert.equal(await popup.$eval('#update-line', (el) => el.hidden), true);
  await settings.screenshot({ path: join(shots, 'settings-store.png') });
} finally {
  await storeInstall.close();
  rmSync(extension, { recursive: true, force: true });
}

assert.deepEqual(problems, [], 'no page errors');
console.log(`ok: ${asked.length} requests to the faked GitHub; screenshots in ${shots}`);
