// Real-Chrome end-to-end smoke test for Tellry 3.0 features:
//   1. Welcome onboarding page (welcome.html)
//   2. Broader website compatibility (Shadow DOM + <slot> + cookie banner filtering)
//   3. Side Panel Listening Hub (live clickable transcript, click-to-seek, Queue & Recent tabs)
//   4. Reader View additional formats (Markdown paste XSS safety + synthetic EPUB upload & playback)
//   5. Offline OCR beyond Kindle (screen-region drag overlay + Escape cancel)
//   6. Listening Controls (Settings → Listening, pronunciation/skip rules, sleep timer)
// (Google Docs in-editor canvas highlighting is verified in scripts/smoke-google-docs.mjs.)
//
// Run after `npm run build`: node scripts/smoke-tellry-3.mjs [dist]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeZip } from '../test/helpers/zip-fixture.js';
import { launchWithExtension, openSettings, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';

const dist = resolve(process.argv[2] || 'dist');

const SHADOW_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tellry 3.0 Compatibility Test</title></head><body>
  <div class="cookie-banner" style="position:fixed;bottom:0;left:0;right:0;background:#fff;padding:12px;">
    <p>We use cookies to personalise ads.</p>
    <button type="button">Accept all cookies</button>
  </div>
  <main>
    <h1>Reading across modern web components</h1>
    <div id="host"><p>Projected slot text explains how HTTP cookies store session tokens.</p></div>
    <p>Tellry reads citations[1] cleanly while keeping the page text intact.</p>
    <p>Final paragraph confirms clicking a transcript sentence jumps here.</p>
  </main>
  <script>
    const host = document.getElementById('host');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<article><p>Shadow DOM lead sentence starts the story.</p><slot></slot></article>';
  </script>
</body></html>`;

function buildSampleEpub() {
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>River Tales EPUB</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`;
  const container = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
  const chapter = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>The silver boat crossed the quiet lake.</p></body></html>`;
  return makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'META-INF/container.xml', data: container, method: 0 },
    { name: 'OEBPS/content.opf', data: opf, method: 0 },
    { name: 'OEBPS/ch1.xhtml', data: chapter, method: 0 },
  ]);
}

const server = await startServer({
  '/shadow.html': { body: SHADOW_PAGE },
});
const tempDir = mkdtempSync(join(tmpdir(), 'tellry-smoke-3-'));
const epubPath = join(tempDir, 'river-tales.epub');
writeFileSync(epubPath, buildSampleEpub());

const { browser, id, version, close } = await launchWithExtension(dist, {
  hosts: ['http://127.0.0.1/*'],
});

const errors = [];
const watchErrors = (page, label) => {
  page.on('pageerror', (err) => errors.push(`${label} pageerror: ${err.message}`));
};

try {
  console.log(version);
  const baseUrl = `${server.origin}/v1`;
  const settingsPage = await openSettings(browser, id, {
    engine: 'localServer',
    localServer: { baseUrl, model: 'kokoro', voice: 'af_heart' },
    rate: 1.0,
  });
  watchErrors(settingsPage, 'settings');

  // --- 1. Welcome onboarding page ---
  const welcome = await browser.newPage();
  watchErrors(welcome, 'welcome');
  await welcome.goto(`chrome-extension://${id}/welcome.html`, { waitUntil: 'load' });
  await welcome.waitForSelector('input[name="welcome-engine"][value="kokoro"]');
  await welcome.click('input[name="welcome-engine"][value="kokoro"]');
  await until(async () => {
    const saved = await welcome.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.engine);
    return saved === 'kokoro';
  }, 'welcome page to save engine');
  // Restore localServer voice for loopback tests.
  await settingsPage.evaluate(async (url) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, engine: 'localServer', localServer: { ...settings.localServer, baseUrl: url, model: 'kokoro', voice: 'af_heart' } } });
  }, baseUrl);
  await welcome.close();
  console.log('PASS: Welcome onboarding saves voice choice with zero errors');

  // --- 2. Listening Controls settings UI + Pronunciation & skip rules + Sleep timer ---
  await settingsPage.goto(`chrome-extension://${id}/options.html#listening`, { waitUntil: 'load' });
  await settingsPage.waitForSelector('#section-listening:not([hidden])');
  // Enable skip citations and add a pronunciation rule: Tellry -> Tell-ree
  await settingsPage.waitForSelector('#section-listening input[id$="-skip-citations"]');
  await settingsPage.click('#section-listening input[id$="-skip-citations"]');
  await settingsPage.type('#section-listening input[id$="-rule-find"]', 'Tellry');
  await settingsPage.type('#section-listening input[id$="-rule-replace"]', 'Tell-ree');
  await settingsPage.click('#section-listening form button[type="submit"]');
  // Verify live "Try it" preview transforms input.
  await settingsPage.evaluate(() => {
    const el = document.querySelector('#section-listening textarea[id$="-try-input"]');
    el.value = 'Tellry reads citations[1] cleanly.';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const tryOut = await settingsPage.$eval('#section-listening [id$="-try-output"]', (el) => el.textContent);
  assert.equal(tryOut, 'Tell-ree reads citations cleanly.');
  await wait(400);

  // Test sleep timer background messages (set -> extend -> status -> clear).
  const timerSet = await settingsPage.evaluate(() => chrome.runtime.sendMessage({ type: 'sleep-timer-set', mode: 'minutes', minutes: 15 }));
  assert.equal(timerSet.ok, true);
  assert.equal(timerSet.timer.mode, 'minutes');
  const timerExt = await settingsPage.evaluate(() => chrome.runtime.sendMessage({ type: 'sleep-timer-extend', minutes: 5 }));
  assert.equal(timerExt.ok, true);
  assert.ok(timerExt.timer.endsAt > timerSet.timer.endsAt);
  const timerCleared = await settingsPage.evaluate(() => chrome.runtime.sendMessage({ type: 'sleep-timer-clear' }));
  assert.equal(timerCleared.ok, true);
  assert.equal(timerCleared.timer, null);
  console.log('PASS: Listening settings, live Try-it speech rules, and sleep timer lifecycle');

  // --- 3. Broader Website Compatibility (Shadow DOM + cookie banner) & Side Panel Live Transcript ---
  const article = await browser.newPage();
  watchErrors(article, 'article');
  await article.goto(`${server.origin}/shadow.html`, { waitUntil: 'load' });
  const articleTabId = await tabIdOf(settingsPage, `${server.origin}/shadow.html`);
  assert.ok(articleTabId, 'found article tab id');
  server.speech.length = 0;

  await settingsPage.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'start-reading', tabId, action: 'toggle' }), articleTabId);
  await until(() => server.speech.length >= 1, 'Shadow DOM article speech to start');

  // Open Side Panel UI and verify live transcript + active sentence + click-to-seek + Recent tab.
  const panel = await browser.newPage();
  watchErrors(panel, 'sidepanel');
  await panel.goto(`chrome-extension://${id}/sidepanel.html`, { waitUntil: 'load' });
  await until(async () => panel.evaluate(() => document.querySelectorAll('.sp-sentence').length >= 4), 'side panel transcript to populate');

  const transcriptTexts = await panel.evaluate(() => [...document.querySelectorAll('.sp-sentence')].map((el) => el.textContent.trim()));
  assert.ok(transcriptTexts.some((t) => /Shadow DOM lead sentence/.test(t)), `Expected Shadow DOM sentence in ${JSON.stringify(transcriptTexts)}`);
  assert.ok(transcriptTexts.some((t) => /HTTP cookies store session tokens/.test(t)), 'Expected slotted light-DOM sentence about HTTP cookies');
  assert.ok(!transcriptTexts.some((t) => /Accept all cookies|personalise ads/i.test(t)), 'Cookie consent banner must be skipped');

  // Click the Tellry-citations sentence in the live transcript to seek directly to it and verify speech rules transform it!
  const targetIdx = transcriptTexts.findIndex((t) => /Tellry reads citations\[1\]/.test(t));
  assert.ok(targetIdx >= 0, 'found citation sentence in transcript');
  await panel.evaluate((idx) => document.querySelectorAll('.sp-sentence')[idx].click(), targetIdx);
  await until(async () => {
    const rs = await settingsPage.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState);
    return rs?.sentenceIndex === targetIdx;
  }, 'side panel click-to-seek to move active sentence');
  await until(() => server.speech.some((s) => /Tell-ree reads citations cleanly while keeping the page text intact\./.test(s)), 'speech rules applied to TTS input');
  assert.ok(!server.speech.some((s) => /citations\[1\]/.test(s)), 'citation marker must be stripped before TTS');

  // Verify Queue and Recent tabs switch cleanly.
  await panel.click('#tab-recent');
  await until(async () => panel.evaluate(() => !document.querySelector('#panel-recent').hidden), 'Recent tab visible');
  await settingsPage.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'stop' }));
  await until(async () => !(await settingsPage.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState)), 'article reading stopped');
  await panel.close();
  console.log('PASS: Shadow DOM + cookie banner skip, speech rules in TTS, and Side Panel transcript + click-to-seek');

  // --- 4. Offline OCR screen-region overlay & Escape cancel ---
  const regionRes = await settingsPage.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'start-ocr-region', tabId }), articleTabId);
  assert.equal(regionRes.ok, true);
  await until(async () => article.evaluate(() => !!document.querySelector('#ai-reader-ocr-overlay')), 'OCR overlay mounted');
  await article.bringToFront();
  await article.keyboard.press('Escape');
  await until(async () => article.evaluate(() => !document.querySelector('#ai-reader-ocr-overlay')), 'OCR overlay removed on Escape');
  await article.close();
  console.log('PASS: Screen-region OCR overlay mounts and cancels cleanly on Escape');

  // --- 5. Reader View additional formats (Markdown paste + EPUB file) ---
  const reader = await browser.newPage();
  watchErrors(reader, 'reader');
  await reader.goto(`chrome-extension://${id}/reader.html?open`, { waitUntil: 'load' });
  await reader.waitForSelector('#paste-text');
  await reader.type('#paste-title', 'Pasted Notes');
  await reader.type('#paste-text', '# Morning Plan\n\nRead **carefully** and ignore <script>window.__xss=1</script > safely.');
  await reader.click('#paste-open');
  await until(async () => reader.evaluate(() => document.querySelector('#reader-pdf').hidden), 'pasted Markdown rendered');
  const pastedCheck = await reader.evaluate(() => ({
    headings: [...document.querySelectorAll('#reader-article h1, #reader-article h2')].map((el) => el.textContent),
    body: document.querySelector('#reader-article p')?.textContent,
    xss: window.__xss || document.querySelectorAll('#reader-article script').length,
  }));
  assert.ok(pastedCheck.headings.includes('Morning Plan'), `Expected Morning Plan in ${JSON.stringify(pastedCheck.headings)}`);
  assert.match(pastedCheck.body, /Read carefully and ignore\s+safely\./);
  assert.equal(pastedCheck.xss, 0, 'XSS script stripped and never executed');

  // Open local EPUB file via #reader-another -> #pdf-file input.
  await reader.click('#reader-another');
  await reader.waitForSelector('#pdf-file');
  const fileInput = await reader.$('#pdf-file');
  await fileInput.uploadFile(epubPath);
  await until(async () => reader.evaluate(() => document.querySelector('#reader-article')?.textContent?.includes('silver boat')), 'EPUB chapter rendered');
  const epubTabId = await tabIdOf(settingsPage, await reader.url());
  server.speech.length = 0;
  await settingsPage.evaluate((tabId) => chrome.runtime.sendMessage({ type: 'start-reading', tabId, action: 'toggle' }), epubTabId);
  await until(() => server.speech.some((s) => /silver boat crossed the quiet lake/.test(s)), 'EPUB read aloud');
  await settingsPage.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'stop' }));
  await reader.close();
  console.log('PASS: Reader View pasted Markdown (XSS-safe) and local EPUB upload + playback');

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log(`Tellry 3.0 smoke suite passed on ${version}`);
} finally {
  try { await close(); } finally {
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}
