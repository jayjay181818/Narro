// Real-Chrome check of the reading queue through Tellry's normal entrypoint: the 'queue' messages
// Tellry's own pages send (the popup and the settings page's Reading queue tab). Loopback pages, one
// mixing Japanese and English, are queued and read one after another, each in its own tab, with the
// Local server engine pointed at a loopback stand-in. On the way:
//   - a page that changes its address while it's read is still read to the end;
//   - a page with nothing to read is marked and the queue goes on;
//   - the service worker is stopped while a page is read (the page's "finished" wakes a new one,
//     which moves on);
//   - the tab being read is closed (the queue pauses, and Play opens the page again);
//   - a page is skipped while it's read;
//   - a page on a site Tellry was never given (site.test) waits for access, and the queue goes on;
//   - a PDF on a site Tellry may read, served without CORS headers, is read in reader view;
//   - a PDF on a site Tellry was never given (pdfs.test) waits for access;
//   - Chrome itself is restarted part-way: the queue keeps its list, puts the page it was reading
//     back first, waits for Play, and then reads to the end.
// Only 127.0.0.1 is granted up front. Host names other than site.test and pdfs.test (both mapped to
// loopback) resolve to nothing, so nothing can reach a real service.
//
//   node build.mjs && node scripts/smoke-reading-queue.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs). Runs on Chrome 116 and a current Chrome.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyExtension, launchWithExtension, openSettings, startServer, until, wait } from './smoke-kit.mjs';
import { makePdf } from '../test/pdf-fixture.js';

const html = (lang, title, paragraphs, script = '') => ({
  body: `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</main><script>${script}</script></body></html>`,
});
// No CORS headers: only Tellry's access to the site lets it download these.
const pdf = (sentence) => ({ type: 'application/pdf', body: Buffer.from(makePdf([[[72, 700, 12, sentence]]])) });
const server = await startServer({
  // Changes its address while it's read, as article sites do (Chrome reports the tab loading).
  '/a.html': html('en', 'Harbour news', ['Boats left the harbour early.', 'The gulls stayed behind.', 'By noon the quay was quiet.'],
    "setTimeout(() => history.pushState({}, '', '?part=2'), 800); setTimeout(() => history.replaceState({}, '', '?part=3#quay'), 1600);"),
  '/empty.html': { body: '<!doctype html><html lang="en"><head><title>Nothing here</title></head><body></body></html>' },
  '/b.html': html('ja', '東京の天気 — Tokyo weather', ['今日は東京で雨が降っています。', 'The rain should stop by evening.', '明日は晴れるでしょう。', 'Take an umbrella anyway.']),
  '/c.html': html('en', 'Garden notes', ['Plant the beans in May.', 'Water them every morning.', 'Pick them young.', 'Save some seeds.']),
  '/d.html': html('en', 'A page to skip', ['This page will be skipped.', 'Nobody hears the end of it.', 'Or this.', 'Or this either.']),
  '/far.html': html('en', 'Far away', ['A page on a site Tellry may not read.']),
  '/doc.pdf': pdf('A queued PDF is read in reader view.'),
  '/locked.pdf': pdf('A PDF on a site Tellry was never given.'),
  '/e.html': html('en', 'Last page', ['The final page is short.', 'That is all.']),
});
const local = (path) => `${server.origin}${path}`;
const elsewhere = (host, path) => `http://${host}:${server.port}${path}`;
const ORDER = [
  local('/a.html'), local('/empty.html'), local('/b.html'), local('/c.html'), local('/d.html'),
  elsewhere('site.test', '/far.html'), local('/doc.pdf'), elsewhere('pdfs.test', '/locked.pdf'), local('/e.html'),
];
const nameOf = (url) => `${new URL(url).hostname === '127.0.0.1' ? '' : `${new URL(url).hostname}`}${new URL(url).pathname}`;
const statusOf = (view) => Object.fromEntries(view.items.map((item) => [nameOf(item.url), item.status + (item.error && item.status !== 'needs-access' ? `(${item.error})` : '')]));
const currentName = (view) => {
  const item = view.items.find((entry) => entry.id === view.current?.id);
  return item ? nameOf(item.url) : null;
};

const dist = process.argv[2] || 'dist';
const extension = copyExtension(dist);
const profile = mkdtempSync(join(tmpdir(), 'narro-queue-profile-'));
const args = [`--host-resolver-rules=MAP site.test 127.0.0.1, MAP pdfs.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`];
const settings = { engine: 'localServer', autoScroll: false, rate: 2, localServer: { baseUrl: `${server.origin}/v1`, apiKey: '', model: 'kokoro', voice: 'af_heart' } };
const problems = [];
let chrome;

