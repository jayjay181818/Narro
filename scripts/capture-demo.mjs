// Captures the real extension for the demo video (store-assets/remotion): a synthetic article read
// aloud by Kokoro in Chrome for Testing, the popup, its voice picker and speed control, and "Start
// from…". Writes PNGs at 2x and a shots.json of element positions into store-assets/remotion/public/shots/.
//
//   npm run build
//   CHROME_FOR_TESTING=/path/to/chrome node scripts/capture-demo.mjs [profile folder]
//
// Kokoro downloads its model (~90 MB, from Hugging Face) on first use; pass a profile folder to keep
// it between runs. Only the article is served, from loopback. Audio is muted; nothing is recorded.
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';

const executablePath = process.env.CHROME_FOR_TESTING;
if (!executablePath) throw new Error('Set CHROME_FOR_TESTING to the Chrome for Testing executable.');
const extensionPath = resolve('dist');
const out = resolve('store-assets/remotion/public/shots');
const profile = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'tellry-demo-'));
mkdirSync(out, { recursive: true });

const article = readFileSync(resolve('store-assets/remotion/capture/article.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(article);
}).listen(0, '127.0.0.1');
await new Promise((done) => server.once('listening', done));
const pageUrl = `http://riverside.example:${server.address().port}/walks/the-mill`;

const VIEW = { width: 1280, height: 720, deviceScaleFactor: 2 };
const LIGHT = [{ name: 'prefers-color-scheme', value: 'light' }];
const SENTENCES = 9; // sentence shots to take while it reads
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const meta = { view: VIEW, sentences: [] };

