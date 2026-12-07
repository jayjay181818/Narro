// Real-Chrome check of Save as audio through its normal entrypoints, clicked as a person would: the
// popup's "Save as audio…" button, which hands its tab to the settings page's Save as audio tab, and
// that tab's buttons. It checks:
//   - from Chrome's own toolbar popup (Chrome 126 and later, where DevTools can press the toolbar
//     button), a page on a site Tellry was never given is quoted with only the access opening the
//     popup gives, after the popup has closed; Chrome 116 can't press the button, so there the
//     popup is a page of its own told which tab it's on;
//   - a voice failing at the third of five parts: one request for that part and none after; the
//     two parts before it saved from the page as a real .mp3 download, which Chrome decodes;
//   - "Quote the rest" quotes the three parts left without asking the voice for anything, and only
//     Make the MP3 makes them; that file is saved as a second .mp3, and the first is still there to
//     save again, also after a reload, until it's deleted (its file goes from Tellry's storage);
//   - while one file is being made another is refused as busy, and Try again starts it with the
//     same quote, only when pressed;
//   - a tab on a site never granted, with no toolbar click, is refused in words; a PDF in Chrome's
//     viewer is sent to reader view by the quote's own button, and quoted there;
//   - paid voices' quotes (ElevenLabs' "<$0.01", OpenAI's estimate) are agreed to but never started.
//   - a server marked Free at its address is quoted Free, with nothing to agree to, and made;
//   - with this month's spending limit reached (stop), a server marked Paid is sent nothing, and the
//     stopped file's "Spending limit" button opens Usage & spend.
// Speech comes from a stand-in speech server on loopback (the Local server voice), so nothing is
// paid for and no key is used. Tellry has no price for a local server (it may be a paid service), so
// unless it is marked Free each of its quotes, the rest's too, is agreed to ("may cost money") before Make the MP3. Only 127.0.0.1 is granted; site.test (mapped to loopback) never is.
// Every other host name resolves to nothing.
//
//   node build.mjs && node scripts/smoke-export-ui.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs). Runs on Chrome 116 and a current Chrome.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchWithExtension, openSettings, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';
import { startMockServer } from './mock-speech-server.mjs';
import { setServerCost } from '../src/local-profiles.js';
import { makePdf } from '../test/pdf-fixture.js';

