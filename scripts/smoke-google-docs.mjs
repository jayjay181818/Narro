// Exercise the shipping toolbar popup, service worker, content script and offscreen audio player.
// node scripts/smoke-google-docs.mjs [dist] [--live]
// By default Docs is a synthetic HTTPS page served by request interception. --live also opens
// Google's public Docs API quickstart document in a fresh, signed-out profile. Speech is loopback only.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { startMockServer } from './mock-speech-server.mjs';
import { chromePath, until } from './smoke-kit.mjs';

const live = process.argv.includes('--live');
const dist = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'dist');
const publicSample = 'https://docs.google.com/document/d/195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE/edit';
const doc = '/document/u/1/d/synthetic-editor-fixture';
const fixtureUrl = new URL(doc + '/edit?tab=t.second', 'https://docs.google.com').href;
const paragraphs = Array.from({ length: 18 }, (_, i) => 'Orchard paragraph ' + (i + 1) + ' describes a different apple tree.');
const textOnly = text => text.trim().replace(/\s+/g, ' ');
const speech = await startMockServer({ seconds: 2 });
let browser;
try {
  const args = ['--mute-audio', '--autoplay-policy=no-user-gesture-required'];
  if (!live) args.push('--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
  browser = await puppeteer.launch({ executablePath: chromePath(), headless: true, pipe: true, enableExtensions: true, args });
  const id = await browser.installExtension(dist);
  const extension = (await browser.extensions()).get(id);
  const control = await browser.newPage();
  await control.goto('chrome://extensions/');
  await control.evaluate(id => chrome.developerPrivate.addHostPermission(id, 'http://127.0.0.1/*'), id);
  await control.goto('chrome-extension://' + id + '/manifest.json');
  await control.evaluate(baseUrl => chrome.storage.local.set({ settings: {
    engine: 'localServer', localServer: { baseUrl, model: 'kokoro', voice: 'af_heart' }
  } }), speech.url);
  const prefs = await control.evaluate(() => chrome.permissions.getAll());
  assert.ok(!prefs.origins.some(origin => origin.includes('google') || origin === '<all_urls>'));

  const cdp = await browser.target().createCDPSession();
  const downloads = [];
  cdp.on('Browser.downloadWillBegin', event => downloads.push(event.guid));
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
  const state = () => control.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState);
  const remote = (action, extra = {}) => control.evaluate(message => chrome.runtime.sendMessage(message), { type: 'remote-control', action, ...extra });
  const inputs = () => speech.requests.filter(r => r.input).map(r => r.input);

  async function read(page) {
    await page.bringToFront();
    const popupTarget = browser.waitForTarget(t => t.url() === 'chrome-extension://' + id + '/popup.html');
    await page.triggerExtensionAction(extension);
    const popup = await (await popupTarget).asPage();
    await popup.waitForFunction(() => document.querySelector('#rate-out')?.textContent && !document.querySelector('.popup').hasAttribute('aria-busy'));
    await popup.click('#read');
    await until(() => popup.isClosed(), 'the Read button to start reading');
  }

  async function problemShown(page) {
    const client = await page.createCDPSession();
    try {
      await until(async () => {
        const { root } = await client.send('DOM.getDocument', { depth: -1, pierce: true });
        function player(node) {
          if (node.attributes?.includes('ai-reader-host')) return node;
          return (node.children ?? []).map(player).find(Boolean);
        }
        const shadow = player(root)?.shadowRoots?.[0];
        if (!shadow) return false;
        const { nodeId } = await client.send('DOM.querySelector', { nodeId: shadow.nodeId, selector: '.card:not([hidden])' });
        return nodeId !== 0;
      }, 'a visible problem in the editor');
    } finally { await client.detach(); }
  }

  const canvasBody = `<!doctype html><html lang="en"><title>Fixture</title>
<style>
  body { margin: 0; }
  .kix-appview-editor { height: 700px; overflow: auto; position: relative; }
  .kix-page-paginated { position: relative; width: 816px; height: 420px; background: #fff; }
  .kix-canvas-tile-content { display: block; width: 816px; height: 420px; }
</style>
<body>
  <main><p>Sidebar text must never be spoken.</p></main>
  <div class="kix-appview-editor">
    <div class="kix-page-paginated" id="page-1">
      <canvas class="kix-canvas-tile-content" id="canvas-1" width="816" height="420"></canvas>
    </div>
  </div>
  <script>
    const c = document.getElementById('canvas-1');
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#111111';
    ctx.font = '22px Georgia, serif';
    ctx.fillText('Orchard paragraph 1 describes a different apple tree.', 48, 84);
    ctx.fillText('Orchard paragraph 2 describes a different apple tree.', 48, 130);
  </script>
</body></html>`;
  async function fixture(response) {
    const page = await browser.newPage();
    const exports = [];
    await page.setRequestInterception(true);
    page.on('request', async req => {
      const url = new URL(req.url());
      if (url.origin !== 'https://docs.google.com') return req.abort();
      if (url.pathname === doc + '/edit') return req.respond({ status: 200, contentType: 'text/html', body: canvasBody });
      if (url.pathname.endsWith('/export')) {
        exports.push(url);
        return req.respond(response);
      }
      await req.respond({ status: 404, body: '' });
    });
    await page.goto(fixtureUrl);
    return { page, exports };
  }

  const first = await fixture({ status: 200, contentType: 'text/plain; charset=utf-8', body: '\uFEFF' + paragraphs.join('\r\n') });
  await read(first.page);
  await until(async () => (await state())?.status === 'playing', 'Docs speech to play');
  assert.equal(inputs()[0], paragraphs[0], 'the first words must come from the active document');
  assert.equal(first.exports[0]?.searchParams.get('tab'), 't.second');
  assert.equal((await state()).paragraphCount, paragraphs.length);
  await until(async () => first.page.evaluate(() => !!document.querySelector('#page-1 [data-narro-docs-overlay="true"]')), 'in-editor Google Docs canvas highlight overlay', { timeout: 30000 });
  await remote('toggle');
  await until(async () => (await state())?.status === 'paused', 'pause');
  await remote('toggle');
  await until(async () => (await state())?.status === 'playing', 'resume');
  await remote('seek-paragraph', { paragraphIndex: paragraphs.length - 1 });
  await until(() => inputs().includes(paragraphs.at(-1)), 'jump to the last paragraph');
  assert.ok(inputs().every(text => paragraphs.includes(text)), 'only the document body reaches the voice');
  assert.equal(first.page.url(), fixtureUrl);
  await remote('stop');
  await until(async () => !(await state()), 'reading to stop');
  await until(async () => first.page.evaluate(() => !document.querySelector('#page-1 [data-narro-docs-overlay="true"]')), 'canvas highlight overlay cleared on stop');
  await first.page.close();
  console.log('PASS: toolbar Read, active document tab, clean paragraph text, in-editor canvas highlight, playback, pause, resume, seek and stop');

  for (const response of [
    { status: 403, contentType: 'text/plain', body: 'Fixture access denial' },
    { status: 200, contentType: 'text/html', body: '<main>Fixture sign-in required</main>' },
  ]) {
    const before = inputs().length;
    const { page, exports } = await fixture(response);
    await read(page);
    await until(() => exports.length > 0, 'the refused export request');
    await problemShown(page);
    assert.equal(inputs().length, before);
    await page.close();
  }
  console.log('PASS: access denied and sign-in responses produce no speech');

  if (live) {
    const page = await browser.newPage();
    await page.goto(publicSample, { waitUntil: 'domcontentloaded' });
    const expected = await page.evaluate(async () => {
      const url = new URL(location.href);
      url.pathname = url.pathname.replace(/\/edit$/, '/export');
      url.searchParams.set('format', 'txt');
      const response = await fetch(url, {cache: 'no-store'});
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain')) throw Error('Public test document unavailable');
      return response.text();
    });
    assert.ok(textOnly(expected).length > 0);
    const before = inputs().length;
    await read(page);
    await until(async () => (await state())?.status === 'playing', 'public document playback');
    assert.equal(textOnly(inputs()[before]), textOnly(expected));
    await until(async () => page.evaluate(() => !!document.querySelector('.kix-page-paginated [data-narro-docs-overlay="true"]')), 'live Google Docs canvas highlight overlay', { timeout: 30000 });
    assert.ok(page.url().startsWith(publicSample));
    await remote('stop');
    await until(async () => !(await state()), 'live playback to stop');
    await page.close();
    console.log('PASS: live signed-out Google Docs editor, matching document text played and highlighted on canvas in the original tab');
  }
  assert.equal(downloads.length, 0, 'Chrome started a file download');
  console.log('PASS: no file download');
} finally {
  try { await browser?.close(); } finally { await speech.close(); }
}
