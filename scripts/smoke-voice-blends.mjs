// Voice blends on a local server, in Chrome for Testing: the built extension, a temporary profile,
// and loopback stand-ins for two servers that write blends differently. Nothing is sent anywhere
// else, and no key is used.
//
//   npm run build
//   CHROME_FOR_TESTING=<path to Chrome for Testing> node scripts/smoke-voice-blends.mjs [dist] [screenshots-dir]
//
// What it covers:
// - The Voices field: a blend in square brackets is one voice; Voice blends shows once there's a blend.
// - Test server against a LocalAI stand-in (blends joined with commas), with a + blend: the hint
//   offers commas; one click saves "Join with commas" and the test passes, sending a,b.
// - The same against a Kokoro-FastAPI stand-in (joined with +), with a comma blend: the hint offers +.
// - Reading a page with a blend the server turns down: the player says the server couldn't read the
//   voice blend and offers Voices in Settings first. With a backup voice set, the backup reads on
//   after the 500 and its card says what to check, its link opening Voices. With the style set, Play
//   reads, sending the blend written the server's way.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockServer } from './mock-speech-server.mjs';
import { launchWithExtension, until, wait, whenShown } from './smoke-kit.mjs';

const dist = resolve(process.argv[2] || 'dist');
const shots = resolve(process.argv[3] || join(tmpdir(), 'narro-voice-blends-shots'));
mkdirSync(shots, { recursive: true });
const SAVE = 600; // the settings page saves an edit 250 ms after it's made (options.js), then writes
const step = (text) => console.log(`- ${text}`);

const ARTICLE = ['The tide came in slowly over the flats.', 'Gulls followed the fishing boats back to the harbour.'];
const html = `<!doctype html><meta charset="utf-8"><title>Harbour</title><article><h1>The Harbour</h1>${ARTICLE.map((s) => `<p>${s}</p>`).join('')}</article>`;
const site = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
await new Promise((done) => site.listen(0, '127.0.0.1', done));
const siteUrl = `http://127.0.0.1:${site.address().port}/harbour.html`;

const localai = await startMockServer({ blends: 'comma' });
const fastapi = await startMockServer();
const voicesSent = (server) => server.requests.filter((r) => r.method === 'POST' && r.path === '/v1/audio/speech').map((r) => r.voice);
const errors = [];
let session;

const servers = [
  { id: 'ai', name: 'LocalAI', baseUrl: localai.url, model: 'kokoro', voices: '[af_heart, af_sky], af_heart', voice: 'af_heart+af_sky' },
  { id: 'fa', name: 'Kokoro-FastAPI', baseUrl: fastapi.url, model: 'kokoro', voices: '[af_heart,af_sky]', voice: 'af_heart,af_sky' },
];
const { id: _, name: __, ...inUse } = servers[0];

