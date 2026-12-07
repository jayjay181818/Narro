// Real-Chrome check of PDFs in Tellry's reader view, through their normal entrypoints: the popup's
// "Open a PDF…", and its Read and Open in reader view on a PDF's own tab; the reader page's own file
// picker (a real file chooser), address form, Allow access and Cancel; an address in the page's own
// address (?pdf=, as Tellry's menus open it); and reading the text aloud with the speech server on
// loopback. Also that reading asked for before a slow PDF's text is in waits for it, and (where the
// toolbar button can be pressed) that a PDF on this computer opens from its own tab.
//
// PDFs come from two sites on loopback: 127.0.0.1, which Tellry is given access to up front (as for
// the speech server, standing in for the access the toolbar button gives a tab's own site), and
// pdfs.test, which it isn't. Where Chrome can press the toolbar button over DevTools (126 and
// later), the real popup opens on a pdfs.test PDF and its Read reads it with only that click's
// access, as Tellry ships. No real site or provider is reached.
// Runs on Chrome 116 (Tellry's minimum) and a current Chrome.
//   node build.mjs && node scripts/smoke-reader-pdf.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makePdf } from '../test/pdf-fixture.js';
import { launchWithExtension, openSettings, startServer, tabIdOf, until, wait, whenShown, loadedAt } from './smoke-kit.mjs';

// Each PDF opens with its own words, so each reading asks the speech server afresh (Tellry keeps
// clips it has spoken, and would play a repeated one from there).
const book = (title) => Buffer.from(makePdf([
  [[72, 700, 14, title], [72, 660, 12, 'The river bends twice before the mill.'], [72, 644, 12, 'Nobody remembers who built it.']],
  [[72, 700, 12, 'In spring the water rises over the steps.'], [72, 684, 12, 'Children count the rings it makes.']],
]));
const BOOK = book('Rivers of the North');
const SCANNED = Buffer.from(makePdf([[]]));
const pdf = (title, more = {}) => ({ type: 'application/pdf', body: book(title), ...more });

const scratch = mkdtempSync(join(tmpdir(), 'narro-pdf-'));
const fileOf = (name, body) => {
  const path = join(scratch, name);
  writeFileSync(path, body);
  return path;
};
const riverFile = fileOf('River notes.pdf', BOOK);
const damagedFile = fileOf('damaged.pdf', '%PDF-1.4\nnot really a PDF at all\n');
const scannedFile = fileOf('scanned.pdf', SCANNED);
const localFile = fileOf('Local book.pdf', book('A book on this computer'));

