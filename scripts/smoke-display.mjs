// Real-Chrome check of the reading display, through its normal entrypoints: the choices on the
// settings page's Display tab are clicked, reading is started as the popup starts it, and what the
// page shows is measured in screenshots. Runs on Chrome 116 (Tellry's minimum) and a current Chrome.
// The extension is given access to 127.0.0.1 up front (smoke-kit.mjs), standing in for the access
// the popup's click gives it (activeTab).
//   node build.mjs && node scripts/smoke-display.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs).
import assert from 'node:assert/strict';
import { commonest, launchWithExtension, linesIn, openSettings, pixels, startServer, tabIdOf, until, wait } from './smoke-kit.mjs';

const ARTICLE = `<!doctype html><html lang="en"><head><title>Display check</title>
<style>body { font: 22px/1.9 Georgia, serif; margin: 40px; max-width: 640px; color: #222; background: #fff; }</style></head>
<body><main>
<p>The river bent twice before it reached the old mill. Nobody in the village remembered who had built it. Each spring the water rose and covered the lower steps.</p>
<p>Another paragraph follows here, with a comma. It ends now.</p></main></body></html>`;

const dark = ([r, g, b]) => r + g + b < 200;
const same = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 8);

// The page's marks as the page sees them (the registry is the document's, shared with the
// content script's isolated world), and the style sheet drawing them.
const marks = (page) => page.evaluate(() => {
  const first = (name) => {
    const range = CSS.highlights.get(name)?.values().next().value;
    if (!range) return null;
    const { left, top, right, bottom } = range.getClientRects()[0];
    return { text: range.toString(), left, top, right, bottom };
  };
  return {
    word: first('ai-reader-word'), sentence: first('ai-reader-sentence'), block: first('ai-reader-block'),
    css: [...document.querySelectorAll('style')].map((style) => style.textContent).join('\n'),
  };
});

// Where a word of the article is on screen.
const wordBox = (page, word) => page.evaluate((wanted) => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.data.indexOf(wanted);
    if (at < 0) continue;
    const range = new Range();
    range.setStart(node, at);
    range.setEnd(node, at + wanted.length);
    const { left, top, right, bottom } = range.getClientRects()[0];
    return { text: wanted, left, top, right, bottom };
  }
  return null;
}, word);

const saved = (page) => page.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
const stored = async (page) => (await saved(page)).display;
const sentenceChoice = (value) => `label.swatch:has(input[name="display-sentence"][value="${value}"])`;
const band = (w) => ({ left: w.left, top: w.top, right: w.right, bottom: w.bottom + 8 });

