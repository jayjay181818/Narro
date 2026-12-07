// Real-Chrome check of the theme colour, through its normal entrypoints: a colour is clicked on the
// settings page's Display tab, and what the settings page, the popup, the reader view and the player
// on a web page then show is read from their styles and measured in screenshots. The toolbar icon
// can't be photographed, so what the service worker hands Chrome for it is looked at instead (on a
// Chrome whose worker can be reached; on Chrome 116 the same drawing is tried from a page).
// Runs on Chrome 116 (Tellry's minimum) and a current Chrome.
//   node build.mjs && node scripts/smoke-theme.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { ACCENTS, accentCss } from '../src/accent-colours.js';
import { launchWithExtension, openSettings, pixels, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';

const ARTICLE = `<!doctype html><html lang="en"><head><title>Theme check</title>
<style>body { font: 20px/1.8 Georgia, serif; margin: 40px; max-width: 640px; color: #222; background: #fff; }</style></head>
<body><main>
<p>The river bent twice before it reached the old mill. Nobody in the village remembered who had built it.</p>
<p>Another paragraph follows here, with a comma. It ends now.</p></main></body></html>`;

const rgb = (hex) => hex.match(/[0-9a-f]{2}/g).map((h) => parseInt(h, 16));
const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 6);
// How many pixels of `image` are (nearly) `colour`.
function count(image, colour) {
  let hits = 0;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) if (near(image.at(x, y), colour)) hits++;
  return hits;
}
const GREEN = rgb(ACCENTS.green.base);
// Where an element is in its document (a screenshot's clip is measured from the document's corner).
const box = (page, selector) => page.$eval(selector, (el) => {
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left: left + scrollX, top: top + scrollY, right: right + scrollX, bottom: bottom + scrollY };
});
const token = (page, name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
const themeStyle = (page) => page.evaluate(() => document.getElementById('tellry-accent')?.textContent ?? null);
const logo = (page, selector) => page.$eval(selector, (img) => ({ src: img.getAttribute('src'), drawn: img.complete && img.naturalWidth > 0 }));
const tabIcon = (page) => page.evaluate(() => document.querySelector('link[rel="icon"]')?.getAttribute('href') ?? null);
const choice = (name) => `label.swatch:has(input[name="display-accent"][value="${name}"])`;
const scheme = (page, value) => page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }]);
const savedAccent = (page) => page.evaluate(async () => (await chrome.storage.local.get('settings')).settings.display?.accent);

