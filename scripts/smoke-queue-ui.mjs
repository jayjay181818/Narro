// Real-Chrome check of the reading queue's controls, through their normal entrypoints, clicked and
// typed as a person would:
//   - the popup (popup.html): "Add to queue" on a web page and on a reader view tab (refused for a
//     file chosen from this computer, and for a page already waiting); reordering and removing in
//     its list; its play and pause button; "More in settings";
//   - the settings page's Reading queue tab: adding by address, moving with the keyboard's focus
//     kept, resuming, skipping, the access that waiting pages need, removing, and clearing.
// PDFs in the queue are read in reader view, including one at an address that doesn't say it's a
// PDF. Speech comes from a server on loopback; only 127.0.0.1 is granted, and site.test (mapped to
// loopback) never is. Other host names resolve to nothing.
//
//   node build.mjs && node scripts/smoke-queue-ui.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs). Runs on Chrome 116 and a current Chrome.
import assert from 'node:assert/strict';
import { launchWithExtension, openSettings, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';
import { makePdf } from '../test/pdf-fixture.js';

const page = (lang, title, paragraphs) => ({ body: `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</main></body></html>` });
const pdf = (sentences) => ({ type: 'application/pdf', body: Buffer.from(makePdf([sentences.map((text, i) => [72, 700 - i * 20, 12, text])])) });
const server = await startServer({
  '/a.html': page('en', 'Harbour news', ['Boats left the harbour early.', 'The gulls stayed behind.', 'By noon the quay was quiet.', 'Evening came slowly.']),
  '/b.html': page('en', 'Garden notes', ['Plant the beans in May.', 'Water them every morning.']),
  '/extra.html': page('en', 'An extra page', ['This page is moved and then removed.']),
  '/doc.pdf': pdf(['Field notes from the first PDF.', 'It has a second sentence.']),
  '/paper': pdf(['A paper at an address without .pdf.', 'It is read in reader view too.']), // as arXiv's
});
const chrome = await launchWithExtension(process.argv[2] || 'dist', {
  args: ['--host-resolver-rules=MAP site.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
const problems = [];
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const settings = await openSettings(browser, id, {
    engine: 'localServer', autoScroll: false, rate: 3, localServer: { baseUrl: `${server.origin}/v1`, apiKey: '', model: 'kokoro', voice: 'af_heart' },
  });
  settings.on('pageerror', (error) => problems.push(`settings: ${error.message}`));
  // The Reading queue tab, as a person opens it.
  await settings.click('#tab-queue');
  await settings.waitForFunction(() => !document.querySelector('#section-queue').hidden);
  const url = (path) => `${server.origin}${path}`;
  const readerUrl = `chrome-extension://${id}/reader.html`;
  const queue = () => settings.evaluate(() => chrome.runtime.sendMessage({ type: 'queue', action: 'get' }));
  const rowsIn = (target, root) => target.evaluate((r) => [...document.querySelectorAll(`${r} .queue-list .queue-item`)].map((li) => ({
    title: li.querySelector('.queue-title').textContent,
    status: li.querySelector('.queue-status').textContent,
    pdf: !!li.querySelector('.queue-pdf'),
  })), root);
  const rows = () => rowsIn(settings, '#section-queue');
  const statusOf = async (title) => (await rows()).find((row) => row.title === title)?.status;
  const focused = (target) => target.evaluate(() => {
    const el = document.activeElement;
    return el?.closest('.queue-item') ? `${el.closest('.queue-item').querySelector('.queue-title').textContent} ${el.dataset.action}` : el?.id || el?.tagName;
  });
  // Scrolled to the middle first, as a person would, clear of the settings page's sticky header.
  const click = async (target, selector) => {
    await target.bringToFront();
    await target.$eval(selector, (el) => el.scrollIntoView({ block: 'center' }));
    await target.click(selector);
  };
  const rowButton = async (target, root, title, action) => {
    const index = (await rowsIn(target, root)).findIndex((row) => row.title === title);
    assert.ok(index >= 0, `${title} in ${root}`);
    return `${root} .queue-list .queue-item:nth-child(${index + 1}) button[data-action="${action}"]`;
  };

  // The popup, believing the tab `tabId` is the one it was opened on (Chrome opens it on the
  // active tab; here it's a page of its own).
  async function popupFor(tabId) {
    const popup = await browser.newPage();
    popup.on('pageerror', (error) => problems.push(`popup: ${error.message}`));
    await popup.evaluateOnNewDocument((tab) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active && info?.currentWindow ? [await chrome.tabs.get(tab)] : query(info));
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'load' });
    await popup.waitForFunction(() => !document.querySelector('#queue-add').disabled && !document.querySelector('.popup').hasAttribute('aria-busy'));
    return popup;
  }
  const popupAdd = async (tabId) => {
    const popup = await popupFor(tabId);
    await click(popup, '#queue-add');
    await popup.waitForFunction(() => document.querySelector('#status').textContent);
    // The count once the change has reached the popup.
    await wait(300);
    const result = await popup.evaluate(() => ({ status: document.querySelector('#status').textContent, error: document.querySelector('#status').classList.contains('error'), count: document.querySelector('#queue-count').textContent }));
    await popup.close();
    return result;
  };

  // --- Adding from the popup ------------------------------------------------------------------------
  const a = await browser.newPage();
  await a.goto(url('/a.html'));
  const aTab = await tabIdOf(settings, url('/a.html'));
  let added = await popupAdd(aTab);
  assert.deepEqual(added, { status: 'Added to the reading queue.', error: false, count: '1 waiting' });
  // A PDF in reader view: its address is queued (to read in reader view), not the reader page.
  const pdfReader = await browser.newPage();
  await pdfReader.goto(`${readerUrl}?pdf=${encodeURIComponent(url('/doc.pdf'))}`);
  await pdfReader.waitForFunction(() => document.querySelector('#reader-article')?.textContent.includes('Field notes'));
  const pdfReaderTab = await pdfReader.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  added = await popupAdd(pdfReaderTab);
  assert.deepEqual(added, { status: 'Added to the reading queue.', error: false, count: '2 waiting' });
  await pdfReader.close();
  // A file chosen in reader view can't be queued.
  const picker = await browser.newPage();
  await picker.goto(`${readerUrl}?pdf`);
  const pickerTab = await picker.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  added = await popupAdd(pickerTab);
  assert.deepEqual(added, { status: "A PDF chosen from this computer can't be queued: Tellry opens a file only when you choose it.", error: true, count: '2 waiting' });
  await picker.close();
  assert.equal((await popupAdd(aTab)).status, 'That page is already waiting in the queue.');
  console.log('Popup: added a page, and a PDF from its reader view tab; refused a chosen file and a duplicate');

  // --- Adding on the settings page ------------------------------------------------------------------
  await until(async () => (await rows()).length === 2, 'the settings page showing what the popup added');
  const farTitle = `site.test:${server.port}/b.html`;
  for (const address of [url('/b.html'), url('/paper'), `http://${farTitle}`, url('/extra.html')]) {
    await settings.bringToFront();
    await settings.click('#queue-url', { count: 3 });
    await settings.type('#queue-url', address);
    await settings.keyboard.press('Enter');
    await until(async () => (await settings.evaluate(() => document.querySelector('#section-queue .queue-message').textContent)) === 'Added.', `added ${address}`);
    await settings.evaluate(() => { document.querySelector('#section-queue .queue-message').textContent = ''; });
  }
  await until(async () => (await rows()).length === 6, 'six rows');
  const pdfTitle = (await rows())[1]?.title;
  const bTitle = `127.0.0.1:${server.port}/b.html`;
  const paperTitle = `127.0.0.1:${server.port}/paper`;
  const extraTitle = `127.0.0.1:${server.port}/extra.html`;
  assert.deepEqual((await rows()).map((row) => [row.title, row.status, row.pdf]), [
    ['Harbour news', 'Waiting', false],
    [pdfTitle, 'Waiting', true],
    [bTitle, 'Waiting', false],
    [paperTitle, 'Waiting', false],
    [farTitle, 'Waiting', false],
    [extraTitle, 'Waiting', false],
  ]);
  console.log(`Settings: added four by address (the PDF from reader view is named "${pdfTitle}")`);

  // --- Reordering and removing in the popup ---------------------------------------------------------
  let popup = await popupFor(aTab);
  await click(popup, '#queue summary');
  await popup.waitForFunction(() => document.querySelector('#queue .queue-list').checkVisibility?.() ?? true);
  assert.deepEqual((await rowsIn(popup, '#queue')).map((row) => row.title), (await rows()).map((row) => row.title), 'the popup lists the same pages');
  await click(popup, await rowButton(popup, '#queue', extraTitle, 'up'));
  await until(async () => (await rowsIn(popup, '#queue'))[4]?.title === extraTitle, 'the extra page moved up in the popup');
  assert.equal(await focused(popup), `${extraTitle} up`, "the popup's focus stays on the moved page");
  await until(async () => (await rows())[4]?.title === extraTitle, 'the settings page shows the new order');
  await click(popup, await rowButton(popup, '#queue', extraTitle, 'remove'));
  await until(async () => (await rowsIn(popup, '#queue')).length === 5, 'the extra page removed in the popup');
  assert.equal(await focused(popup), `${farTitle} remove`, 'focus on the page now in its place');
  await until(async () => (await rows()).length === 5, 'the settings page shows it gone');
  assert.equal(await popup.evaluate(() => document.querySelector('#queue-count').textContent), '5 waiting');
  console.log('Popup: moved a page up and removed it, keeping focus in the list');

  // --- Moving on the settings page, with the keyboard ------------------------------------------------
  await click(settings, await rowButton(settings, '#section-queue', bTitle, 'up'));
  await until(async () => (await rows())[1]?.title === bTitle, 'b moved up');
  assert.equal(await focused(settings), `${bTitle} up`, 'focus stays on the moved page');
  await settings.keyboard.press('Enter');
  await until(async () => (await rows())[0]?.title === bTitle, 'b moved to the top');
  assert.equal(await focused(settings), `${bTitle} down`, 'at the top it can only go down');
  await click(settings, await rowButton(settings, '#section-queue', bTitle, 'down'));
  await until(async () => (await rows())[1]?.title === bTitle, 'b back to second');
  console.log('Settings: moved a page up and down, keeping focus on it');

  // --- Playing from the popup, pausing there, and resuming on the settings page --------------------
  const spoken = server.speech.length;
  await click(popup, '#queue-toggle');
  await until(async () => (await statusOf('Harbour news')) === 'Reading', 'the first page read', { timeout: 20000 });
  await until(() => server.speech.slice(spoken).includes('Boats left the harbour early.'), 'the first page heard', { timeout: 20000 });
  await until(async () => (await popup.evaluate(() => document.querySelector('#queue-toggle').getAttribute('aria-label'))) === 'Pause the queue', 'the popup offering Pause');
  assert.equal(await settings.evaluate(() => document.querySelector('#queue-play').textContent), 'Pause');
  await click(popup, '#queue-toggle');
  await until(async () => (await statusOf('Harbour news')) === 'Paused', 'the page paused', { timeout: 10000 });
  await until(async () => (await popup.evaluate(() => document.querySelector('#queue-toggle').getAttribute('aria-label'))) === 'Resume the queue', 'the popup offering Resume');
  assert.equal(await settings.evaluate(() => document.querySelector('#queue-play').textContent), 'Resume');
  await popup.close();
  await click(settings, '#queue-play');
  await until(async () => (await statusOf('Harbour news')) === 'Reading', 'reading resumed', { timeout: 10000 });
  await until(async () => (await statusOf('Harbour news')) === 'Read', 'the first page read to its end', { timeout: 40000 });
  assert.ok(server.speech.slice(spoken).includes('Evening came slowly.'), 'read in the tab it was added from, to its end');
  console.log('Played from the popup, paused there, resumed on the settings page');

  await until(async () => (await statusOf('Garden notes')) === 'Read', 'b read', { timeout: 40000 });
  // The PDF: in reader view; skipped once it's heard.
  await until(async () => (await rows()).some((row) => row.pdf && row.status === 'Reading'), 'the PDF read', { timeout: 40000 });
  await until(() => server.speech.slice(spoken).includes('Field notes from the first PDF.'), 'the PDF read aloud', { timeout: 20000 });
  await click(settings, '#queue-skip-page');
  await until(async () => (await rows()).some((row) => row.pdf && row.status === 'Skipped'), 'the PDF skipped');
  // The PDF at an address that doesn't say so: found to be one, read in reader view.
  const paperReader = `${readerUrl}?pdf=${encodeURIComponent(url('/paper'))}`;
  await until(() => browser.targets().some((t) => t.url().startsWith(paperReader)), 'the paper opened again in reader view', { timeout: 40000 });
  await until(async () => (await rows()).filter((row) => row.pdf).length === 2, 'the paper marked as a PDF');
  await until(async () => (await queue()).items.find((item) => item.url === url('/paper'))?.status === 'done', 'the paper read to its end', { timeout: 60000 });
  assert.ok(server.speech.slice(spoken).includes('It is read in reader view too.'));
  // A site Tellry has no access to: waits for it, and the queue ends.
  await until(async () => !(await queue()).active, 'the queue to end', { timeout: 30000 });
  const end = await rows();
  console.log('Played:', JSON.stringify(end.map((row) => `${row.title}: ${row.status}`)));
  assert.equal(end.find((row) => row.title === farTitle)?.status, 'Needs access to site.test');
  const access = await settings.evaluate(() => ({ hidden: document.querySelector('#queue-access').hidden, text: document.querySelector('#queue-access-text').textContent, button: document.querySelector('#queue-allow').textContent }));
  assert.deepEqual(access, { hidden: false, text: 'Pages waiting on site.test need your permission for Tellry to read them.', button: 'Allow access' });
  assert.equal(await settings.evaluate(() => document.querySelector('#queue-play').disabled), true, 'nothing left to play');
  // The popup's row says the same.
  popup = await popupFor(aTab);
  await wait(300);
  assert.deepEqual(await popup.evaluate(() => [document.querySelector('#queue-count').textContent, document.querySelector('#queue-toggle').disabled, document.querySelector('#queue-skip').disabled]),
    ['nothing waiting · 1 needs access', true, true]);
  await popup.close();

  // --- Removing and clearing -------------------------------------------------------------------------
  const before = (await rows()).length;
  await click(settings, await rowButton(settings, '#section-queue', 'Garden notes', 'remove'));
  await until(async () => (await rows()).length === before - 1, 'removed');
  assert.match(await focused(settings), / remove$/, 'focus on the page now in its place');
  await click(settings, '#queue-clear-finished');
  await until(async () => (await rows()).length === 1, 'finished pages cleared');
  assert.deepEqual((await rows()).map((row) => row.title), [farTitle]);
  await click(settings, '#queue-clear-all');
  await until(async () => (await rows()).length === 0, 'all cleared');
  assert.equal(await settings.evaluate(() => document.querySelector('#section-queue .queue-empty').hidden), false);
  console.log('Removed one, cleared the finished pages, then the whole queue');

  // "More in settings" in the popup: the settings page, open already on another tab, comes forward
  // on its Reading queue tab.
  await click(settings, '#tab-keys');
  await settings.waitForFunction(() => document.querySelector('#section-queue').hidden);
  popup = await popupFor(aTab);
  await click(popup, '#queue summary');
  await click(popup, '#queue-manage');
  await settings.waitForFunction(() => !document.querySelector('#section-queue').hidden, { timeout: 10000 });
  assert.equal(await settings.evaluate(() => document.activeElement?.id), 'tab-queue');
  console.log('"More in settings" brought the settings page to its Reading queue tab');

  assert.deepEqual(problems, []);
  console.log(`PASS: queue UI on ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
}