// Chrome on the queue's profile, with the settings page open and told of each queue change.
async function launch() {
  chrome = await launchWithExtension(dist, { extension, userDataDir: profile, args });
  const { browser, id } = chrome;
  const settingsPage = await openSettings(browser, id, settings);
  settingsPage.on('pageerror', (error) => problems.push(`settings: ${error.message}`));
  await settingsPage.evaluate(() => {
    window.queueChanges = 0;
    chrome.runtime.onMessage.addListener((msg) => { if (msg.type === 'queue-changed') window.queueChanges += 1; });
  });
  const send = (message) => settingsPage.evaluate((m) => chrome.runtime.sendMessage({ type: 'queue', ...m }), message);
  const worker = async () => (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${id}/`))).worker();
  const tabsAt = async (url) => (await browser.pages()).filter((p) => p.url().split(/[?#]/)[0] === url);
  return { browser, id, settingsPage, send, worker, tabsAt };
}
const view = (run) => run.send({ action: 'get' });
const heard = (text) => () => server.speech.some((spoken) => spoken.includes(text));

try {
  let run = await launch();
  console.log(chrome.version);

  // Nine pages, added the way the queue's pages add them.
  const added = await run.send({ action: 'add', items: ORDER.map((url) => ({ url })) });
  assert.equal(added.results.length, ORDER.length);
  assert.ok(added.results.every((result) => result.ok), JSON.stringify(added));
  assert.deepEqual(await run.send({ action: 'add', url: `${local('/a.html')}#again` }), { code: 'duplicate', id: added.results[0].id });
  assert.deepEqual(await run.send({ action: 'add', url: 'file:///etc/hosts' }), { code: 'invalid-url' });
  assert.deepEqual((await run.send({ action: 'origins' })).origins.sort(), ['http://pdfs.test/*', 'http://site.test/*'], 'only the two sites never given');
  assert.deepEqual(await run.send({ action: 'play' }), { ok: true });

  // a: read to the end in its own tab, though its address changed twice; the empty page is marked
  // and passed over; b opens.
  await until(async () => currentName(await view(run)) === '/b.html', 'page b to start', { timeout: 40000 });
  let state = await view(run);
  assert.equal(statusOf(state)['/a.html'], 'done', 'read to the end although its address changed twice');
  assert.ok(heard('By noon the quay was quiet.')());
  assert.equal(state.items[0].title, 'Harbour news', 'named for the title its tab had');
  assert.equal(statusOf(state)['/empty.html'], 'failed(no-text)', 'nothing to read there: marked, and passed over');
  console.log('a.html read to the end (its address changed twice); empty.html marked "no-text"; b.html opened');

  // b: the service worker is stopped while it's read. Reading goes on in the offscreen player; the
  // page's "finished" starts a new worker, which loads the saved queue and moves on.
  await until(async () => (await view(run)).current?.phase === 'reading', 'page b to start reading', { timeout: 20000 });
  await until(heard('今日は東京で雨が降っています。'), 'page b to be heard', { timeout: 20000 });
  await (await run.worker()).close();
  console.log('service worker stopped while b.html was read');
  await until(async () => currentName(await view(run)) === '/c.html', 'page c to start after the worker restarted', { timeout: 40000 });
  state = await view(run);
  assert.equal(statusOf(state)['/b.html'], 'done');
  assert.ok(heard('Take an umbrella anyway.')(), 'read to the end of the mixed-language page');
  console.log('b.html finished after the worker restarted; c.html opened');

  // c: its tab is closed while it's read. The queue pauses with c still next; Play opens it again.
  await until(async () => (await view(run)).current?.phase === 'reading', 'page c to start reading', { timeout: 20000 });
  await until(heard('Plant the beans in May.'), 'page c to be heard', { timeout: 20000 });
  for (const tab of await run.tabsAt(local('/c.html'))) await tab.close();
  state = await until(async () => {
    const v = await view(run);
    return v.current === null ? v : null;
  }, 'the queue to notice the closed tab', { timeout: 15000 });
  assert.equal(state.active, false, 'closing the tab paused the queue');
  assert.equal(statusOf(state)['/c.html'], 'queued', 'c stays next');
  assert.deepEqual(await run.send({ action: 'play' }), { ok: true });
  await until(async () => (await run.tabsAt(local('/c.html'))).length === 1, 'c to open again', { timeout: 15000 });
  console.log('closing c.html paused the queue; Play opened it again');

  // d: skipped while it's read; its reading stops.
  await until(async () => currentName(await view(run)) === '/d.html', 'page d to start', { timeout: 40000 });
  await until(heard('This page will be skipped.'), 'page d to be heard', { timeout: 20000 });
  assert.deepEqual(await run.send({ action: 'skip' }), { ok: true });
  const [skipped] = await run.tabsAt(local('/d.html'));
  await until(() => skipped.evaluate(() => !CSS.highlights.has('ai-reader-sentence')), "the skipped page's reading to stop", { timeout: 5000 });
  console.log('d.html skipped, and its reading stopped');

  // site.test: never given, so it waits; the PDF after it is read in reader view (no CORS headers:
  // Tellry's access to 127.0.0.1 downloads it); the PDF on pdfs.test waits; e is read.
  const readerPdf = `chrome-extension://${run.id}/reader.html`;
  await until(async () => currentName(await view(run)) === '/doc.pdf', 'the PDF to start', { timeout: 40000 });
  await until(() => run.browser.targets().some((t) => t.url().startsWith(`${readerPdf}?pdf=`)), 'the PDF to open in reader view', { timeout: 10000 });
  await until(heard('A queued PDF is read in reader view.'), 'the PDF to be heard', { timeout: 30000 });
  await until(async () => !(await view(run)).active, 'the queue to end', { timeout: 60000 });
  state = await view(run);
  assert.deepEqual(statusOf(state), {
    '/a.html': 'done', '/empty.html': 'failed(no-text)', '/b.html': 'done', '/c.html': 'done', '/d.html': 'skipped',
    'site.test/far.html': 'needs-access', '/doc.pdf': 'done', 'pdfs.test/locked.pdf': 'needs-access', '/e.html': 'done',
  });
  assert.ok(!heard('A PDF on a site Tellry was never given.')(), 'nothing read from the site never given');
  assert.ok(!server.requests.includes('/locked.pdf') && !server.requests.includes('/far.html'), 'nothing downloaded from the sites never given');
  assert.deepEqual((await run.send({ action: 'origins' })).origins.sort(), ['http://pdfs.test/*', 'http://site.test/*'], 'access still to ask for');
  const changes = await run.settingsPage.evaluate(() => window.queueChanges);
  assert.ok(changes >= 9, `the settings page was told of each change (${changes})`);
  console.log('queue ended:', JSON.stringify(statusOf(state)));

  // Chrome restarts while a page is read: the list is kept, the page goes back to first, nothing
  // opens or plays by itself, and Play reads on to the end.
  await run.send({ action: 'retry', id: state.items.find((item) => item.url === local('/d.html')).id });
  await run.send({ action: 'add', url: local('/c.html') });
  assert.deepEqual(await run.send({ action: 'play' }), { ok: true });
  await until(async () => (await view(run)).current?.phase === 'reading', 'd to be read again', { timeout: 20000 });
  await chrome.browser.close();
  const asked = server.speech.length;
  run = await launch();
  await wait(4000);
  state = await view(run);
  assert.equal(state.active, false, 'reading did not start by itself');
  assert.equal(state.current, null);
  assert.equal(statusOf(state)['/d.html'], 'queued', 'the page being read is first again');
  assert.equal(state.items.filter((item) => item.status === 'queued').length, 2, 'and the page after it still waits');
  assert.equal((await run.browser.pages()).filter((p) => p.url().startsWith(server.origin)).length, 0, 'no page was opened');
  assert.equal(server.speech.length, asked, 'nothing was read');
  console.log('after Chrome restarted the queue kept its list and waited');
  assert.deepEqual(await run.send({ action: 'play' }), { ok: true });
  await until(async () => {
    const v = await view(run);
    return !v.active && v.items.every((item) => item.status !== 'queued');
  }, 'the queue to finish after the restart', { timeout: 60000 });
  state = await view(run);
  assert.equal(statusOf(state)['/d.html'], 'done');
  assert.equal(state.items.filter((item) => item.url === local('/c.html')).at(-1).status, 'done');
  assert.ok(heard('Or this either.')(), 'd read to its end after the restart');
  console.log('Play after the restart read the rest:', JSON.stringify(statusOf(state)));

  assert.deepEqual(problems, []);
  console.log(`PASS: the reading queue read, recovered, skipped, waited for access and kept its list on ${chrome.version}`);
} finally {
  try { await chrome?.close(); } finally {
    await server.close();
    rmSync(extension, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