async function until(check, label, timeout = 180000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const browser = await puppeteer.launch({
  executablePath, headless: true, pipe: true, enableExtensions: true, userDataDir: profile,
  defaultViewport: VIEW,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run', '--host-resolver-rules=MAP riverside.example 127.0.0.1'],
});
try {
  const id = await browser.installExtension(extensionPath);
  const extension = (await browser.extensions()).get(id);
  // Loopback access as if allowed once before, so Read needn't ask (headless Chrome can't answer the prompt).
  const manager = await browser.newPage();
  await manager.goto('chrome://extensions/');
  await manager.evaluate((x) => chrome.developerPrivate.addHostPermission(x, 'http://riverside.example/*'), id);
  await manager.close();

  const control = await browser.newPage();
  await control.goto(`chrome-extension://${id}/manifest.json`);
  const popupUrl = await control.evaluate(() => chrome.runtime.getURL(chrome.runtime.getManifest().action.default_popup));
  await control.evaluate(() => chrome.storage.local.set({ settings: { engine: 'kokoro', rate: 1, kokoro: { voice: 'af_heart', device: 'auto' } } }));
  const readerState = () => control.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState ?? null);

  const page = await browser.newPage();
  await page.emulateMediaFeatures(LIGHT);
  await page.goto(pageUrl);
  await page.evaluate(() => document.fonts.ready);
  const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) });
  await shot('article');

  async function openPopup() {
    await page.bringToFront();
    const target = browser.waitForTarget((t) => t.url() === popupUrl, { timeout: 10000 });
    await page.triggerExtensionAction(extension);
    const popup = await (await target).asPage();
    await popup.emulateMediaFeatures(LIGHT);
    await popup.waitForFunction(() => document.querySelector('#rate-out').textContent !== '' && !document.querySelector('.popup').hasAttribute('aria-busy'));
    await popup.evaluate(() => document.fonts.ready);
    await sleep(400);
    return popup;
  }
  // For pictures, the popup's page in a tab of its own, sized as Chrome sizes the popup (its content,
  // at most 600 px tall) at 2x: Chrome's real popup takes no device-scale emulation. Only the shots
  // use this; reading starts from the real popup. The popup looks for the active tab, so in this tab
  // that lookup answers with the article's tab instead.
  // The article's tab id, as the real popup sees it.
  const probe = await openPopup();
  const articleTab = await probe.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
  await probe.close();
  async function popupView() {
    const view = await browser.newPage();
    await view.evaluateOnNewDocument((tabId) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info, ...rest) => (info?.active && info?.currentWindow ? chrome.tabs.get(tabId).then((t) => [t]) : query(info, ...rest));
    }, articleTab);
    await view.emulateMediaFeatures(LIGHT);
    await view.setViewport({ width: 360, height: 600, deviceScaleFactor: 2 });
    await view.goto(popupUrl);
    await view.waitForFunction(() => document.querySelector('#rate-out').textContent !== '' && !document.querySelector('.popup').hasAttribute('aria-busy'));
    await view.evaluate(() => document.fonts.ready);
    const height = Math.min(600, await view.evaluate(() => Math.ceil(document.body.scrollHeight)));
    await view.setViewport({ width: 360, height, deviceScaleFactor: 2 });
    await sleep(500);
    return view;
  }
  async function popupShot(view, name) {
    await view.screenshot({ path: join(out, `${name}.png`) });
    meta[name] = await view.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  }
  const rects = (target, selectors) => target.evaluate((list) => Object.fromEntries(list.map((s) => {
    const el = document.querySelector(s);
    if (!el) return [s, null];
    const r = el.getBoundingClientRect();
    return [s, { x: r.x, y: r.y, width: r.width, height: r.height }];
  })), selectors);

  // 1. The popup before reading.
  let view = await popupView();
  await popupShot(view, 'popup-idle');
  meta.popupIdleRects = await rects(view, ['#read', '#pick', '#voice', '#rate', '#presets', '#rate-out', '#open-reader']);
  await view.close();

  // 2. Reading, started from the real popup: one shot per sentence, with the real highlight and on-page player.
  let popup = await openPopup();
  await popup.click('#read');
  await until(async () => popup.isClosed() || null, 'the popup to close');
  await page.bringToFront();
  let seen = -1;
  for (let n = 0; n < SENTENCES; n++) {
    const state = await until(async () => {
      const s = await readerState();
      return s?.status === 'playing' && s.sentenceIndex > seen ? s : null;
    }, `sentence after ${seen}`);
    seen = state.sentenceIndex;
    await sleep(700); // let the highlight and any scrolling settle
    await shot(`read-${n}`);
    meta.sentences.push({ shot: `read-${n}`, sentence: state.sentenceIndex, paragraph: state.paragraphIndex, of: state.sentenceCount });
    console.log('sentence', state.sentenceIndex, 'paragraph', state.paragraphIndex);
  }

  // 3. The popup while reading: the voice picker, then a faster speed.
  view = await popupView();
  await popupShot(view, 'popup-reading');
  meta.popupReadingRects = await rects(view, ['#now', '#voice', '#rate', '#presets', '#rate-out']);
  await view.click('#voice');
  await view.waitForSelector('#voice-dialog[open]');
  await sleep(1200);
  await popupShot(view, 'popup-voices');
  meta.voiceDialog = await rects(view, ['#voice-dialog']);
  await view.keyboard.press('Escape');
  await sleep(500);
  const chip = await view.$$eval('#presets button', (buttons) => buttons.findIndex((b) => b.textContent.trim().startsWith('1.5')));
  const button = (await view.$$('#presets button'))[chip];
  meta.speedChip = await button.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  await button.click();
  await sleep(600);
  await popupShot(view, 'popup-speed');
  meta.popupSpeedRects = await rects(view, ['#rate', '#presets', '#rate-out']);
  await view.close();
  await page.bringToFront();
  await sleep(1500);
  await shot('read-fast');

  // 4. "Start from…": stop, then pick a sentence with the mouse.
  await control.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'stop' })).catch(() => {});
  await sleep(800);
  popup = await openPopup();
  await popup.click('#pick');
  await until(async () => popup.isClosed() || null, 'the popup to close for picking');
  await page.bringToFront();
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(500);
  // The first sentence of the fourth paragraph: "That small gap is the whole secret of the place."
  const findTarget = () => [...document.querySelectorAll('article p')].find((el) => el.textContent.startsWith('That small gap'));
  await page.evaluate(`(${findTarget})().scrollIntoView({ block: 'center' })`);
  await sleep(500);
  const point = await page.evaluate(`(() => {
    const p = (${findTarget})();
    const range = document.createRange();
    range.setStart(p.firstChild, 0);
    range.setEnd(p.firstChild, 10);
    const r = range.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await shot('pick-before');
  await page.mouse.move(point.x, point.y);
  await sleep(500);
  await shot('pick-hover');
  meta.pickPoint = point;
  await page.mouse.click(point.x, point.y);
  const picked = await until(async () => { const s = await readerState(); return s?.status === 'playing' ? s : null; }, 'reading from the picked sentence');
  await page.mouse.move(VIEW.width - 4, 4);
  await sleep(900);
  await shot('pick-reading');
  meta.picked = { sentence: picked.sentenceIndex, paragraph: picked.paragraphIndex };
  await control.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'stop' })).catch(() => {});

  // 5. The settings page's voice engines: in-browser and cloud.
  const options = await browser.newPage();
  await options.emulateMediaFeatures(LIGHT);
  await options.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 });
  await options.goto(`chrome-extension://${id}/options.html`);
  await options.waitForSelector('#engine-cards > *');
  await options.evaluate(() => document.fonts.ready);
  await sleep(800);
  const picker = await options.$('.engine-picker');
  await picker.scrollIntoView();
  await sleep(300);
  await picker.screenshot({ path: join(out, 'engines.png') });
  meta.engines = await options.evaluate(() => { const r = document.querySelector('.engine-picker').getBoundingClientRect(); return { width: r.width, height: r.height }; });
  await options.close();

  writeFileSync(join(out, 'shots.json'), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`Wrote the shots and shots.json to ${out}`);
} finally {
  await browser.close();
  server.close();
}
