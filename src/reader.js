// Tellry's reader view: one page's text (reader.html?doc=<id>, kept by the service worker in
// chrome.storage.session, see reader-doc.js) or a PDF's (reader.html?pdf, see reader-pdf.js), shown
// with the reader view's typeface, size, spacing, line length and background (settings.display.reader),
// and read aloud by content.js, which this page loads like any page has it. One document a page
// load: opening another opens another tab.
import { getSettings, updateSettings } from './settings.js';
import { displayOf, readerOf, readerStyle, READER_LETTERS, READER_SIZE, READER_SPACING } from './reading-display.js';
import { READER_DOC_PREFIX, isReaderDocId, readerDocId, readerDocOf, renderDoc } from './reader-doc.js';
import { isOpenerSearch, parseOpenerParams } from './reader-files.js';
import { setUpPdf } from './reader-pdf.js';
import { READER_STATE_KEY } from './reader-state.js';
import { followAccent } from './accent.js';

const $ = (selector) => document.querySelector(selector);
const article = $('#reader-article');
const status = $('#reader-status');
const read = $('#reader-read');
const original = $('#reader-original');
const size = $('#reader-size');
const spacing = $('#reader-spacing');
const letters = $('#reader-letters');
const say = (text) => { status.textContent = text; };

// Why there's no text, when the service worker opened this page to say so (see background.js).
const PROBLEMS = {
  'no-text': "Tellry didn't find any text to show on that page.",
  'unsupported-page': "Kindle books can't be shown in reader view. Tellry reads them on Kindle's own page.",
  'too-long': 'That page is too long for reader view.',
  'needs-access': "Tellry can't see that page's text. Open Tellry's menu on the page and choose Open in reader view there.",
  unreadable: "Tellry couldn't read that page. Reload it and try again.",
  'google-docs': "Google Docs didn't send that document's text. Check that the account signed in there can open it. If its owner turned off downloading, Tellry can't read it.",
};

// --- The text's look ------------------------------------------------------------------------------

let reader = readerOf();
let saveTimer = 0;

function showReader(value) {
  reader = readerOf(value);
  // An empty value (no tint) takes the property away: the page's own colours.
  for (const [name, css] of Object.entries(readerStyle(reader))) document.documentElement.style.setProperty(name, css);
  for (const [name, key] of [['reader-font', 'font'], ['reader-width', 'width'], ['reader-tint', 'tint']]) {
    for (const radio of document.querySelectorAll(`input[name="${name}"]`)) radio.checked = radio.value === reader[key];
  }
  size.value = String(reader.size);
  $('#reader-size-value').value = `${reader.size}%`;
  spacing.value = String(reader.spacing);
  $('#reader-spacing-value').value = reader.spacing.toFixed(1);
  letters.value = String(reader.letters);
  $('#reader-letters-value').value = reader.letters ? `+${reader.letters.toFixed(2)} em` : 'Normal';
}

// A choice shows at once and is saved a moment later (a slider moves through many values).
function choose(change) {
  showReader({ ...reader, ...change });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 300);
}

async function save() {
  saveTimer = 0;
  const chosen = reader;
  try {
    await updateSettings((settings) => { settings.display = { ...displayOf(settings.display), reader: chosen }; });
  } catch (error) {
    say(`Your text settings couldn't be saved: ${error.message}`);
  }
}

for (const [slider, range] of [[size, READER_SIZE], [spacing, READER_SPACING], [letters, READER_LETTERS]]) {
  Object.assign(slider, { min: range.min, max: range.max, step: range.step });
}
size.addEventListener('input', () => choose({ size: Number(size.value) }));
spacing.addEventListener('input', () => choose({ spacing: Number(spacing.value) }));
letters.addEventListener('input', () => choose({ letters: Number(letters.value) }));
const RADIO_KEYS = { 'reader-font': 'font', 'reader-width': 'width', 'reader-tint': 'tint' };
for (const radio of document.querySelectorAll('input[name="reader-font"], input[name="reader-width"], input[name="reader-tint"]')) {
  radio.addEventListener('input', () => {
    if (radio.checked) choose({ [RADIO_KEYS[radio.name]]: radio.value });
  });
}
// The panel closes with Escape, back on its button.
$('#reader-options').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !event.currentTarget.open) return;
  event.currentTarget.open = false;
  event.currentTarget.querySelector('summary').focus();
});

showReader(reader);
getSettings().then((settings) => showReader(settings.display.reader), () => {});
// The reader view in Tellry's theme colour (its player follows it by itself, as on any page).
followAccent({ surface: 'reader', getSettings });

// Changed in another reader tab (or on the settings page): followed, unless a choice here is
// still to be saved.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings && !saveTimer) getSettings().then((settings) => showReader(settings.display.reader), () => {});
  if (area === 'session' && READER_STATE_KEY in changes) showState(changes[READER_STATE_KEY].newValue);
});