const server = await startServer({
  '/book.pdf': pdf('A book on its own tab'),
  '/slow.pdf': pdf('A slow book', { delay: 3000 }),
  '/slower.pdf': pdf('A slower book', { delay: 8000 }),
  '/toolbar.pdf': pdf('A book opened from the toolbar'),
  '/web.html': { body: '<!doctype html><html lang="en"><title>Web</title><body><main><p>A web page.</p></main></body></html>' },
});
const other = `http://pdfs.test:${server.port}`; // the same server, under a site Tellry isn't given
const chrome = await launchWithExtension(process.argv[2] || 'dist', {
  args: [`--host-resolver-rules=MAP pdfs.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`],
});
const problems = [];
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const major = Number(/\/(\d+)\./.exec(chrome.version)?.[1]);
  const settingsPage = await openSettings(browser, id, {
    engine: 'localServer', autoScroll: false, rate: 2, localServer: { baseUrl: `${server.origin}/v1`, model: 'kokoro', voice: 'af_heart' },
  });
  const readerUrl = `chrome-extension://${id}/reader.html`;

  // The popup, believing the tab `tabId` is the one it was opened on.
  async function popupFor(tabId) {
    const popup = await browser.newPage();
    popup.on('pageerror', (error) => problems.push(`popup: ${error.message}`));
    await popup.evaluateOnNewDocument((tab) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active && info?.currentWindow ? [await chrome.tabs.get(tab)] : query(info));
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'load' });
    await settled(popup);
    return popup;
  }
  const settled = async (popup) => {
    await popup.waitForFunction(() => document.querySelector('#rate-out').textContent !== '' && document.querySelector('#read').textContent.trim() !== '' && !document.querySelector('.popup').hasAttribute('aria-busy'));
    await wait(500);
  };
  const watch = (page) => {
    page.on('pageerror', (error) => problems.push(`reader: ${error.message}`));
    return page;
  };
  // Clicks `selector` on `popup` and resolves to the reader page it opens (at `prefix`).
  async function readerFrom(popup, selector, prefix) {
    const known = new Set(browser.targets());
    const opened = browser.waitForTarget((t) => !known.has(t) && t.url().startsWith(prefix), { timeout: 15000 });
    await popup.click(selector);
    // Picked up as Chrome opens it: checked only once its reader page is in (which may then tidy
    // its address, as it drops &read= once it has started).
    return loadedAt(watch(await (await opened).page()), readerUrl);
  }
  async function openReader(search) {
    const page = watch(await browser.newPage());
    await page.goto(`${readerUrl}${search}`, { waitUntil: 'load' });
    return page;
  }
  // (A tab's id, from the reader page in it: tabs.query doesn't match extension pages' addresses on 116.)
  const ownTab = (page) => page.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  const status = (page) => page.evaluate(() => document.querySelector('#reader-status').textContent);
  const shownText = (page) => page.waitForFunction(() => document.querySelector('#reader-article')?.childElementCount > 0, { timeout: 20000 });
  const view = (page) => page.evaluate(() => {
    const article = document.querySelector('#reader-article');
    const seen = (selector) => getComputedStyle(document.querySelector(selector)).display !== 'none';
    return {
      title: document.title,
      loading: document.documentElement.hasAttribute('data-narro-loading'),
      search: location.search,
      picker: seen('#reader-pdf'),
      access: seen('#pdf-access'),
      progress: seen('#pdf-progress'),
      another: seen('#reader-another'),
      original: seen('#reader-original'),
      source: document.querySelector('#reader-source').textContent,
      tags: [...article.children].map((el) => (el.className === 'page-mark' ? `page ${el.dataset.page}` : el.tagName)),
      marks: [...article.querySelectorAll('.page-mark')].map((el) => getComputedStyle(el, '::before').content),
      first: article.querySelector('p')?.textContent,
      read: !document.querySelector('#reader-read').disabled,
    };
  });
  // Chooses `path` with the page's own "Choose a PDF file…" button, through Chrome's file chooser.
  async function choose(page, path) {
    await page.bringToFront();
    const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 5000 }), page.click('.pdf-file-button')]);
    await chooser.accept([path]);
  }
  const stop = (tabId) => settingsPage.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'stop' }), tabId);

  // --- The smoke's own waits -----------------------------------------------------------------------
  // Puppeteer reports a wait whose check throws as an uncaught error of the page itself. A reader tab
  // picked up as it opens can be checked before its elements are there (seen once on Chrome 116 as
  // "Cannot read properties of null (reading 'hidden')", with no such read in Tellry), so a wait for
  // one holds until it's shown, and a tab is checked only once its reader page is in.
  {
    const early = await openReader('?pdf');
    await early.evaluate(() => document.querySelector('#pdf-progress').remove()); // as if not parsed yet
    await whenShown(early, '#pdf-progress', { timeout: 1000 }).catch(() => {});
    assert.deepEqual(problems, [], 'a wait for an element not there yet holds, without an error in the page');
    await early.close();
    console.log('A wait for an element not there yet holds, with no error in the page');
  }

  // --- "Open a PDF…" in the popup, then a file chosen ---------------------------------------------
  const web = await browser.newPage();
  await web.goto(`${server.origin}/web.html`);
  const webTab = await tabIdOf(settingsPage, `${server.origin}/web.html`);
  let popup = await popupFor(webTab);
  await popup.bringToFront();
  assert.equal(await popup.evaluate(() => document.querySelector('#open-pdf').disabled), false);
  const picker = await readerFrom(popup, '#open-pdf', `${readerUrl}?pdf`);
  await whenShown(picker, '#reader-pdf');
  await popup.close().catch(() => {});
  let state = await view(picker);
  assert.deepEqual([state.picker, state.loading, state.another, state.read, state.tags], [true, false, false, false, []], 'the picker, waiting for a file');
  const pickerTab = await ownTab(picker);
  const indexOf = (tab) => settingsPage.evaluate((t) => chrome.tabs.get(t).then((x) => x.index), tab);
  assert.equal(await indexOf(pickerTab), (await indexOf(webTab)) + 1, 'opened beside the tab the popup was on');

  await choose(picker, riverFile);
  await shownText(picker);
  state = await view(picker);
  assert.deepEqual(
    [state.title, state.source, state.search, state.picker, state.another, state.original, state.loading, state.read],
    ['River notes · Tellry reader view', 'River notes.pdf', `?pdf-file=${encodeURIComponent('River notes.pdf')}`, false, true, false, false, true],
  );
  assert.deepEqual(state.tags, ['page 1', 'P', 'page 2', 'P']);
  assert.equal(state.marks.length, 2);
  assert.ok(state.marks.every((content) => /Page/.test(content)), `page marks drawn: ${state.marks}`);
  assert.match(state.first, /^Rivers of the North/);
  console.log('Open a PDF… → picker beside the tab; a chosen file shows as', JSON.stringify(state.tags), 'titled', JSON.stringify(state.title));

  // Read aloud, from the page's own button.
  let start = server.speech.length;
  await picker.click('#reader-read');
  const firstClip = await until(() => server.speech[start], 'the first clip from the chosen PDF', { timeout: 20000 });
  assert.match(firstClip, /^Rivers of the North/);
  console.log('Read aloud on a chosen PDF read', JSON.stringify(firstClip));
  await stop(pickerTab);

  // A file that isn't a readable PDF, and one with only pictures of text, say so; the picker stays.
  const another = await openReader('?pdf');
  await choose(another, damagedFile);
  await until(async () => /can't be opened as a PDF/.test(await status(another)), 'the damaged-file message');
  await choose(another, scannedFile);
  await until(async () => /scanned pictures of text/.test(await status(another)), 'the no-text message');
  state = await view(another);
  assert.deepEqual([state.picker, state.loading, state.tags], [true, false, []]);
  console.log('A damaged file and a scanned one:', JSON.stringify(await status(another)));

  // A file:// address typed in, with no toolbar press on its tab: the picker instead.
  await another.type('#pdf-url', pathToFileURL(riverFile).href);
  await another.click('.pdf-address button[type="submit"]');
  await until(async () => /only after you press Tellry's button on that PDF's own tab/.test(await status(another)), 'the file-address message');
  console.log('A file:// address typed in:', JSON.stringify(await status(another)));
  await another.close();

  // --- A PDF's own tab: the popup's Read and Open in reader view ------------------------------------
  const pdfTab = await browser.newPage();
  await pdfTab.goto(`${server.origin}/book.pdf`).catch(() => {});
  await wait(1000);
  const pdfTabId = await tabIdOf(settingsPage, `${server.origin}/book.pdf`);
  popup = await popupFor(pdfTabId);
  await popup.bringToFront();
  assert.equal(await popup.evaluate(() => document.querySelector('#read').textContent.trim()), 'Read this PDF');
  start = server.speech.length;
  const pdfUrl = encodeURIComponent(`${server.origin}/book.pdf`);
  const readHere = await readerFrom(popup, '#read', `${readerUrl}?pdf=${pdfUrl}&read=toggle`);
  await shownText(readHere);
  const readClip = await until(() => server.speech[start], 'reading to start by itself, as asked on the PDF tab', { timeout: 20000 });
  assert.match(readClip, /^A book on its own tab/);
  state = await view(readHere);
  assert.deepEqual([state.source, state.original, state.search], ['127.0.0.1:' + server.port, true, `?pdf=${pdfUrl}`]);
  console.log('Read this PDF on its tab: reader view opened and read', JSON.stringify(readClip));
  await stop(await ownTab(readHere));
  await readHere.close();

  popup = await popupFor(pdfTabId);
  await popup.bringToFront();
  const viewHere = await readerFrom(popup, '#open-reader', `${readerUrl}?pdf=${pdfUrl}`);
  await shownText(viewHere);
  assert.equal(new URL(viewHere.url()).searchParams.get('read'), null, 'Open in reader view only shows it');
  await viewHere.close();
  console.log('Open in reader view on the PDF tab shows it without reading');

  // The shortcut's path (start-reading for the PDF's tab) goes the same way.
  {
    const known = new Set(browser.targets());
    const opened = browser.waitForTarget((t) => !known.has(t) && t.url().startsWith(`${readerUrl}?pdf=${pdfUrl}&read=pick`), { timeout: 15000 });
    const reply = await settingsPage.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'pick' }), pdfTabId);
    assert.deepEqual(reply, { ok: true, reader: 'pdf' });
    const page = await loadedAt(watch(await (await opened).page()), readerUrl);
    await shownText(page);
    await page.close();
    console.log('Choose where to start on a PDF tab opens it in reader view to choose there');
  }

  // --- A site Tellry hasn't been given --------------------------------------------------------------
  const elsewhere = await openReader(`?pdf=${encodeURIComponent(`${other}/toolbar.pdf`)}`);
  await whenShown(elsewhere, '#pdf-access', { timeout: 15000 });
  assert.equal(await elsewhere.evaluate(() => document.querySelector('#pdf-allow').textContent), 'Allow access to pdfs.test');
  assert.equal((await view(elsewhere)).loading, false);
  console.log('A PDF on a site Tellry has no access to offers', JSON.stringify(await elsewhere.evaluate(() => document.querySelector('#pdf-access-text').textContent)));
  // Chrome asks the person; headless Chrome can't, and says no. That's said, with the way round it.
  await elsewhere.click('#pdf-allow');
  const refused = await until(async () => {
    const text = await status(elsewhere);
    return /wasn't given access to pdfs\.test/.test(text) && text;
  }, 'the refusal to be said', { timeout: 15000 }).catch(() => null);
  console.log('Allow access, refused:', refused ? JSON.stringify(refused) : '(Chrome showed its question; not answered here)');
  await elsewhere.close();

  // --- Cancel, and reading asked for before the text is in ------------------------------------------
  const slow = await openReader(`?pdf=${encodeURIComponent(`${server.origin}/slower.pdf`)}`);
  await whenShown(slow, '#pdf-progress');
  assert.equal((await view(slow)).loading, true);
  await slow.click('#pdf-cancel');
  await until(async () => (await status(slow)) === 'Stopped.', 'Cancel to stop it');
  state = await view(slow);
  assert.deepEqual([state.progress, state.loading, state.picker], [false, false, true]);
  await wait(6000); // past when the PDF arrives: nothing shows up after all
  assert.deepEqual((await view(slow)).tags, []);
  console.log('Cancel while the PDF downloads: "Stopped.", and nothing appears afterwards');
  await slow.close();

  {
    const page = await openReader(`?pdf=${encodeURIComponent(`${server.origin}/slow.pdf`)}`);
    const tabId = await ownTab(page);
    assert.equal((await view(page)).loading, true, 'still getting its text');
    start = server.speech.length;
    const asked = await settingsPage.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'toggle' }), tabId);
    assert.ok(!asked?.error, `reading started: ${JSON.stringify(asked)}`);
    const first = await until(() => server.speech[start], 'the first clip, once the text is in', { timeout: 20000 });
    assert.match(first, /^A slow book/);
    console.log('Reading asked for while the PDF downloads: waited, then read', JSON.stringify(first));
    await stop(tabId);
    await page.close();
  }

  // --- The real toolbar button on a PDF Tellry has no other access to (Chrome 126 and later) ---------
  if (major >= 126) {
    const page = await browser.newPage();
    await page.goto(`${other}/toolbar.pdf`).catch(() => {});
    await page.bringToFront();
    await wait(1000);
    const cdp = await browser.target().createCDPSession();
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const targetId = targetInfos.find((t) => t.url.startsWith(`${other}/toolbar.pdf`))?.targetId;
    const known = new Set(browser.targets());
    await cdp.send('Extensions.triggerAction', { id, targetId });
    const popupTarget = await browser.waitForTarget((t) => !known.has(t) && t.url().endsWith('/popup.html'), { timeout: 10000 });
    const real = (await popupTarget.page()) ?? (await popupTarget.asPage());
    await settled(real);
    assert.equal(await real.evaluate(() => document.querySelector('#read').textContent.trim()), 'Read this PDF');
    start = server.speech.length;
    const reader = await readerFrom(real, '#read', `${readerUrl}?pdf=${encodeURIComponent(`${other}/toolbar.pdf`)}&read=toggle`);
    await shownText(reader);
    const clip = await until(() => server.speech[start], 'reading the PDF with only the toolbar click\'s access', { timeout: 20000 });
    assert.match(clip, /^A book opened from the toolbar/);
    assert.equal(await settingsPage.evaluate((o) => chrome.permissions.contains({ origins: [`${o}/*`] }), 'http://pdfs.test'), false, 'no lasting access was given');
    console.log('Toolbar button on a pdfs.test PDF → Read this PDF → read', JSON.stringify(clip), 'with no lasting access');
    await stop(await ownTab(reader));

    // The same on a PDF on this computer (Chrome allows unpacked Tellry file URLs).
    const local = await browser.newPage();
    const localUrl = pathToFileURL(localFile).href;
    await local.goto(localUrl).catch(() => {});
    await local.bringToFront();
    await wait(1000);
    const tabs = (await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos;
    const seen = new Set(browser.targets());
    await cdp.send('Extensions.triggerAction', { id, targetId: tabs.find((t) => t.url.startsWith('file:'))?.targetId });
    const localPopup = await (await browser.waitForTarget((t) => !seen.has(t) && t.url().endsWith('/popup.html'), { timeout: 10000 })).asPage();
    await settled(localPopup);
    assert.equal(await localPopup.evaluate(() => document.querySelector('#read').textContent.trim()), 'Read this PDF');
    start = server.speech.length;
    const localReader = await readerFrom(localPopup, '#read', `${readerUrl}?pdf=${encodeURIComponent(localUrl)}&read=toggle`);
    await shownText(localReader);
    const localClip = await until(() => server.speech[start], 'reading the local PDF after the toolbar press', { timeout: 20000 });
    assert.match(localClip, /^A book on this computer/);
    assert.equal((await view(localReader)).source, 'Local book.pdf');
    console.log('Toolbar button on a file:// PDF → Read this PDF → read', JSON.stringify(localClip));
    await stop(await ownTab(localReader));
  } else {
    console.log(`Chrome ${major} can't press the toolbar button over DevTools: the real popup on a PDF is checked by hand there`);
  }

  assert.deepEqual(problems, []);
  console.log(`PDF reader view smoke passed on ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
}