try {
  session = await launchWithExtension(dist);
  const { browser, id } = session;
  console.log(`Chrome ${session.version}`);
  browser.on('targetcreated', (target) => target.page().then((page) => {
    page?.on('pageerror', (error) => errors.push(error.message));
    page?.on('console', (message) => {
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors.push(message.text());
    });
  }).catch(() => {}));

  const settingsPage = await browser.newPage();
  await settingsPage.setViewport({ width: 1000, height: 1100, deviceScaleFactor: 1 });
  await settingsPage.goto(`chrome-extension://${id}/manifest.json`);
  await settingsPage.evaluate((servers, inUse) => chrome.storage.local.set({ settings: {
    engine: 'localServer', localServer: inUse, localServerProfiles: servers, activeLocalProfile: 'ai',
  } }), servers, inUse);
  await settingsPage.goto(`chrome-extension://${id}/options.html#voices`);
  await settingsPage.waitForFunction(() => typeof document.querySelector('#local-test')?.onclick === 'function' && document.querySelector('#local-profile').options.length > 0);
  const section = () => settingsPage.$('.engine[data-engine="localServer"]');
  const text = (selector) => settingsPage.$eval(selector, (el) => el.textContent.trim());
  const shown = (selector) => settingsPage.$eval(selector, (el) => !el.hidden && el.getClientRects().length > 0);
  const stored = () => settingsPage.evaluate(async () => (await chrome.storage.local.get('settings')).settings);

  step('the Voices field and Voice blends');
  const voices = await settingsPage.$$eval('#local-voices option', (options) => options.map((o) => o.value));
  assert.deepEqual(voices.slice(0, 3), ['af_heart+af_sky', 'af_heart,af_sky', 'af_heart'], "the saved voice, then the bracketed blend as one voice, then the server's own");
  assert.equal(await shown('#local-blend-field'), true, 'Voice blends shows for a blend');
  assert.equal(await settingsPage.$eval('#local-blend', (el) => el.value), '');
  await (await section()).screenshot({ path: join(shots, '1-voice-blends-field.png') });

  step('Test server, LocalAI with a + blend: the hint offers commas');
  await settingsPage.click('#local-test');
  await whenShown(settingsPage, '#local-test-blend-box', { timeout: 15000 });
  console.log('  status:', await text('#local-test-status'));
  console.log('  hint:', await text('#local-test-blend-hint'));
  assert.match(await text('#local-test-status'), /^Local server 500: Entry Not Found/);
  assert.equal(await text('#local-test-blend'), 'Join with commas and test again');
  await (await settingsPage.$('.server-test')).screenshot({ path: join(shots, '2-test-hint-commas.png') });

  step('one click: Join with commas, saved, and the test passes');
  await settingsPage.click('#local-test-blend');
  await settingsPage.waitForFunction(() => /^The server works/.test(document.querySelector('#local-test-status').textContent), { timeout: 15000 });
  assert.match(await text('#local-test-status'), /^The server works with the blend joined with commas, so Voice blends is now Join with commas\./);
  assert.deepEqual(voicesSent(localai), ['af_heart+af_sky', 'af_heart,af_sky'], 'the test is asked once each time');
  assert.equal(await settingsPage.$eval('#local-blend', (el) => el.value), 'comma');
  assert.equal(await shown('#local-test-blend-box'), false);
  await wait(SAVE);
  let saved = await stored();
  assert.equal(saved.localServerProfiles.find((p) => p.id === 'ai').blend, 'comma');
  assert.equal(saved.localServer.blend, 'comma');
  assert.equal(saved.localServer.voice, 'af_heart+af_sky', 'the voice is kept as written');
  await (await settingsPage.$('.server-test')).screenshot({ path: join(shots, '3-test-passed.png') });

  step('Kokoro-FastAPI with a comma blend: the hint offers +');
  await settingsPage.select('#local-profile', 'fa');
  await settingsPage.waitForFunction(() => document.querySelector('#local-voices').value === 'af_heart,af_sky');
  assert.equal(await settingsPage.$eval('#local-blend', (el) => el.value), '', "each server has its own style");
  await settingsPage.click('#local-test');
  await whenShown(settingsPage, '#local-test-blend-box', { timeout: 15000 });
  assert.match(await text('#local-test-status'), /^Local server 400: Voice 'af_heart,af_sky' not found/);
  assert.equal(await text('#local-test-blend'), 'Join with + and test again');
  await settingsPage.click('#local-test-blend');
  await settingsPage.waitForFunction(() => /^The server works/.test(document.querySelector('#local-test-status').textContent), { timeout: 15000 });
  assert.deepEqual(voicesSent(fastapi), ['af_heart,af_sky', 'af_heart+af_sky']);
  await wait(SAVE);
  saved = await stored();
  assert.equal(saved.localServerProfiles.find((p) => p.id === 'fa').blend, 'plus');
  assert.equal(saved.localServerProfiles.find((p) => p.id === 'ai').blend, 'comma', 'the other server keeps its own');

  step('the player: a blend LocalAI turns down, then read once the style is set');
  await settingsPage.select('#local-profile', 'ai');
  await settingsPage.select('#local-blend', '');
  await wait(SAVE);
  saved = await stored();
  assert.equal(saved.activeLocalProfile, 'ai');
  assert.equal(Object.hasOwn(saved.localServerProfiles.find((p) => p.id === 'ai'), 'blend'), false, 'as written: nothing kept');
  const article = await browser.newPage();
  await article.goto(siteUrl);
  const tabId = await settingsPage.evaluate((url) => chrome.tabs.query({ url }).then(([tab]) => tab.id), siteUrl);
  const control = (mode) => settingsPage.evaluate((tabId, mode) => chrome.runtime.sendMessage({ type: 'start-reading', tabId, mode }), tabId, mode);
  // The player's card, from its closed shadow root (DevTools sees through it).
  const cdp = await article.createCDPSession();
  const card = async () => {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.children || []).map(textOf).join(''));
    const attr = (node, name) => { const i = node.attributes?.indexOf(name) ?? -1; return i >= 0 ? node.attributes[i + 1] : null; };
    const find = (node, test) => {
      if (node.nodeType === 1 && test(node)) return node;
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
        const found = find(child, test);
        if (found) return found;
      }
      return null;
    };
    const title = find(root, (n) => attr(n, 'id') === 'card-title');
    const actions = find(root, (n) => (attr(n, 'class') || '').split(' ').includes('actions'));
    const box = find(root, (n) => (attr(n, 'class') || '').split(' ').includes('card'));
    if (!title || !box || attr(box, 'hidden') !== null) return null;
    return { title: textOf(title).trim(), actions: (actions?.children || []).map((b) => textOf(b).trim()) };
  };
  const before = voicesSent(localai).length;
  await control('toggle');
  const shownCard = await until(() => card().then((c) => (c?.title ? c : null)), 'the player to say what went wrong', { timeout: 30000 });
  console.log('  player:', JSON.stringify(shownCard));
  assert.equal(shownCard.title, "Your server couldn't read this voice blend");
  assert.deepEqual(shownCard.actions, ['Check voice blends in settings', 'Try again', 'Switch to Kokoro (free)']);
  assert.ok(voicesSent(localai).slice(before).every((voice) => voice === 'af_heart+af_sky'));
  await article.screenshot({ path: join(shots, '4-player-card.png') });

  step('with a backup voice: after the 500 the backup reads on, and its card says what to check');
  await control('stop');
  // Kokoro-FastAPI as the backup (its Voice blends is + from the step above), read without asking.
  const setBackup = (fallbacks) => settingsPage.evaluate(async (fallbacks) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, fallbacks, fallbackPrefs: { goBack: 'page', notify: true, askPaid: false } } });
  }, fallbacks);
  await setBackup([{ engine: 'localServer', profile: 'fa', options: { model: 'kokoro', voice: 'af_heart+af_sky' } }]);
  await wait(SAVE);
  const backupFrom = voicesSent(fastapi).length;
  await control('toggle');
  const backupCard = await until(() => card().then((c) => (/switched/.test(c?.title ?? '') ? c : null)), 'the backup to take over', { timeout: 30000 });
  console.log('  backup:', JSON.stringify(backupCard));
  assert.equal(backupCard.title, 'LocalAI may not take this voice blend, so Tellry switched to Kokoro-FastAPI');
  assert.deepEqual(backupCard.actions, ['OK', 'Check voice blends in settings', 'Stay with Kokoro-FastAPI']);
  await until(() => voicesSent(fastapi).length > backupFrom, 'the backup to read', { timeout: 30000 });
  assert.ok(voicesSent(fastapi).slice(backupFrom).every((voice) => voice === 'af_heart+af_sky'), 'the backup server gets the blend its own way');
  await article.screenshot({ path: join(shots, '5-backup-card.png') });
  // Its link opens the settings at Voices, where Voice blends is.
  const opened = new Promise((done) => browser.on('targetcreated', (target) => { if (target.url().endsWith('/options.html#voices')) done(target); }));
  const { root: tree } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const label = (node) => (node.nodeType === 3 ? node.nodeValue : (node.children || []).map(label).join('')).trim();
  const findButton = (node) => {
    if (node.nodeName === 'BUTTON' && label(node) === 'Check voice blends in settings') return node;
    for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
      const found = findButton(child);
      if (found) return found;
    }
    return null;
  };
  const { model } = await cdp.send('DOM.getBoxModel', { nodeId: findButton(tree).nodeId });
  const [x1, y1, , , x2, y2] = model.content;
  await article.mouse.click((x1 + x2) / 2, (y1 + y2) / 2);
  const voicesTab = await Promise.race([opened, wait(10000).then(() => null)]);
  assert.ok(voicesTab, 'the settings opened at Voices');
  await (await voicesTab.page())?.close();
  await control('stop');
  await setBackup([]);
  await wait(SAVE);
  await settingsPage.select('#local-blend', 'comma');
  await wait(SAVE);
  const tried = voicesSent(localai).length;
  await control('toggle');
  await until(() => voicesSent(localai).slice(tried).length >= 2, 'the page to be read with the blend as LocalAI writes it', { timeout: 30000 });
  assert.ok(voicesSent(localai).slice(tried).every((voice) => voice === 'af_heart,af_sky'));
  await control('stop');

  assert.deepEqual(errors, [], 'no page errors');
  console.log(`\nVoice blends smoke passed. Screenshots: ${shots}`);
} finally {
  await session?.close();
  await localai.close();
  await fastapi.close();
  site.close();
}