// --- Reading aloud ---------------------------------------------------------------------------------

const thisTab = chrome.tabs.getCurrent();

// The button says what it will do: read, pause, or carry on (the player has the other controls).
async function showState(state) {
  const tab = await thisTab;
  const mine = state && state.tabId === tab?.id;
  read.textContent = !mine ? 'Read aloud' : state.status === 'paused' ? 'Resume' : 'Pause';
}

// As from the popup: the service worker makes sure the page's script answers, then tells it.
async function startReading(mode) {
  const tab = await thisTab;
  if (tab?.id == null) return;
  const res = await chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab.id, mode }).catch((error) => ({ error: error.message }));
  if (res?.error) say(res.error);
}

read.addEventListener('click', () => startReading('toggle'));

// --- The document ----------------------------------------------------------------------------------

// Reading waits while the page is still getting its text (see content.js): marked on <html>.
const loading = (on) => document.documentElement.toggleAttribute('data-narro-loading', on);

/**
 * Shows `doc` (from readerDocOf): its language and title, its text, and where it came from.
 * `heading`: whether its title heads the text (see renderDoc). `source` names it when it has no
 * address (a file chosen from this computer).
 */
async function show(doc, { source = '', heading = true } = {}) {
  // The text's language (for its voice, words and sentences), before anything reads it.
  if (doc.lang) document.documentElement.lang = doc.lang;
  else document.documentElement.removeAttribute('lang');
  document.title = doc.title ? `${doc.title} · Tellry reader view` : 'Tellry reader view';
  renderDoc(doc, article, { heading });
  say(doc.truncated ? 'This is very long: reader view shows its first part.' : '');
  const where = $('#reader-source');
  if (doc.url) {
    delete document.documentElement.dataset.narroDocKey;
    const from = new URL(doc.url);
    where.textContent = from.protocol === 'file:' ? decodeURIComponent(from.pathname.split('/').pop()) : from.host;
    where.title = doc.url;
    original.hidden = false;
    original.onclick = async () => {
      const tab = await thisTab;
      chrome.tabs.create({ url: doc.url, index: (tab?.index ?? -1) + 1 })
        .catch(() => say("Chrome didn't open the original page. Its address is in the bar above, under the mouse."));
    };
  } else {
    // Derive a stable content-based position key so unrelated pasted or local files at ?open
    // never collide on the same saved reading position.
    const seed = `local-doc:${doc.title || ''}\0${doc.blocks.slice(0, 6).map((b) => b.text).join('\n').slice(0, 2000)}`;
    const contentKey = await readerDocId(seed);
    document.documentElement.dataset.narroDocKey = `reader:${contentKey}`;
    where.textContent = source;
    where.title = source;
  }
  read.disabled = false;
  showState((await chrome.storage.session.get(READER_STATE_KEY))[READER_STATE_KEY]);
}

async function load() {
  const params = new URLSearchParams(location.search);
  const problem = params.get('problem');
  if (problem && Object.hasOwn(PROBLEMS, problem)) return say(PROBLEMS[problem]);
  // A file, PDF, or pasted text: opened in this page (reader-pdf.js, reader-files.js).
  if (openerPage) {
    const opener = parseOpenerParams(location.search);
    // Once a document is shown, the picker makes way for it: this brings it back, in a fresh page.
    const another = $('#reader-another');
    another.onclick = () => { location.href = opener.mode === 'open' ? 'reader.html?open' : 'reader.html?pdf'; };
    return setUpPdf(opener, {
      say,
      loading,
      startReading,
      show: async (opened, { source = '', heading = false } = {}) => {
        const id = await readerDocId(opened.url || `${location.origin}${location.pathname}${location.search}`);
        const doc = readerDocOf({ ...opened, id });
        if (!doc) throw new Error("its text couldn't be shown");
        await show(doc, { source, heading });
        another.hidden = false;
      },
    });
  }

  const id = params.get('doc');
  if (!isReaderDocId(id)) return say("There's no page to show here. Choose Open in reader view in Tellry's menu on the page you want, or Open a PDF.");
  const key = `${READER_DOC_PREFIX}${id}`;
  const doc = readerDocOf((await chrome.storage.session.get(key))[key]);
  if (!doc) return say("Tellry no longer has this page's text: it keeps the last few pages until Chrome closes. Open the page again and choose Open in reader view.");
  await show(doc);
}

// (While a file or PDF is being read, the page waits for it: reader-pdf.js says when it's done, as
// another file asked for meanwhile may still be on its way.)
const openerPage = isOpenerSearch(location.search);
load().then(() => {
  if (!openerPage) loading(false);
}, (error) => {
  say(`This page couldn't be shown: ${error.message}`);
  loading(false);
});