const page = (title, paragraphs) => ({ body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</main></body></html>` });
const RIVERS = ['The river bends twice.', 'The mill stands on the second bend.', 'Its wheel has not turned for years.', 'Children still throw sticks from the bridge.', 'The sticks reach the sea in a week.'];
const LONG = Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1} of a long read, one sentence long.`);
const server = await startServer({
  '/rivers.html': page('Rivers', RIVERS),
  '/long.html': page('A long read', LONG),
  '/short.html': page('Short', ['A short page waits its turn.']),
  '/doc.pdf': { type: 'application/pdf', body: Buffer.from(makePdf([[[72, 700, 12, 'Field notes from a PDF.'], [72, 680, 12, 'It has a second sentence.']]])) },
});
const voice = await startMockServer();
const slow = await startMockServer({ delay: 600 });
const downloads = mkdtempSync(join(tmpdir(), 'narro-export-downloads-'));
const chrome = await launchWithExtension(process.argv[2] || 'dist', {
  args: ['--host-resolver-rules=MAP site.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
const problems = [];
const spokenTo = (mock) => mock.requests.filter((r) => r.input).map((r) => r.input);
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const major = Number(chrome.version.match(/\/(\d+)\./)[1]);
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  const local = (baseUrl) => ({ engine: 'localServer', rate: 1, localServer: { baseUrl, apiKey: '', model: 'kokoro', voice: 'af_heart' } });
  const settings = await openSettings(browser, id, local(voice.url));
  settings.on('pageerror', (error) => problems.push(`settings: ${error.message}`));
  const setVoice = (value) => settings.evaluate(async (change) => {
    const { settings: stored } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...stored, ...change, localServer: { ...stored.localServer, ...change.localServer } } });
  }, value);
  // Scrolled to the middle first, as a person would, clear of the settings page's sticky header.
  const click = async (target, selector) => {
    await target.bringToFront();
    await target.$eval(selector, (el) => el.scrollIntoView({ block: 'center' }));
    await target.click(selector);
  };

  // The popup, believing the tab `tabId` is the one it was opened on (Chrome opens it on the active
  // tab; here it's a page of its own).
  async function popupFor(tabId) {
    const popup = await browser.newPage();
    popup.on('pageerror', (error) => problems.push(`popup: ${error.message}`));
    await popup.evaluateOnNewDocument((tab) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active && info?.currentWindow ? [await chrome.tabs.get(tab)] : query(info));
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'load' });
    return popup;
  }
  // Chrome's own popup, opened by pressing Tellry's toolbar button on the tab showing `url`.
  async function toolbarPopup(url) {
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const targetId = targetInfos.find((t) => t.url === url)?.targetId;
    assert.ok(targetId, `a tab showing ${url}`);
    const known = new Set(browser.targets());
    await cdp.send('Extensions.triggerAction', { id, targetId });
    const target = await browser.waitForTarget((t) => !known.has(t) && t.url().endsWith('/popup.html'), { timeout: 10000 });
    const popup = (await target.page()) ?? (await target.asPage());
    popup.on('pageerror', (error) => problems.push(`toolbar popup: ${error.message}`));
    return popup;
  }
  // "Save as audio…" pressed in `popup`, once its button is where it will stay: the settings page
  // (already open) shows its Save as audio tab, quoting the popup's tab.
  async function saveFrom(popup) {
    await popup.waitForFunction(() => !document.querySelector('#save-audio').disabled && !document.querySelector('.popup').hasAttribute('aria-busy'), { timeout: 10000 });
    await until(async () => {
      const at = () => popup.evaluate(() => JSON.stringify(document.querySelector('#save-audio').getBoundingClientRect()));
      const first = await at();
      await wait(200);
      return first === (await at());
    }, 'the popup settled');
    await popup.click('#save-audio');
    await settings.waitForFunction(() => !document.querySelector('#section-export').hidden && document.querySelector('#tab-export').getAttribute('aria-selected') === 'true', { timeout: 10000 });
    if (!popup.isClosed()) await popup.close().catch(() => {});
    return quoted();
  }
  const view = () => settings.evaluate(() => {
    const shown = (s) => !document.querySelector(s).hidden;
    const fact = (term) => [...document.querySelectorAll('#export-facts > div')].find((row) => row.querySelector('dt').textContent === term)?.querySelector('dd').textContent ?? null;
    return {
      name: shown('#export-quote') ? document.querySelector('#export-name').textContent : null,
      waiting: shown('#export-wait'),
      text: fact('Text'),
      cost: fact('Cost'),
      agree: shown('#export-agree-row') ? document.querySelector('#export-agree-text').textContent : null,
      notice: shown('#export-notice') ? document.querySelector('#export-notice-text').textContent : null,
      problem: shown('#export-problem') ? document.querySelector('#export-problem').textContent : null,
      start: shown('#export-start') ? `${document.querySelector('#export-start').textContent}${document.querySelector('#export-start').disabled ? ' (disabled)' : ''}` : null,
    };
  });
  const quoted = () => until(async () => { const v = await view(); return v.name && !v.waiting && (v.cost || v.problem) ? v : null; }, 'a quote', { timeout: 20000 });
  const rows = () => settings.evaluate(() => [...document.querySelectorAll('#export-files .export-file')].map((li) => ({
    name: li.querySelector('.export-file-name').textContent,
    part: li.querySelector('.export-part')?.textContent ?? null,
    status: li.querySelector('.export-file-status').textContent,
    buttons: [...li.querySelectorAll('button')].map((b) => b.textContent),
  })));
  const rowWhere = (test, what, options) => until(async () => (await rows()).find(test) ?? null, what, options);
  // A row's button, by its label as a screen reader hears it ("Save MP3: Rivers, part 2").
  const button = (label) => `#export-files button[aria-label="${label}"]`;
  const quoteId = () => settings.evaluate(() => chrome.storage.session.get('exportQuote').then((s) => s.exportQuote?.id ?? null));
  const status = (exportId) => settings.evaluate((e) => chrome.runtime.sendMessage({ type: 'export-status', exportId: e }), exportId);
  const exportFiles = () => settings.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('narro-exports', { create: true });
    const files = {};
    for await (const [name, handle] of dir.entries()) files[name] = (await handle.getFile()).size;
    return files;
  });
  const reads = (url) => settings.evaluate((u) => fetch(u).then((r) => r.arrayBuffer()).then((b) => b.byteLength, () => null), url);
  // A file saved to the downloads folder by a Save button: the whole of it, as an MP3 Chrome decodes.
  async function downloaded(name, bytes) {
    const path = join(downloads, name);
    await until(() => existsSync(path) && !readdirSync(downloads).some((f) => f.endsWith('.crdownload')) && readFileSync(path).length === bytes, `${name}, ${bytes} bytes`, { timeout: 20000 });
    const data = readFileSync(path);
    assert.ok(data[0] === 0xff && (data[1] & 0xe0) === 0xe0, `${name} starts with an MP3 frame`);
    const seconds = await settings.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return (await new OfflineAudioContext(1, 1, 24000).decodeAudioData(bytes.buffer)).duration;
    }, data.toString('base64'));
    return { path, seconds };
  }

  // --- The popup's button: a page quoted, from a site Tellry was never given where Chrome allows ------
  let rivers;
  let tabWay;
  if (major >= 126) {
    const riversUrl = `http://site.test:${server.port}/rivers.html`;
    rivers = await browser.newPage();
    await rivers.goto(riversUrl);
    await rivers.bringToFront();
    const quote = await saveFrom(await toolbarPopup(riversUrl));
    assert.equal(await settings.evaluate(() => chrome.permissions.contains({ origins: ['http://site.test/*'] })), false, 'no lasting access to site.test');
    tabWay = `the toolbar popup on ${riversUrl}, a site never granted, quoted after the popup closed`;
    assert.equal(quote.name, 'Rivers');
  } else {
    rivers = await browser.newPage();
    await rivers.goto(`${server.origin}/rivers.html`);
    await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/rivers.html`)));
    tabWay = 'the popup as a page of its own (Chrome 116 has no way for DevTools to press the toolbar button)';
  }
  const UNKNOWN = "UnknownTellry doesn't know what this voice charges, so it can't say what this file costs.";
  const MAY_COST = "I understand this file may cost money, and that Tellry can't say how much.";
  let quote = await view();
  assert.deepEqual(quote, { name: 'Rivers', waiting: false, text: '171 characters, in 5 parts', cost: UNKNOWN, agree: MAY_COST, notice: null, problem: null, start: 'Make the MP3 (disabled)' });
  assert.equal(await settings.evaluate(() => document.activeElement?.id), 'export-name', 'focus on the quote');
  assert.deepEqual(spokenTo(voice), [], 'a quote asks the voice for nothing');
  await click(settings, '#export-agree');
  assert.equal((await view()).start, 'Make the MP3');
  console.log(`Quoted "Rivers" (5 parts, a price Tellry doesn't know, agreed to) from ${tabWay}`);

  // --- Made with the voice failing at the third part: the two before it saved -----------------------
  voice.setFail((input) => input === RIVERS[2]);
  const first = await quoteId();
  await click(settings, '#export-start');
  let row = await rowWhere((r) => r.status.startsWith('Stopped:'), 'the file stopping', { timeout: 30000 });
  assert.match(row.status, /^Stopped: .*500.* The first 2 of 5 parts are in the file\.$/);
  assert.deepEqual([row.name, row.part, row.buttons], ['Rivers', null, ['Save the finished part', 'Quote the rest', 'Delete']]);
  assert.deepEqual(spokenTo(voice), RIVERS.slice(0, 3), 'one request for the failing part, none after it');
  const partial = (await status(first)).partial;
  assert.equal(partial.completedClips, 2);
  await click(settings, button('Save the finished part: Rivers'));
  let file = await downloaded('Rivers (part 1).mp3', partial.bytes);
  assert.ok(Math.abs(file.seconds - partial.seconds) < 0.15, `part 1 decodes to ${file.seconds} s (${partial.seconds} s made)`);
  console.log(`Stopped at part 3 of 5 (${row.status.replace(/^Stopped: (.*?) The first.*$/, '$1')}); "Save the finished part" downloaded "Rivers (part 1).mp3", ${partial.bytes} bytes, ${file.seconds.toFixed(2)} s`);
  rmSync(file.path);

  // --- The rest: quoted only when asked, made only on Make the MP3, saved as part 2 ----------------
  voice.setFail(() => false);
  await click(settings, button('Quote the rest: Rivers'));
  quote = await quoted();
  assert.deepEqual(quote, { name: 'Rivers: the rest (part 2)', waiting: false, text: '114 characters, in 3 parts', cost: UNKNOWN, agree: MAY_COST, notice: null, problem: null, start: 'Make the MP3 (disabled)' });
  await wait(1000);
  assert.equal(spokenTo(voice).length, 3, 'quoting the rest asks the voice for nothing');
  await click(settings, '#export-agree');
  await click(settings, '#export-start');
  row = await rowWhere((r) => r.part === 'Part 2' && r.status.startsWith('Ready:'), 'part 2 made', { timeout: 30000 });
  assert.deepEqual(spokenTo(voice).slice(3), RIVERS.slice(2), 'the three parts left, from the one that failed');
  assert.deepEqual((await rows()).map((r) => [r.part, r.status.split(':')[0], r.buttons]), [
    ['Part 2', 'Ready', ['Save MP3', 'Delete']],
    ['Part 1', 'Stopped', ['Save the finished part', 'Quote the rest', 'Delete']],
  ]);
  const second = (await settings.evaluate(() => chrome.storage.session.get('exportFiles').then((s) => s.exportFiles)))[0].id;
  const rest = await status(second);
  assert.equal(rest.done, true);
  await click(settings, button('Save MP3: Rivers, part 2'));
  file = await downloaded('Rivers (part 2).mp3', rest.bytes);
  assert.ok(Math.abs(file.seconds - rest.seconds) < 0.15, `part 2 decodes to ${file.seconds} s (${rest.seconds} s made)`);
  console.log(`"Quote the rest" quoted 3 parts with nothing spoken; Make the MP3 made them; "Save MP3" downloaded "Rivers (part 2).mp3", ${rest.bytes} bytes, ${file.seconds.toFixed(2)} s`);

  // The first part is still there to save, also after a reload.
  await click(settings, button('Save the finished part: Rivers, part 1'));
  file = await downloaded('Rivers (part 1).mp3', partial.bytes);
  await settings.reload({ waitUntil: 'load' });
  await settings.waitForFunction(() => !document.querySelector('#section-export').hidden);
  await until(async () => (await rows()).length === 2 && !(await rows()).some((r) => r.status === 'Checking…'), 'both parts, after a reload');
  assert.deepEqual((await rows()).map((r) => [r.part, r.status.split(':')[0], r.buttons]), [
    ['Part 2', 'Ready', ['Save MP3', 'Delete']],
    ['Part 1', 'Stopped', ['Save the finished part', 'Quote the rest', 'Delete']],
  ]);
  rmSync(file.path);
  await click(settings, button('Save the finished part: Rivers, part 1'));
  await downloaded('Rivers (part 1).mp3', partial.bytes);
  console.log('With part 2 made, part 1 was saved again, before and after a reload of the settings page');

  // Delete: part 1's URL stops reading and its file leaves Tellry's storage; part 2's stays.
  assert.equal(Object.keys(await exportFiles()).length, 2);
  await click(settings, button('Delete: Rivers, part 1'));
  await until(async () => (await rows()).length === 1, 'part 1 deleted');
  assert.equal(await reads(partial.url), null, "part 1's URL no longer reads");
  assert.equal(await reads(rest.url), rest.bytes, "part 2's still does");
  assert.deepEqual(Object.values(await exportFiles()), [rest.bytes]);
  assert.deepEqual((await rows()).map((r) => [r.name, r.part, r.buttons]), [['Rivers', 'Part 2', ['Save MP3', 'Delete']]]);
  await click(settings, button('Delete: Rivers, part 2'));
  await until(async () => (await rows()).length === 0, 'part 2 deleted');
  assert.deepEqual(await exportFiles(), {});
  console.log("Delete released each part: its URL stopped reading and its file left Tellry's storage");

  // --- Busy: a second file refused while one is made, started with the same quote on Try again ------
  await setVoice(local(slow.url));
  const long = await browser.newPage();
  await long.goto(`${server.origin}/long.html`);
  await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/long.html`)));
  await click(settings, '#export-agree');
  await click(settings, '#export-start');
  await rowWhere((r) => r.name === 'A long read' && /^Making the file: \d of 8 parts done\.$/.test(r.status), 'the long file being made', { timeout: 20000 });
  const short = await browser.newPage();
  await short.goto(`${server.origin}/short.html`);
  await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/short.html`)));
  const shortQuote = await quoteId();
  await click(settings, '#export-agree');
  await click(settings, '#export-start');
  await until(async () => (await view()).notice, 'the refusal');
  quote = await view();
  assert.match(quote.notice, /^Another file is still being made\. Press Try again once it has finished\./);
  assert.equal(quote.start, 'Try again');
  assert.equal(await quoteId(), shortQuote, 'the same quote, kept');
  await rowWhere((r) => r.name === 'A long read' && r.status.startsWith('Ready:'), 'the long file made', { timeout: 30000 });
  await wait(800);
  assert.ok(!spokenTo(slow).includes('A short page waits its turn.'), 'nothing started by itself');
  assert.equal(await quoteId(), shortQuote);
  await click(settings, '#export-start');
  await rowWhere((r) => r.name === 'Short' && r.status.startsWith('Ready:'), 'the short file made, on Try again', { timeout: 20000 });
  assert.equal(spokenTo(slow).filter((t) => t === 'A short page waits its turn.').length, 1);
  console.log('Busy: the second file was refused while the first was made; Try again, pressed after, made it with the same quote');
  for (const name of ['Short', 'A long read']) {
    await click(settings, button(`Delete: ${name}`));
    await until(async () => !(await rows()).some((r) => r.name === name), `${name} deleted`);
  }

  // --- A tab Tellry may not read: the popup's request for a site.test tab no toolbar click was made on
  // (as when the tab has moved on to another site since). The background refuses it, in words.
  const far = await browser.newPage();
  await far.goto(`http://site.test:${server.port}/short.html`);
  await far.bringToFront();
  const farTab = await settings.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  assert.ok(Number.isInteger(farTab), 'the site.test tab');
  await settings.evaluate((tabId) => chrome.storage.session.set({ exportRequest: { tabId, title: 'Far away' } }), farTab);
  await settings.bringToFront();
  quote = await quoted();
  assert.deepEqual([quote.name, quote.problem, quote.start, quote.cost], ['Far away', "Tellry can't read this page. Open Tellry's popup on the page and press Save as audio… again.", null, null]);
  assert.equal(await settings.evaluate(() => document.querySelector('#export-retry').hidden ? null : document.querySelector('#export-retry').textContent), 'Try again');
  await click(settings, '#export-dismiss');
  await far.close();
  console.log(`A tab on a site never granted, with no toolbar click: "${quote.problem}"`);

  // --- A PDF in Chrome's viewer: its text isn't in the tab, so it's opened in reader view to quote ---
  const pdfUrl = `${server.origin}/doc.pdf`;
  const pdfTab = await browser.newPage();
  await pdfTab.goto(pdfUrl).catch(() => {});
  await wait(1000);
  const heardBefore = spokenTo(slow).length;
  quote = await saveFrom(await popupFor(await tabIdOf(settings, pdfUrl)));
  assert.deepEqual([quote.problem, quote.start], ["This is a PDF in Chrome's viewer, which doesn't give Tellry its text. Open it in reader view, then press Save as audio… in Tellry's popup there.", null]);
  assert.equal(await settings.evaluate(() => document.querySelector('#export-retry').textContent), 'Open in reader view');
  const readerUrl = `chrome-extension://${id}/reader.html?pdf=${encodeURIComponent(pdfUrl)}`;
  const known = new Set(browser.targets());
  await click(settings, '#export-retry');
  const reader = await (await browser.waitForTarget((t) => !known.has(t) && t.url() === readerUrl, { timeout: 15000 })).page();
  await reader.waitForFunction(() => document.querySelector('#reader-article')?.textContent.includes('Field notes'), { timeout: 20000 });
  await until(async () => (await view()).problem?.startsWith('The PDF is open in reader view'), 'told where it opened');
  const readerTab = await reader.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  quote = await saveFrom(await popupFor(readerTab));
  assert.deepEqual([quote.text, quote.problem, quote.start], ['49 characters, in 1 part', null, 'Make the MP3 (disabled)']);
  assert.equal(spokenTo(slow).length, heardBefore, 'nothing spoken');
  await click(settings, '#export-dismiss');
  await reader.close();
  await pdfTab.close();
  console.log(`A PDF in Chrome's viewer: opened in reader view by the quote's own button, and quoted there as "${quote.name}" (${quote.text})`);

  // --- A server marked Free at its address: nothing to agree to, made on Make the MP3 ----------------
  const desk = (sid, cost) => {
    const profile = { id: sid, name: 'Desk', baseUrl: voice.url, model: 'kokoro', voices: '', voice: 'af_heart' };
    assert.ok(setServerCost(profile, cost), `cost ${cost}`);
    return profile;
  };
  await setVoice({ engine: 'localServer', localServer: { baseUrl: voice.url }, localServerProfiles: [desk('free', 'free')], activeLocalProfile: 'free' });
  quote = await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/short.html`)));
  assert.deepEqual([quote.cost, quote.agree, quote.start], ['Free', null, 'Make the MP3'], 'free: nothing to agree to');
  const freeAsked = spokenTo(voice).length;
  await click(settings, '#export-start');
  await rowWhere((r) => r.name === 'Short' && r.status.startsWith('Ready:'), 'the free file made', { timeout: 20000 });
  assert.equal(spokenTo(voice).length, freeAsked + 1, 'its one part asked for once');
  await click(settings, button('Delete: Short'));
  await until(async () => !(await rows()).some((r) => r.name === 'Short'), 'Short deleted');
  console.log('A server marked Free at its address: quoted "Free" with nothing to agree to; Make the MP3 made it');

  // --- This month's spending limit reached: a server marked Paid is sent nothing, and the limit is a
  // press away. The month's spending ($2 over a $1 limit) is written into storage, as smoke-spending does.
  await setVoice({ localServerProfiles: [desk('paid', 'paid')], activeLocalProfile: 'paid', budget: { monthlyLimit: 1, warnAt: 0.8, whenReached: 'stop' } });
  await settings.evaluate(() => {
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const bucket = { clips: 1, failed: 0, attempts: 1, chars: 900, ms: 60_000, lostMs: 0, estimatedMs: 0, heardMs: 0, micros: 2_000_000, unpricedMs: 0, estimatedPriceMs: 0 };
    return chrome.storage.local.set({ usage: { format: 1, days: { [day]: { 'gemini|gemini-3.8-flash-tts': bucket } }, recent: [] } });
  });
  quote = await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/short.html`)));
  assert.deepEqual([quote.agree, quote.start], [MAY_COST, 'Make the MP3 (disabled)'], 'a paid server: agreed to first');
  const paidAsked = spokenTo(voice).length;
  await click(settings, '#export-agree');
  await click(settings, '#export-start');
  // Refused at Start (the quote's notice), or stopped before its first part (the file's row).
  const stopped = await until(async () => {
    const v = await view();
    if (v.notice) return { where: 'notice', text: v.notice, control: '#export-notice-action' };
    const row = (await rows()).find((r) => r.name === 'Short' && r.status.startsWith('Stopped'));
    return row ? { where: 'row', text: row.status, control: button('Spending limit: Short') } : null;
  }, 'the limit to stop it');
  assert.match(stopped.text, /spending limit is reached, so nothing (more )?was sent to the paid voice/);
  assert.equal(spokenTo(voice).length, paidAsked, 'no speech asked for');
  await click(settings, stopped.control);
  await settings.waitForFunction(() => !document.querySelector('#section-usage').hidden && document.querySelector('#tab-usage').getAttribute('aria-selected') === 'true', { timeout: 10000 });
  console.log(`The spending limit reached, a server marked Paid: nothing sent; "${stopped.text.replace(/ Raise.*$/, '')}" (${stopped.where}), and its button opened Usage & spend`);
  await click(settings, '#tab-export');
  if (stopped.where === 'row') await click(settings, button('Delete: Short'));
  else await click(settings, '#export-dismiss');
  await settings.evaluate(() => chrome.storage.local.remove('usage'));
  await setVoice({ localServerProfiles: [], activeLocalProfile: null, budget: { monthlyLimit: 0, warnAt: 0.8, whenReached: 'warn' } });

  // --- Paid voices: their quotes, agreed to, never started ------------------------------------------
  const heard = spokenTo(voice).length + spokenTo(slow).length;
  const startsBefore = await settings.evaluate(() => chrome.storage.session.get('exportFiles').then((s) => s.exportFiles?.length ?? 0));
  await setVoice({ engine: 'elevenlabs' });
  quote = await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/short.html`)));
  assert.equal(quote.cost, '<$0.0128 characters at $0.04 per 1,000. ElevenLabs may take it from your plan instead.');
  assert.deepEqual([quote.agree, quote.start], ['I agree to pay <$0.01 for this file.', 'Make the MP3 (disabled)']);
  await click(settings, '#export-agree');
  assert.equal((await view()).start, 'Make the MP3', 'agreed: Make the MP3 can be pressed (and is not)');
  await click(settings, '#export-dismiss');
  assert.equal((await view()).name, null, 'the quote closed');
  await setVoice({ engine: 'openai', openai: { model: 'gpt-4o-mini-tts', voice: 'alloy' } });
  quote = await saveFrom(await popupFor(await tabIdOf(settings, `${server.origin}/long.html`)));
  assert.match(quote.cost, /^About (<\$0\.01|\$0\.\d\d)An estimate from the length(: between .*)?, at \$0\.0\d+ a minute\.$/);
  assert.match(quote.agree, /^I agree to pay about /);
  assert.equal(quote.start, 'Make the MP3 (disabled)');
  await click(settings, '#export-dismiss');
  assert.equal(spokenTo(voice).length + spokenTo(slow).length, heard, 'no speech asked for');
  assert.equal(await settings.evaluate(() => chrome.storage.session.get('exportFiles').then((s) => s.exportFiles?.length ?? 0)), startsBefore, 'no file started');
  console.log(`Paid quotes shown with what to agree to, never started: ElevenLabs "<$0.01", OpenAI "${quote.cost.replace(/An estimate.*/, '')}"`);

  assert.deepEqual(problems, []);
  console.log(`Save as audio smoke passed on ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
  await voice.close();
  await slow.close();
  rmSync(downloads, { recursive: true, force: true });
}