const server = await startServer({ '/article.html': { body: ARTICLE } });
const chrome = await launchWithExtension(process.argv[2] || 'dist');
const problems = [];
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const settings = await openSettings(browser, id, {
    engine: 'localServer', autoScroll: false, localServer: { baseUrl: `${server.origin}/v1`, model: 'kokoro', voice: 'af_heart' },
  }, { query: '#display' });
  settings.on('pageerror', (error) => problems.push(`settings: ${error.message}`));
  const open = async (path, name) => {
    const page = await browser.newPage();
    page.on('pageerror', (error) => problems.push(`${name}: ${error.message}`));
    await scheme(page, 'light');
    await page.goto(`chrome-extension://${id}/${path}`, { waitUntil: 'load' });
    await wait(600);
    return page;
  };
  await scheme(settings, 'light'); // whatever this computer is set to
  const popup = await open('popup.html', 'popup');
  const reader = await open('reader.html', 'reader');

  // The service worker's calls to chrome.action.setIcon, where its console can be reached (not on 116).
  const target = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'));
  const reach = async () => {
    const worker = await target.worker();
    await worker.evaluate(() => {
      globalThis.__icons = [];
      const setIcon = chrome.action.setIcon.bind(chrome.action);
      chrome.action.setIcon = (details) => {
        globalThis.__icons.push(details);
        return setIcon(details);
      };
    });
    return worker;
  };
  const worker = await Promise.race([reach(), wait(5000).then(() => null)]).catch(() => null);
  // What the worker gave Chrome, each as { path } or, per size, a few of its pixels (RGBA).
  const icons = () => worker.evaluate(() => globalThis.__icons.map((details) => (details.path ? { path: details.path } : Object.fromEntries(
    Object.entries(details.imageData).map(([size, image]) => {
      const at = (x, y) => [...image.data.slice((Math.floor(y * image.height) * image.width + Math.floor(x * image.width)) * 4, (Math.floor(y * image.height) * image.width + Math.floor(x * image.width)) * 4 + 4)];
      return [size, { width: image.width, height: image.height, corner: at(0, 0), tile: at(0.5, 0.04), sheet: at(0.75, 0.2) }];
    }),
  ))));

  // Reading on a web page, paused, so the player is there to look at.
  const article = await browser.newPage();
  await article.setViewport({ width: 1000, height: 700 });
  await article.goto(`${server.origin}/article.html`);
  const tabId = await tabIdOf(settings, `${server.origin}/article.html`);
  assert.deepEqual(await settings.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'toggle' }), tabId), { ok: true });
  await until(() => article.evaluate(() => !!document.getElementById('ai-reader-host') && CSS.highlights.has('ai-reader-sentence')), 'the player on the page');
  await settings.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'toggle' }), tabId); // pauses
  await wait(600);
  const player = async () => pixels(article, await box(article, '#ai-reader-host'));

  // Green, as installed: nothing added anywhere.
  await settings.bringToFront();
  const section = await settings.$eval('#section-display', (el) => ({
    shown: el.offsetParent !== null,
    legend: el.querySelector('input[name="display-accent"]').closest('fieldset').querySelector('legend').textContent,
    choices: [...el.querySelectorAll('input[name="display-accent"]')].map((input) => `${input.value}:${input.checked}`),
  }));
  assert.deepEqual(section, { shown: true, legend: 'Theme colour', choices: ['green:true', 'teal:false', 'blue:false', 'purple:false', 'pink:false', 'graphite:false'] });
  for (const [name, { base }] of Object.entries(ACCENTS)) {
    const swatch = await pixels(settings, await box(settings, `${choice(name)} .sw`));
    assert.ok(count(swatch, rgb(base)) > 100, `${name}'s swatch is its colour`);
  }
  await settings.click('input[data-key="display.ruler"]'); // a switch turned on, to see its colour
  await until(async () => (await settings.evaluate(async () => (await chrome.storage.local.get('settings')).settings.display.ruler)) === true, 'the switch saved');
  await wait(400);
  for (const page of [settings, popup, reader]) assert.deepEqual([await themeStyle(page), await tabIcon(page)], [null, null]);
  assert.equal(await token(settings, '--green'), ACCENTS.green.base);
  const greenSwitch = await pixels(settings, await box(settings, 'input[data-key="display.ruler"]'));
  const greenPlayer = await player();
  assert.ok(count(greenSwitch, GREEN) > 100 && count(greenPlayer, GREEN) > 200, `green switch and player to begin with (${count(greenSwitch, GREEN)} and ${count(greenPlayer, GREEN)} pixels)`);
  console.log('Green: nothing added to the pages; the switch and the player are green');

  for (const name of ['purple', 'graphite']) {
    const { base, text, textDark } = ACCENTS[name];
    const colour = rgb(base);
    await settings.bringToFront();
    await settings.click(choice(name));
    await until(async () => (await savedAccent(settings)) === name, `${name} saved`);
    await wait(500);

    // The settings page, the popup and the reader view.
    assert.equal(await themeStyle(settings), accentCss(name));
    assert.equal(await themeStyle(popup), accentCss(name), 'the popup follows');
    assert.equal(await themeStyle(reader), accentCss(name, 'reader'), 'the reader view follows');
    assert.deepEqual([await token(settings, '--green'), await token(settings, '--green-text'), await token(popup, '--green')], [base, text, base]);
    assert.deepEqual([await token(reader, '--accent'), await token(reader, '--quote')], [text, base]);
    assert.equal(await settings.evaluate(() => localStorage.getItem('tellry.accent')), name);
    const onSwitch = await pixels(settings, await box(settings, 'input[data-key="display.ruler"]'));
    assert.ok(count(onSwitch, colour) > 100 && count(onSwitch, GREEN) === 0, `the switch is ${name}`);
    const selected = await settings.$eval('#tab-display', (tab) => getComputedStyle(tab.querySelector('svg')).color);
    assert.equal(selected, `rgb(${rgb(text).join(', ')})`, "the selected tab's icon");

    // The logo: redrawn, and really drawn (a data: image, allowed by the pages' policy).
    for (const [page, selector] of [[settings, '.wordmark img.logo'], [popup, '.wordmark img.logo'], [reader, '.reader-brand img']]) {
      const image = await logo(page, selector);
      assert.ok(image.src.startsWith('data:image/svg+xml,') && image.drawn, `the logo is drawn in ${name}`);
      assert.equal(await tabIcon(page), image.src, "the tab's icon is the same drawing");
      const shot = await pixels(page, await box(page, selector));
      assert.ok(count(shot, colour) > 60 && count(shot, GREEN) === 0, `the logo's page is ${name}`);
    }

    // Dark mode: the lighter text colour.
    for (const page of [settings, reader]) await scheme(page, 'dark');
    assert.deepEqual([await token(settings, '--green-text'), await token(settings, '--green'), await token(reader, '--accent')], [textDark, base, textDark]);
    for (const page of [settings, reader]) await scheme(page, 'light');

    // The player on the web page, in its own shadow tree.
    const shot = await player();
    assert.ok(count(shot, colour) > 200 && count(shot, GREEN) === 0, `the player is ${name} (${count(shot, colour)} pixels)`);
    assert.ok(!(await article.evaluate(() => [...document.querySelectorAll('style')].some((style) => style.textContent.includes('--green')))), "nothing of it in the page's own styles");

    // The toolbar icon the worker drew.
    if (worker) {
      const drawn = (await until(async () => ((await icons()).length ? icons() : null), 'the worker drawing the icon')).at(-1);
      assert.deepEqual(Object.keys(drawn), ['16', '32']);
      for (const [size, image] of Object.entries(drawn)) {
        assert.deepEqual([image.width, image.height], [Number(size), Number(size)]);
        assert.equal(image.corner[3], 0, 'the corner is clear (a rounded tile)');
        assert.ok(near(image.tile.slice(0, 3), [0x1a, 0x19, 0x17]) && image.tile[3] === 255, `the tile is ink at ${size} px (${image.tile})`);
        assert.ok(near(image.sheet.slice(0, 3), colour) && image.sheet[3] === 255, `the page is ${name} at ${size} px (${image.sheet})`);
      }
    }
    console.log(`${name}: settings, popup, reader view, logo${worker ? ', player and toolbar icon' : ' and player'} follow`);
  }

  // A settings page opened afresh starts in the colour (remembered by the page, then the settings).
  const again = await open('options.html#display', 'settings, opened again');
  assert.equal(await themeStyle(again), accentCss('graphite'));
  await again.close();

  // Back to green: everything added goes away again.
  await settings.bringToFront();
  await settings.click(choice('green'));
  await until(async () => (await savedAccent(settings)) === 'green', 'green saved');
  await wait(500);
  for (const page of [settings, popup, reader]) assert.equal(await themeStyle(page), null);
  assert.deepEqual([await token(settings, '--green'), await token(reader, '--quote')], [ACCENTS.green.base, ACCENTS.green.base]);
  assert.equal((await logo(popup, '.wordmark img.logo')).src, 'icons/tellry.svg');
  assert.equal(await tabIcon(settings), 'icons/icon-32.png', "the settings tab's icon is the packaged one again");
  assert.equal(await settings.evaluate(() => localStorage.getItem('tellry.accent')), null);
  const shot = await player();
  assert.ok(count(shot, GREEN) > 200 && count(shot, rgb(ACCENTS.graphite.base)) === 0, 'the player is green again');
  if (worker) assert.deepEqual((await icons()).at(-1), { path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } }, 'the packaged toolbar icon again');
  console.log(`Green again: the pages${worker ? ', the player and the toolbar icon' : ' and the player'} are as packaged`);

  // Where the worker can't be reached (Chrome 116): what it uses to draw is there, and Chrome takes
  // an icon drawn that way.
  if (!worker) {
    const drawn = await settings.evaluate(async () => {
      const canvas = new OffscreenCanvas(32, 32);
      const ctx = canvas.getContext('2d');
      ctx.beginPath();
      ctx.roundRect(0, 0, 32, 32, 8);
      ctx.fill();
      await chrome.action.setIcon({ imageData: { 32: ctx.getImageData(0, 0, 32, 32) } });
      await chrome.action.setIcon({ path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
      return true;
    });
    assert.equal(drawn, true);
    console.log("The worker's console can't be reached on this Chrome: a drawn icon is accepted (OffscreenCanvas, roundRect, setIcon)");
  }

  assert.deepEqual(problems, [], 'no page errors');
  console.log('OK');
} finally {
  await chrome.close();
  await server.close();
}
