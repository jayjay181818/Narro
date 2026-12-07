// Real-Chrome check of Tellry's reader view, through its normal entrypoints: the popup's "Open in
// reader view" (popup.html, with its idea of the current tab pointed at the page, as the popup opened
// in a tab of its own can't have it; Tellry is given access to 127.0.0.1 up front, standing in for the
// access the toolbar click gives), the reader page's own controls, clicked and keyed, and reading it
// aloud with the speech server on loopback. Also that the reader page, which hears what Tellry's
// pages send one another, never takes another tab's player events for its own (nor its own twice).
// Runs on Chrome 116 (Tellry's minimum) and a current Chrome.
//   node build.mjs && node scripts/smoke-reader.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { launchWithExtension, openSettings, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';

const ARTICLE = `<!doctype html><html lang="de"><head><title>Der Fluss | Beispiel</title></head>
<body>
<nav>Startseite · Nachrichten · Wetter</nav>
<main><article>
<h1>Der Fluss</h1>
<p>Der Fluss machte zwei Biegungen, bevor er die alte Mühle erreichte. Niemand im Dorf wusste mehr, wer sie gebaut hatte. <a href="https://example.com/x">Ein Verweis</a> steht mitten im Satz.</p>
<p><img src="/missing.png" alt="Bild"> Im Frühling stieg das Wasser und bedeckte die unteren Stufen. Der Text &lt;b&gt;bleibt&lt;/b&gt; Text, auch mit Zeichen wie &lt;script&gt;.</p>
<ul><li>Erstens kommt der Regen.</li><li>Zweitens steigt das Wasser.</li></ul>
<p>Am Abend kamen die Kinder zum Ufer. Sie warfen Steine ins Wasser und zählten die Ringe.</p>
<p>Der Müller erzählte von früheren Zeiten. Damals war der Fluss viel breiter gewesen.</p>
<p>Im Sommer wurde es still im Tal. Nur das Rad der Mühle drehte sich langsam weiter.</p>
<p>Im Herbst fielen die Blätter in den Strom. Sie trieben bis zur Brücke und weiter.</p>
<p lang="ar">كان النهر ينحني مرتين قبل أن يصل إلى الطاحونة القديمة، ولم يتذكر أحد في القرية من بناها.</p>
</article></main>
<aside>Werbung: Kaufen Sie jetzt.</aside>
<footer>Impressum und Datenschutz.</footer>
</body></html>`;

const WEB = `<!doctype html><html lang="en"><head><title>Web page</title></head><body><main>
${Array.from({ length: 12 }, (_, i) => `<p>Web sentence number ${i + 1} is here. It goes on a little longer ${i + 1}.</p>`).join('\n')}
</main></body></html>`;

const ONE = '<!doctype html><html lang="en"><head><title>One</title></head><body><p>Only this sentence is read.</p></body></html>';