const server = await startServer({ '/article.html': { body: ARTICLE } });
const chrome = await launchWithExtension(process.argv[2] || 'dist');
try {
  console.log(chrome.version);
  const settingsPage = await openSettings(chrome.browser, chrome.id, {
    engine: 'localServer', autoScroll: false, localServer: { baseUrl: `${server.origin}/v1`, model: 'kokoro', voice: 'af_heart' },
  }, { query: '#display' });
  const problems = [];
  settingsPage.on('pageerror', (error) => problems.push(error.message));
  // A switch on the settings page, clicked as a person would (with the page in front, as it is then).
  const flip = async (key) => {
    await settingsPage.bringToFront();
    await settingsPage.click(`input[data-key="${key}"]`);
  };

  // The settings page: the Display tab is there, the switch is named, and clicking it saves the choice.
  const section = await settingsPage.$eval('#section-display', (el) => ({
    shown: el.offsetParent !== null, heading: el.querySelector('h2').textContent, tab: document.querySelector('#tab-display').getAttribute('aria-selected'),
  }));
  assert.deepEqual(section, { shown: true, heading: 'Display', tab: 'true' });
  const name = await settingsPage.$eval('input[data-key="highlightWords"]', (el) => el.labels[0].textContent.trim());
  assert.match(name, /^Highlight each word as it's spoken/);
  assert.equal((await saved(settingsPage)).highlightWords, false, 'off at first');
  await flip('highlightWords');
  await until(async () => (await saved(settingsPage)).highlightWords === true, 'the choice saved');
  // The preview underlines a word, and moves it along the sentence.
  const previewWord = () => settingsPage.evaluate(() => CSS.highlights.get('ai-reader-word')?.values().next().value?.toString());
  const firstWord = await until(previewWord, 'the preview word');
  await until(async () => (await previewWord()) !== firstWord, 'the preview word moving');
  console.log('Settings page: the switch saved highlightWords; the preview underlines', JSON.stringify(firstWord), 'and moves on');

  // The popup's start, on the article; paused on a word of the first sentence so the screen holds still.
  const article = await chrome.browser.newPage();
  await article.goto(`${server.origin}/article.html`);
  const tabId = await tabIdOf(settingsPage, `${server.origin}/article.html`);
  assert.deepEqual(await settingsPage.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'toggle' }), tabId), { ok: true });
  await until(async () => (await marks(article)).word, 'a word highlighted on the page');
  await settingsPage.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'toggle' }), tabId); // pauses
  await wait(400);
  let { word, sentence, css } = await marks(article);
  assert.match(sentence.text, /^The river bent twice/, 'paused in the first sentence');
  assert.ok(css.includes('::highlight(ai-reader-word) { text-decoration: underline'), 'the page has the word underline');
  let lines = linesIn(await pixels(article, band(word)), dark);
  assert.ok(lines.length >= 1, `a dark line under "${word.text}" (rows ${lines})`);
  console.log(`Page: "${word.text}" underlined (rows ${lines.join(',')} of its box)`);

  // Turned off on the settings page: the page follows at once, with nothing under the word.
  await flip('highlightWords');
  await until(async () => !(await marks(article)).css.includes('ai-reader-word'), 'the page following the change');
  lines = linesIn(await pixels(article, band(word)), dark);
  assert.deepEqual(lines, [], 'no line once turned off');
  console.log('Turned off in settings: no line under the word');

  // A contrast theme (forced colours). Chrome paints every highlight in the system's colours, so
  // the sentence shows in them, the rest of its paragraph isn't tinted, and the word is told apart
  // by its line.
  const cdp = await article.createCDPSession();
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  await wait(300);
  assert.equal((await marks(article)).block, null, 'no paragraph tint in a contrast theme');
  const pageColour = commonest(await pixels(article, { left: 5, top: word.top, right: 30, bottom: word.bottom }));
  const inSentence = commonest(await pixels(article, await wordBox(article, 'twice')));
  const elsewhere = commonest(await pixels(article, await wordBox(article, 'Nobody')));
  assert.ok(!same(inSentence, pageColour), `the sentence stands out (${inSentence} on ${pageColour})`);
  assert.ok(same(elsewhere, pageColour), `the next sentence of the paragraph doesn't (${elsewhere})`);
  const without = await pixels(article, band(word));
  await flip('highlightWords');
  await until(async () => (await marks(article)).css.includes('ai-reader-word'), 'the underline back');
  await wait(200);
  const withLine = await pixels(article, band(word));
  const changed = [];
  for (let y = 0; y < withLine.height; y++) {
    let differ = 0;
    for (let x = 0; x < withLine.width; x++) if (!same(withLine.at(x, y), without.at(x, y))) differ++;
    if (differ >= withLine.width * 0.8) changed.push(y);
  }
  assert.ok(changed.length >= 1, `a line drawn under "${word.text}" when chosen (rows ${changed})`);
  console.log(`Contrast theme: sentence in the system colours (${inSentence}) on ${pageColour}, rest of the paragraph untinted, "${word.text}" underlined (rows ${changed.join(',')})`);
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  await wait(200);
  assert.ok((await marks(article)).block, 'the paragraph tint back after the theme');

  // The sentence's colour: a swatch clicked, then the next chosen with the arrow keys.
  const near = (expected, tolerance = 12) => (rgb) => rgb.every((value, i) => Math.abs(value - expected[i]) <= tolerance);
  const twice = await wordBox(article, 'twice');
  await settingsPage.bringToFront();
  await settingsPage.click(sentenceChoice('green'));
  await until(async () => (await stored(settingsPage)).sentence === 'green', 'green saved');
  await until(async () => near([185, 240, 201])(commonest(await pixels(article, twice))), 'the sentence green on the page');
  await settingsPage.bringToFront();
  await settingsPage.focus('input[name="display-sentence"][value="green"]');
  await settingsPage.keyboard.press('ArrowRight');
  await until(async () => (await stored(settingsPage)).sentence === 'blue', 'blue chosen from the keyboard');
  await until(async () => near([201, 226, 255])(commonest(await pixels(article, twice))), 'the sentence blue on the page');
  await settingsPage.bringToFront();
  await settingsPage.click(sentenceChoice('underline'));
  await until(async () => (await stored(settingsPage)).sentence === 'underline', 'underline saved');
  await until(async () => linesIn(await pixels(article, band(twice)), near([56, 156, 90], 30)).length > 0, 'a green line under the sentence');
  assert.ok(near([255, 255, 255], 4)(commonest(await pixels(article, twice))), 'no colour behind it');
  console.log('Sentence colour: green, then blue by arrow key, then a green line only');
  await settingsPage.bringToFront();
  await settingsPage.click(sentenceChoice('yellow'));
  await until(async () => (await stored(settingsPage)).sentence === 'yellow', 'yellow again');

  // The paragraph's own colour, then none; the word in a colour of its own.
  const nobodyBox = await wordBox(article, 'Nobody');
  const choose = async (group, value) => {
    await settingsPage.bringToFront();
    await settingsPage.click(`label.swatch:has(input[name="display-${group}"][value="${value}"])`);
    await until(async () => (await stored(settingsPage))[group] === value, `${group} ${value} saved`);
  };
  await choose('paragraph', 'blue');
  await until(async () => near([241, 247, 255], 8)(commonest(await pixels(article, nobodyBox))), 'the paragraph tinted blue');
  await choose('paragraph', 'none');
  await until(async () => near([255, 255, 255], 4)(commonest(await pixels(article, nobodyBox))), 'the paragraph untinted');
  assert.equal((await marks(article)).block, null, 'no paragraph mark');
  ({ word } = await marks(article));
  await choose('word', 'orange');
  await until(async () => near([255, 176, 59])(commonest(await pixels(article, word))), `"${word.text}" orange`);
  await choose('word', 'underline');
  await choose('paragraph', 'match');
  console.log(`Paragraph: blue, then none; word "${word.text}" orange, then underlined again`);

  // Fading: the next sentence's text is lighter, from the page's own colour; none in a contrast theme.
  const darkest = async (box) => {
    const image = await pixels(article, box);
    let min = 765;
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) min = Math.min(min, image.at(x, y).reduce((a, b) => a + b, 0));
    return min;
  };
  const nobody = await wordBox(article, 'Nobody');
  const before = await darkest(nobody);
  await flip('display.dim');
  await until(async () => (await stored(settingsPage)).dim === true, 'fading saved');
  await until(async () => (await darkest(nobody)) > before + 150, 'the next sentence faded');
  const after = await darkest(nobody);
  assert.ok(near([255, 224, 102])(commonest(await pixels(article, twice))), 'the sentence being read is not');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  await until(() => article.evaluate(() => !CSS.highlights.has('ai-reader-dim-0')), 'no fading in a contrast theme');
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  await until(() => article.evaluate(() => CSS.highlights.has('ai-reader-dim-0')), 'the fading back after it');
  console.log(`Fading: the next sentence's darkest pixel ${before} -> ${after} (sum of RGB); left out in a contrast theme`);
  await flip('display.dim');
  await until(async () => (await darkest(nobody)) <= before + 20, 'the fading gone');

  // The ruler: a band across the line, as wide as the paragraph, with an edge above the words.
  ({ word } = await marks(article));
  const paragraph = await article.$eval('p', (p) => { const { left, right } = p.getBoundingClientRect(); return { left, right }; });
  const aboveLine = { left: paragraph.left + 2, right: paragraph.right - 2, top: word.top - 12, bottom: word.top };
  const edged = async () => linesIn(await pixels(article, aboveLine), (rgb) => !near([255, 255, 255], 6)(rgb), 0.9);
  assert.deepEqual(await edged(), [], 'no band before');
  await flip('display.ruler');
  await until(async () => (await stored(settingsPage)).ruler === true, 'the ruler saved');
  const rows = await until(async () => { const found = await edged(); return found.length ? found : null; }, 'the ruler on the page');
  console.log(`Ruler: an edge across the paragraph above the line being read (rows ${rows.join(',')} of the gap above)`);
  await flip('display.ruler');
  await until(async () => (await edged()).length === 0, 'the ruler gone');

  await settingsPage.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'stop' }).catch(() => {}), tabId);
  assert.ok(server.speech.length >= 1, 'speech came from the loopback server');
  assert.deepEqual(problems, [], 'no errors on the settings page');
  console.log(`Reading display smoke passed on ${chrome.version}.`);
} finally {
  await chrome.close();
  await server.close();
}