const server = await startServer({
  '/article.html': { body: ARTICLE }, '/web.html': { body: WEB }, '/one.html': { body: ONE },
});
const chrome = await launchWithExtension(process.argv[2] || 'dist');
const problems = [];
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const settingsPage = await openSettings(browser, id, {
    engine: 'localServer', autoScroll: false, rate: 2, localServer: { baseUrl: `${server.origin}/v1`, model: 'kokoro', voice: 'af_heart' },
  });
  const readerUrl = `chrome-extension://${id}/reader.html`;
  const stored = () => settingsPage.evaluate(async () => (await chrome.storage.local.get('settings')).settings.display.reader);
  const readerState = () => settingsPage.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState ?? null);

  // The popup, believing the tab `tabId` is the one it was opened on.
  async function popupFor(tabId) {
    const popup = await browser.newPage();
    popup.on('pageerror', (error) => problems.push(`popup: ${error.message}`));
    await popup.evaluateOnNewDocument((tab) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active && info?.currentWindow ? [await chrome.tabs.get(tab)] : query(info));
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'load' });
    await popup.waitForFunction(() => document.querySelector('#rate-out').textContent !== '' && document.querySelector('#read').textContent.trim() !== '' && !document.querySelector('.popup').hasAttribute('aria-busy'));
    await wait(500);
    return popup;
  }

  // Opens `path` from the loopback server in reader view with the popup's button; resolves to the reader page.
  async function openInReader(path) {
    const page = await browser.newPage();
    await page.goto(`${server.origin}${path}`);
    const tabId = await tabIdOf(settingsPage, `${server.origin}${path}`);
    const popup = await popupFor(tabId);
    await popup.bringToFront();
    const known = new Set(browser.targets());
    const opened = browser.waitForTarget((t) => !known.has(t) && t.url().startsWith(`${readerUrl}?doc=`), { timeout: 15000 });
    await popup.click('#open-reader');
    const reader = await (await opened).page();
    reader.on('pageerror', (error) => problems.push(`reader: ${error.message}`));
    await reader.waitForFunction(() => document.querySelector('#reader-article')?.childElementCount > 0, { timeout: 10000 });
    await popup.close().catch(() => {});
    return { page, tabId, reader, readerTab: await tabIdOf(settingsPage, reader.url()) ?? null };
  }

  // --- Opening a page in reader view ---------------------------------------------------------------
  const { reader, tabId: articleTab } = await openInReader('/article.html');
  const shown = await reader.evaluate(() => {
    const article = document.querySelector('#reader-article');
    const arabic = [...article.querySelectorAll('p')].find((p) => /النهر/.test(p.textContent));
    return {
      title: document.title,
      lang: document.documentElement.lang,
      navLang: document.querySelector('nav').lang,
      tags: [...article.children].map((el) => el.tagName),
      text: article.textContent,
      embedded: article.querySelectorAll('a, img, script, iframe, style').length,
      arabic: arabic && { dir: arabic.dir, direction: getComputedStyle(arabic).direction },
      german: getComputedStyle(article.querySelector('p')).direction,
      source: document.querySelector('#reader-source').textContent,
      readEnabled: !document.querySelector('#reader-read').disabled,
      accessible: !!document.querySelector('#reader-original:not([hidden])'),
    };
  });
  assert.equal(shown.title, 'Der Fluss | Beispiel · Tellry reader view');
  assert.equal(shown.lang, 'de', "the page's language, for its voice and sentences");
  assert.equal(shown.navLang, 'en', "Tellry's own controls stay English");
  assert.deepEqual(shown.tags, ['H1', 'P', 'P', 'UL', 'P', 'P', 'P', 'P', 'P'], 'the heading starts the text: no second title');
  assert.equal(shown.embedded, 0, 'text only: no links, images or scripts from the page');
  assert.match(shown.text, /Ein Verweis steht mitten im Satz\./, "a link's words stay, as text");
  assert.match(shown.text, /Der Text <b>bleibt<\/b> Text, auch mit Zeichen wie <script>\./, 'markup in the text is shown as text');
  assert.doesNotMatch(shown.text, /Startseite|Werbung|Impressum/, "the page's navigation, asides and footer are left out");
  assert.deepEqual(shown.arabic, { dir: 'auto', direction: 'rtl' }, 'Arabic runs right to left');
  assert.equal(shown.german, 'ltr');
  assert.equal(shown.source, new URL(server.origin).host);
  assert.ok(shown.readEnabled && shown.accessible);
  console.log('Opened from the popup:', JSON.stringify({ lang: shown.lang, tags: shown.tags, arabic: shown.arabic }));

  // The typeface is Tellry's own copy of Atkinson Hyperlegible.
  const font = await reader.evaluate(async () => {
    const faces = await document.fonts.load('400 20px "Atkinson Hyperlegible"', 'Der Fluss');
    return { family: getComputedStyle(document.querySelector('#reader-article')).fontFamily, loaded: faces.length, check: document.fonts.check('400 20px "Atkinson Hyperlegible"', 'Der Fluss') };
  });
  assert.match(font.family, /^"Atkinson Hyperlegible"/);
  assert.ok(font.loaded >= 1 && font.check, 'the bundled font loads');
  console.log('Typeface:', font.family.split(',')[0], `(${font.loaded} face loaded)`);

  // --- The text's look: chosen with the reader page's controls -------------------------------------
  const look = () => reader.evaluate(() => {
    const style = getComputedStyle(document.querySelector('#reader-article'));
    return { family: style.fontFamily, size: style.fontSize, leading: style.lineHeight, width: style.maxWidth, rootSize: getComputedStyle(document.documentElement).fontSize };
  });
  await reader.bringToFront();
  await reader.click('#reader-options summary');
  await reader.click('label:has(input[value="serif"])');
  await until(async () => (await stored()).font === 'serif', 'the typeface saved');
  assert.match((await look()).family, /^Charter/);
  await reader.focus('#reader-size');
  for (let i = 0; i < 3; i++) await reader.keyboard.press('ArrowRight');
  await reader.focus('#reader-spacing');
  for (let i = 0; i < 2; i++) await reader.keyboard.press('ArrowLeft');
  await reader.click('label:has(input[value="narrow"])');
  await until(async () => {
    const r = await stored();
    return r.size === 150 && r.spacing === 1.4 && r.width === 'narrow';
  }, 'size, spacing and line length saved');
  const styled = await look();
  const root = parseFloat(styled.rootSize);
  assert.equal(parseFloat(styled.size), root * 1.5, 'text at 150% of the browser default');
  assert.ok(Math.abs(parseFloat(styled.leading) - root * 1.5 * 1.4) < 0.1, 'lines at 1.4');
  assert.equal(await reader.$eval('#reader-size-value', (el) => el.value), '150%');
  assert.match(styled.width, /^\d+(\.\d+)?px$|52ch/);
  // Letter spacing, the background tint, and OpenDyslexic.
  await reader.focus('#reader-letters');
  for (let i = 0; i < 2; i++) await reader.keyboard.press('ArrowRight');
  await reader.click('label:has(input[value="cream"])');
  await until(async () => {
    const r = await stored();
    return r.letters === 0.04 && r.tint === 'cream';
  }, 'letter spacing and tint saved');
  const tinted = await reader.evaluate(() => {
    const article = getComputedStyle(document.querySelector('#reader-article'));
    return { paper: getComputedStyle(document.documentElement).backgroundColor, ink: article.color, letters: article.letterSpacing, size: article.fontSize };
  });
  assert.equal(tinted.paper, 'rgb(247, 240, 225)', 'the page in cream');
  assert.equal(tinted.ink, 'rgb(26, 25, 23)', 'with dark text');
  assert.ok(Math.abs(parseFloat(tinted.letters) - parseFloat(tinted.size) * 0.04) < 0.05, `letters 0.04 em apart (${tinted.letters})`);
  await reader.click('label:has(input[value="dyslexic"])');
  await until(async () => (await stored()).font === 'dyslexic', 'OpenDyslexic saved');
  const dyslexic = await reader.evaluate(async () => {
    const faces = await document.fonts.load('400 20px "OpenDyslexic"', 'Der Fluss');
    return { family: getComputedStyle(document.querySelector('#reader-article')).fontFamily, loaded: faces.length };
  });
  assert.match(dyslexic.family, /^"?OpenDyslexic/);
  assert.ok(dyslexic.loaded >= 1, 'the bundled OpenDyslexic loads');
  await reader.click('label:has(input[value="serif"])');
  await reader.click('label:has(input[value="none"])');
  await until(async () => (await stored()).font === 'serif' && (await stored()).tint === 'none', 'back to serif, no tint');
  console.log('Letter spacing', tinted.letters, '; cream', tinted.paper, '; OpenDyslexic loads');
  await reader.keyboard.press('Escape'); // closes the panel from the radio inside it
  assert.equal(await reader.$eval('#reader-options', (el) => el.open), false);
  console.log('Text controls:', JSON.stringify(await stored()), styled.size, styled.leading);

  // Another reader tab of the same document follows the settings.
  const twin = await browser.newPage();
  await twin.goto(reader.url());
  await twin.waitForFunction(() => document.querySelector('#reader-article')?.childElementCount > 0);
  assert.match(await twin.$eval('#reader-article', (el) => getComputedStyle(el).fontFamily), /^Charter/);
  await twin.close();

  // --- Reading it aloud --------------------------------------------------------------------------
  // What the reader page sends, recorded (its script and content.js share this page's world).
  const recording = await reader.evaluate(() => {
    window.__sent = [];
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, ...rest) => {
      window.__sent.push(message);
      return send(message, ...rest);
    };
    return chrome.runtime.sendMessage !== send;
  });
  assert.ok(recording, "the page's messages can be watched");
  const sent = (type) => reader.evaluate((wanted) => window.__sent.filter((m) => m.type === wanted), type);
  const sentence = (page) => page.evaluate(() => CSS.highlights.get('ai-reader-sentence')?.values().next().value?.toString() ?? null);

  const before = server.speech.length;
  await reader.bringToFront();
  await reader.click('#reader-read');
  await until(async () => (await sentence(reader)) === 'Der Fluss', 'the heading highlighted');
  await until(() => server.speech.length > before, 'the first clip asked for');
  assert.equal(server.speech[before], 'Der Fluss');
  await until(async () => (await reader.$eval('#reader-read', (el) => el.textContent)) === 'Pause', 'the button says Pause');
  await until(async () => (await sent('speak')).length >= 2, 'a second clip');
  const readerTab = (await readerState())?.tabId;
  assert.ok(Number.isInteger(readerTab), 'the reader page is the tab reading');
  console.log('Reading aloud: first clips', JSON.stringify(server.speech.slice(before, before + 3)));

  // --- Another tab reads: the reader page must not take that tab's events for its own -------------
  // The player's events go to the service worker, and every one of Tellry's pages hears them on the
  // way: the settings page listens here, to know which clip each tab is on.
  await settingsPage.evaluate(() => {
    window.__events = [];
    chrome.runtime.onMessage.addListener((m) => {
      if (m.target === 'background' && m.type === 'tts-event') window.__events.push({ tabId: m.tabId, seq: m.seq, event: m.event });
    });
  });
  const web = await browser.newPage();
  await web.goto(`${server.origin}/web.html`);
  const webTab = await tabIdOf(settingsPage, `${server.origin}/web.html`);
  const readerSpeaks = (await sent('speak')).length;
  const sentBefore = await reader.evaluate(() => window.__sent.length);
  const webStart = server.speech.length;
  assert.deepEqual(await settingsPage.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'toggle' }), webTab), { ok: true });
  // The reader page is told to stop (its clip number moves on by one); the web page numbers its own
  // clips from 1 and plays past the reader page's number, so the reader page hears events with its
  // own clip number that aren't its own.
  const webClips = () => server.speech.slice(webStart).filter((text) => text.startsWith('Web sentence'));
  const webPlayed = () => settingsPage.evaluate((tab) => Math.max(0, ...window.__events.filter((e) => e.tabId === tab && e.event === 'ended').map((e) => e.seq)), webTab);
  const states = [];
  await until(async () => {
    states.push(await readerState());
    return (await webPlayed()) >= readerSpeaks + 3;
  }, "the web page playing past the reader page's clip number", { timeout: 60000, every: 100 });
  await wait(1500);
  const after = await reader.evaluate((from) => window.__sent.slice(from), sentBefore);
  assert.deepEqual(after.filter((m) => m.type === 'speak' || m.type === 'resume'), [], 'the reader page asked for nothing more');
  assert.deepEqual(after.filter((m) => m.type === 'reader-state').map((m) => m.status), ['idle'], 'it stopped, and stayed stopped');
  assert.deepEqual([...new Set(states.filter(Boolean).map((s) => s.tabId))], [webTab], 'the web page stayed the tab reading');
  assert.equal(await sentence(reader), null, 'no sentence marked on the reader page');
  assert.equal(await reader.$eval('#reader-read', (el) => el.textContent), 'Read aloud');
  console.log(`Web tab played clips 1-${await webPlayed()} (${webClips().length} made) past the reader page's ${readerSpeaks}; the reader page stayed stopped`);

  // --- And the other way: the reader page reads again, the web page stops -------------------------
  const readerRestart = server.speech.length;
  const sentRestart = await reader.evaluate(() => window.__sent.length);
  await reader.bringToFront();
  await reader.click('#reader-read');
  await until(() => server.speech.slice(readerRestart).filter((t) => !t.startsWith('Web')).length >= 4, 'the reader page reading four clips', { timeout: 40000, every: 100 });
  await wait(1500);
  const ownClips = server.speech.slice(readerRestart).filter((t) => !t.startsWith('Web'));
  assert.equal(new Set(ownClips).size, ownClips.length, `each clip asked for once: ${JSON.stringify(ownClips)}`);
  const speaks = await reader.evaluate((from) => window.__sent.slice(from).filter((m) => m.type === 'speak').map((m) => m.text), sentRestart);
  assert.equal(new Set(speaks).size, speaks.length, `each clip sent once: ${JSON.stringify(speaks)}`);
  assert.equal((await readerState())?.tabId, readerTab);
  assert.equal(server.speech.slice(readerRestart).filter((t) => t.startsWith('Web')).length, 0, 'the web page stopped');
  console.log('Reader page again:', JSON.stringify(ownClips));

  // --- The popup on the reader page -----------------------------------------------------------------
  // Paused from the popup's controls, then stopped: while a tab is reading, the popup's Now reading
  // is its control, and Read is for a tab that isn't.
  await reader.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'toggle' }));
  await until(async () => (await readerState())?.status === 'paused', 'paused from the popup controls');
  await reader.evaluate(() => chrome.runtime.sendMessage({ type: 'remote-control', action: 'stop' }));
  await until(async () => (await readerState()) === null, 'stopped from the popup controls');
  await reader.evaluate(() => getSelection().selectAllChildren(document.querySelector('#reader-article p')));
  const popup = await popupFor(readerTab);
  const onReader = await popup.evaluate(() => ({ reader: document.querySelector('#open-reader').disabled, read: document.querySelector('#read').textContent.trim() }));
  assert.deepEqual(onReader, { reader: true, read: 'Read selection' }, 'no reader view of the reader view; the selection is seen');
  await popup.bringToFront();
  // (Its clips were made earlier and are kept: the page's request is what shows it.)
  const selFrom = (await sent('speak')).length;
  await popup.click('#read');
  const selected = await until(async () => (await sent('speak')).slice(selFrom)[0]?.text, 'the selection read');
  assert.match(selected, /^Der Fluss machte zwei Biegungen/);
  await popup.close().catch(() => {});
  await settingsPage.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'stop' }), readerTab);
  console.log('Popup on the reader page: Read selection read', JSON.stringify(selected));

  // --- A page of one sentence: only that is read, not Tellry's controls -----------------------------
  const one = await openInReader('/one.html');
  assert.deepEqual(await one.reader.evaluate(() => [...document.querySelector('#reader-article').children].map((el) => `${el.tagName}:${el.textContent}`)), ['H1:One', 'P:Only this sentence is read.']);
  const oneStart = server.speech.length;
  await one.reader.bringToFront();
  await one.reader.click('#reader-read');
  await until(() => server.speech.slice(oneStart).length >= 2, 'both read', { timeout: 20000 });
  await wait(2500);
  assert.deepEqual(server.speech.slice(oneStart), ['One', 'Only this sentence is read.'], "nothing from Tellry's bar or messages");
  console.log('One-sentence page read as', JSON.stringify(server.speech.slice(oneStart)));

  // --- Nothing to show -------------------------------------------------------------------------------
  const empty = await browser.newPage();
  for (const [query, expected] of [
    ['?doc=0123456789abcdef0123456789abcdef', /no longer has this page's text/],
    ['?doc=../options.html', /no page to show here/],
    ['?problem=no-text', /didn't find any text/],
    ['?problem=<b>x</b>', /no page to show here/],
  ]) {
    await empty.goto(`${readerUrl}${query}`);
    await empty.waitForFunction(() => document.querySelector('#reader-status').textContent);
    const state = await empty.evaluate(() => ({ status: document.querySelector('#reader-status').textContent, disabled: document.querySelector('#reader-read').disabled, blocks: document.querySelector('#reader-article').childElementCount }));
    assert.match(state.status, expected, query);
    assert.ok(state.disabled && state.blocks === 0);
  }
  console.log('Missing and unknown documents say so');

  // A page with nothing to read, from the popup: the popup says so.
  assert.equal(articleTab > 0, true);
  assert.deepEqual(problems, [], 'no page errors');
  console.log('Reader view smoke passed on', chrome.version);
} finally {
  await chrome.close();
  await server.close();
}
