// The toolbar popup: read the selection or the page, control whatever is reading, and choose the
// voice, saved server and speed. Engines, keys and everything set once are on the settings page.
//
// Every change is saved with updateSettings, one field at a time, so a settings page open in a tab
// isn't overwritten. The popup follows changes made anywhere: settings, the reading state and the keys.

import { getSettings, updateSettings, bringUpToDate } from './settings.js';
import { secrets, secretIdFor, SecretsLockedError } from './secrets.js';
import { keyVaultAdapter } from './key-vault-adapter.js';
import { setUpKeyUnlock } from './key-unlock.js';
import { watchForNewDay } from './new-day.js';
import { setUpNowReading } from './now-reading.js';
import { openVoicePicker } from './voice-picker.js';
import {
  describeVoice, applyChoice, loadElevenLabsVoices, loadOpenRouterModels, loadSystemVoices, loadLocalServerLists,
} from './voice-lists.js';
import { CLOUD_ENGINES, ENGINE_NAMES } from './engine-info.js';
import { requestEngineAccess, hasEngineAccess, serviceName } from './engine-access.js';
import { switchProfile, syncProfiles, updateActiveProfile, profileLabel } from './local-profiles.js';
import { OPEN_SECTION_KEY } from './settings-sections.js';
import { setUpExportEntry } from './export-ui.js';
import { shortcutKeys } from './shortcuts.js';
import { enhanceSelect } from './select.js';
import { icon, updateRangeFill, rateText, clampRate, readingTime } from './ui.js';
import { isPdfUrl } from './pdf-text.js';
import { googleDocAt } from './google-docs.js';
import { setUpQueue } from './queue-ui.js';
import { followUpdateNotice } from './update-check.js';
import { followAccent } from './accent.js';
import { siteHostOf, overrideForHost, resolveSettingsForHost, setSiteOverride, removeSiteOverride } from './site-prefs.js';
import { voiceTarget } from './voice-targets.js';
import { SLEEP_TIMER_KEY, normalizeSleepTimer, isSleepTimerExpired, formatSleepTimer } from './sleep-timer.js';

// The popup in the saved theme colour, from the moment it opens.
followAccent({ getSettings });

const $ = (selector) => document.querySelector(selector);
let settings;
let activeTab = null;
let currentHost = '';
let sleepTimer = null;
let sleepTick = null;
let readerState = null;
const sources = { models: {}, live: {} };
let unlock = null;
// The day the popup shows models and prices for; it follows the date while the popup is open.
let today = new Date();
let newDay = null;
const currentSources = () => ({ ...sources, today });
const siteOverride = () => (currentHost ? overrideForHost(settings?.siteOverrides, currentHost) : null);
const effectiveSettings = () => (currentHost && settings ? resolveSettingsForHost(settings, currentHost, today) : settings);

// The popup is drawn hidden (aria-busy on .popup) and shown once what decides where its buttons sit
// is known: whether a tab is reading (the Now reading bar above them), what the page in the tab is
// (a selection adds a line and a button), and whether the voice can read (a banner above them if
// not). So nothing moves under the pointer as it opens. At most REVEAL_MS after it starts, whatever
// is still on its way.
const REVEAL_MS = 400;
const reveal = () => $('.popup').removeAttribute('aria-busy');
const revealAnyway = setTimeout(reveal, REVEAL_MS);

// Whether unlocking would help the voice in use, so the popup offers it. Cloud voices always need a
// key; a local server only if one is saved for it (or might be: the vault can't always tell).
function unlockHelps(status) {
  const eff = effectiveSettings();
  if (CLOUD_ENGINES.has(eff.engine)) return true;
  if (eff.engine !== 'localServer') return false;
  const id = secretIdFor(eff, 'localServer');
  return status?.savedIds ? status.savedIds.includes(id) : !!status?.hasKeys;
}

// --- Messages: the status line, and a banner with the way out of a problem ---

function setStatus(text, isError = false) {
  $('#status').textContent = text;
  $('#status').classList.toggle('error', isError);
}

/** Shows what went wrong, with buttons for what can be done about it: [{ label, run, primary }]. */
function showNotice(text, actions = []) {
  $('#notice').hidden = false;
  $('#notice-icon').innerHTML = icon('warn');
  $('#notice-text').textContent = text;
  $('#notice-actions').replaceChildren(...actions.map(({ label, run, primary }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = primary ? 'btn small primary' : 'btn small';
    button.textContent = label;
    button.addEventListener('click', run);
    return button;
  }));
}

function clearNotice() {
  $('#notice').hidden = true;
  $('#notice-actions').replaceChildren();
}

async function openSettings(section) {
  if (section) await chrome.storage.session.set({ [OPEN_SECTION_KEY]: section }).catch(() => {});
  chrome.runtime.openOptionsPage();
  window.close();
}

// --- The page in the active tab ---

// Pages Chrome keeps extensions out of.
const RESTRICTED = /^(chrome|edge|about|chrome-extension|chrome-search|devtools|view-source):|^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/;
// Tellry's own reader view (reader.html) is read like any page, though it's an extension page.
const READER_PAGE = chrome.runtime.getURL('reader.html');
let onReaderPage = false;
const canRead = (tab) => !!tab && tab.id != null && (onReaderPage || !RESTRICTED.test(tab.url || ''));

/**
 * Whether `tab` shows Tellry's reader page. Chrome 116 doesn't give an extension the address of its
 * own pages in tabs, but lists them among its contexts.
 */
async function isReaderTab(tab) {
  if (tab?.url) return tab.url.startsWith(READER_PAGE);
  if (tab?.id == null || !chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [tab.id] }).catch(() => []);
  return contexts.some((context) => context.documentUrl?.startsWith(READER_PAGE));
}

// The active tab: words in the text selected on it (or 0), and whether it's a PDF in Chrome's viewer
// (read in Tellry's reader view). Opening the popup lets Tellry look at that tab; the reader page,
// which no script can be run in, says itself. A file on this computer Tellry can't look at is
// judged by its name.
async function lookAtPage(tab) {
  if (!canRead(tab)) return { words: 0, pdf: false };
  if (onReaderPage) {
    const answer = await chrome.tabs.sendMessage(tab.id, { type: 'ping' }).catch(() => null);
    return { words: Number.isInteger(answer?.words) ? answer.words : 0, pdf: false };
  }
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const text = getSelection()?.toString().trim() || '';
        return { words: text ? text.split(/\s+/).length : 0, pdf: document.contentType === 'application/pdf' };
      },
    });
    const { words: count, pdf } = frame?.result ?? {};
    return { words: Number.isInteger(count) ? count : 0, pdf: pdf === true };
  } catch {
    return { words: 0, pdf: isPdfUrl(tab.url ?? '') };
  }
}

let words = 0;
let onPdf = false;
// A document in Google Docs' editor: Tellry reads its text from Docs' own download of it (google-docs.js).
let onDoc = false;
function renderReadActions() {
  const selection = words > 0;
  $('#read').innerHTML = `${icon('play')} ${selection ? 'Read selection' : onPdf ? 'Read this PDF' : onDoc ? 'Read this document' : 'Read this page'}`;
  $('#read').title = selection ? 'Read the text selected on the page. Clear the selection to read the whole page.' : '';
  $('#selection-note').hidden = !selection;
  if (selection) {
    $('#selection-note').innerHTML = `${icon('check')} <span>${words} word${words === 1 ? '' : 's'} selected · ${readingTime(words, effectiveSettings().rate)}</span>`;
  }
  $('#read-page').hidden = !selection;
  // Where a Google Doc's sentences are on its page can't be seen: the player offers its paragraphs.
  $('#pick').title = onDoc ? 'Choose a paragraph of the document to start from' : 'Click any sentence on the page to start there';
  $('#read-row').classList.toggle('single', !selection);
  // While this tab is the one reading, "Now reading" is its control.
  $('#read-actions').hidden = !!readerState && readerState.tabId === activeTab?.id;
}

// Checks everything reading needs, offering the way out of anything missing, then starts.
async function startOnPage(mode) {
  clearNotice();
  setStatus('');
  if (!canRead(activeTab)) {
    showNotice("Chrome doesn't let extensions read this page. Open an ordinary web page and try again.");
    return;
  }
  const eff = effectiveSettings();
  const engine = eff.engine;
  // A voice that needs a locked key can't read. (A local server without a key reads as usual.)
  if (unlock?.isLocked() && unlockHelps(unlock.status())) {
    setStatus('Unlock your API keys to read with this voice.', true);
    unlock.focus();
    return;
  }
  if (CLOUD_ENGINES.has(engine)) {
    let key = '';
    try {
      key = await secrets.get(secretIdFor(eff, engine));
    } catch (error) {
      if (error instanceof SecretsLockedError) {
        await unlock?.refresh('external');
        setStatus('Unlock your API keys to read with this voice.', true);
        unlock?.focus();
      } else {
        showNotice(error.message, [{ label: 'Open API keys', run: () => openSettings('keys'), primary: true }]);
      }
      return;
    }
    if (!key) {
      showNotice(`${ENGINE_NAMES[engine]} needs an API key before it can read.`, [
        { label: 'Add it in Settings', run: () => openSettings('voices'), primary: true },
      ]);
      return;
    }
  }
  const access = await requestEngineAccess(eff, engine);
  if (!access.granted) {
    showAccessNotice(access.message, () => startOnPage(mode));
    return;
  }
  const reply = await chrome.runtime.sendMessage({ type: 'start-reading', tabId: activeTab.id, mode }).catch((error) => ({ error: error.message }));
  if (reply?.error) {
    const blocked = /cannot access|cannot be scripted|extensions gallery/i.test(reply.error);
    showNotice(blocked ? "Chrome doesn't let extensions read this page. Open an ordinary web page and try again." : reply.error);
    return;
  }
  window.close();
}

function showAccessNotice(message, retry) {
  showNotice(message, [{
    label: 'Allow access',
    primary: true,
    run: async () => {
      const eff = effectiveSettings();
      const access = await requestEngineAccess(eff, eff.engine);
      if (!access.granted) showAccessNotice(access.message, retry);
      else {
        clearNotice();
        retry?.();
      }
    },
  }]);
}

// Problems worth saying as soon as the popup opens: a cloud voice without a key, or without access.
async function checkVoiceReady() {
  const eff = effectiveSettings();
  const engine = eff.engine;
  if (CLOUD_ENGINES.has(engine) && !unlock?.isLocked()) {
    const key = await secrets.get(engine).catch(() => null);
    if (key === '') {
      showNotice(`${ENGINE_NAMES[engine]} needs an API key before it can read.`, [
        { label: 'Add it in Settings', run: () => openSettings('voices'), primary: true },
      ]);
      return;
    }
  }
  if (!(await hasEngineAccess(eff, engine))) {
    showAccessNotice(`Tellry needs access to ${serviceName(eff, engine)} to use this voice.`);
  }
}

// --- Voice, saved server and speed ---

function renderVoice() {
  const about = describeVoice(effectiveSettings(), currentSources());
  $('#voice-icon').innerHTML = icon(about.icon);
  $('#voice-name').textContent = about.name;
  $('#voice-detail').textContent = about.detail;
}

function renderServer() {
  const eff = effectiveSettings();
  const profiles = settings.localServerProfiles ?? [];
  // The list only matters once there's a choice.
  const show = eff.engine === 'localServer' && profiles.length > 1;
  $('#server-field').hidden = !show;
  if (!show) return;
  const select = $('#server');
  select.replaceChildren(...profiles.map((profile) => new Option(profileLabel(profile), profile.id)));
  select.value = eff.activeLocalProfile;
}

let rateTimer = null;
let rateEditing = false;
function renderRate() {
  const range = $('#rate');
  if (!rateEditing) range.value = String(effectiveSettings().rate);
  const rate = Number(range.value);
  $('#rate-out').textContent = rateText(rate);
  range.setAttribute('aria-valuetext', `${rate.toFixed(1)} times`);
  updateRangeFill(range);
  for (const chip of document.querySelectorAll('[data-preset]')) chip.setAttribute('aria-pressed', String(Math.abs(Number(chip.dataset.preset) - rate) < 0.01));
}

function setRate(value, { now = false } = {}) {
  const rate = clampRate(value);
  $('#rate').value = String(rate);
  rateEditing = true;
  renderRate();
  if (activeTab && words) renderReadActions();
  clearTimeout(rateTimer);
  const save = () => {
    rateTimer = null;
    updateSettings((s) => {
      if (currentHost && overrideForHost(s.siteOverrides, currentHost)) {
        s.siteOverrides = setSiteOverride(s.siteOverrides, currentHost, { rate });
      } else {
        s.rate = rate;
      }
    })
      .catch((error) => setStatus(`Couldn't save the speed: ${error.message}`, true))
      .finally(() => { rateEditing = false; });
  };
  if (now) save();
  else rateTimer = setTimeout(save, 150);
}

function renderSiteBar() {
  const bar = $('#site-bar');
  if (!currentHost || onReaderPage) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const override = siteOverride();
  bar.classList.toggle('active', !!override);
  $('#site-label').textContent = override ? `Custom for ${currentHost}` : `This site: ${currentHost}`;
  $('#site-save').hidden = !!override;
  $('#site-reset').hidden = !override;
}

function renderSleepBar() {
  const active = sleepTimer && !isSleepTimerExpired(sleepTimer) ? sleepTimer : null;
  if (!active && sleepTimer) sleepTimer = null;
  const bar = $('#sleep-bar');
  bar.classList.toggle('active', !!active);
  $('#sleep-status').textContent = active ? `Sleep: ${formatSleepTimer(active)}` : 'Sleep timer';
  $('#sleep-presets').hidden = !!active;
  $('#sleep-active').hidden = !active;
  if (active?.mode === 'minutes' && !sleepTick) {
    sleepTick = setInterval(renderSleepBar, 1000);
  } else if (active?.mode !== 'minutes' && sleepTick) {
    clearInterval(sleepTick);
    sleepTick = null;
  }
}

function renderFoot(mac) {
  const local = settings.engine === 'localServer';
  if (local) {
    $('#foot-hint').textContent = 'Servers are added in Settings';
    $('#settings-link').textContent = 'Manage servers';
  } else {
    const keys = shortcutKeys('Alt', mac).map((key) => key.label).join('');
    $('#foot-hint').textContent = `${keys} + click a sentence to jump`;
    $('#settings-link').textContent = 'All settings';
  }
}

function render() {
  unlock?.render(); // whether the voice in use needs the keys unlocked
  renderVoice();
  renderServer();
  renderRate();
  renderSiteBar();
  renderSleepBar();
  renderReadActions();
  renderFoot(isMac);
}

// --- Lists from a provider or the browser, for the voice chooser ---

async function loadLive(engine) {
  if (engine === 'elevenlabs') {
    const key = await secrets.get('elevenlabs').catch(() => '');
    if (key) sources.live.elevenlabs = await loadElevenLabsVoices(key);
  } else if (engine === 'openrouter') {
    sources.live.openrouter = await loadOpenRouterModels();
  } else if (engine === 'system') {
    sources.live.system = await loadSystemVoices();
  } else if (engine === 'localServer') {
    const apiKey = await secrets.get(secretIdFor(settings, 'localServer')).catch(() => '');
    sources.live.localServer = (await loadLocalServerLists({ ...settings.localServer, apiKey })).voices;
  }
  renderVoice();
}

async function save(change) {
  newDay?.check(); // a change made just after midnight is made to today's choices
  try {
    await updateSettings(change);
    settings = await getSettings();
    render();
  } catch (error) {
    setStatus(`Couldn't save: ${error.message}`, true);
  }
}

// A choice in the chooser: { voice } | { model } | { language } | { weights } (voice-lists.js applyChoice).
function chooseFromPicker(change) {
  return save((s) => {
    if (currentHost && overrideForHost(s.siteOverrides, currentHost)) {
      const copy = resolveSettingsForHost(structuredClone(s), currentHost, today);
      applyChoice(copy, change, sources);
      bringUpToDate(copy, today);
      s.siteOverrides = setSiteOverride(s.siteOverrides, currentHost, { voice: voiceTarget(copy) });
      return;
    }
    applyChoice(s, change, sources);
    if (s.engine === 'localServer') updateActiveProfile(s);
    bringUpToDate(s); // never a model that has shut down, even one chosen as it did
  });
}

async function useServer(id) {
  await save((s) => {
    syncProfiles(s);
    switchProfile(s, id);
  });
  sources.live.localServer = [];
  renderVoice();
  // Chrome may need to let Tellry reach the new server's address; the popup can close while it asks.
  const access = await requestEngineAccess(settings, 'localServer');
  if (!access.granted) showAccessNotice(access.message);
  loadLive('localServer').catch(() => {});
}

// --- Start ---

let isMac = false;

// --- The page in other forms: reader view ---

const READER_PROBLEMS = {
  'no-text': "Tellry didn't find any text to show on this page.",
  'unsupported-page': "Kindle books can't be shown in reader view. Tellry reads them on Kindle's own page.",
  'too-long': 'This page is too long for reader view.',
  'needs-access': "Tellry can't see this page's text. Reload the page and try again.",
  'not-found': 'This tab has closed.',
};

function setUpPageTools() {
  const reader = $('#open-reader');
  reader.disabled = onReaderPage || !canRead(activeTab);
  reader.title = onReaderPage ? 'This is reader view.' : reader.disabled ? "Chrome doesn't let extensions read this page." : '';
  reader.addEventListener('click', async () => {
    reader.disabled = true;
    setStatus('Opening in reader view…');
    const result = await chrome.runtime.sendMessage({ type: 'open-reader', tabId: activeTab.id }).catch((error) => ({ error: error.message }));
    reader.disabled = false;
    if (result?.ok) {
      setStatus('');
      window.close();
    } else setStatus(READER_PROBLEMS[result?.code] ?? result?.error ?? "Tellry couldn't read this page. Reload it and try again.", true);
  });
  // A PDF from this computer or the web, in reader view.
  const pdf = $('#open-pdf');
  pdf.disabled = false;
  pdf.addEventListener('click', async () => {
    const index = Number.isInteger(activeTab?.index) ? activeTab.index + 1 : undefined;
    await Promise.resolve(chrome.tabs.create({ url: `${READER_PAGE}?pdf`, index })).catch(() => {});
    window.close();
  });
  // A local document (EPUB, Word, Markdown, text, HTML, PDF) or pasted text, in reader view.
  const file = $('#open-file');
  if (file) {
    file.disabled = false;
    file.addEventListener('click', async () => {
      const index = Number.isInteger(activeTab?.index) ? activeTab.index + 1 : undefined;
      await Promise.resolve(chrome.tabs.create({ url: `${READER_PAGE}?open`, index })).catch(() => {});
      window.close();
    });
  }
  // Drag-to-select screenshot OCR on the active tab (runs locally via bundled Tesseract.js).
  const ocrRegion = $('#ocr-region');
  if (ocrRegion) {
    ocrRegion.disabled = !canRead(activeTab);
    ocrRegion.title = ocrRegion.disabled
      ? "Chrome doesn't let extensions read this page."
      : 'Drag to select an area on this page and read its text aloud offline';
    ocrRegion.addEventListener('click', async () => {
      ocrRegion.disabled = true;
      setStatus('Select a region on the page…');
      const result = await chrome.runtime.sendMessage({ type: 'start-ocr-region', tabId: activeTab.id }).catch((error) => ({ error: error.message }));
      ocrRegion.disabled = false;
      if (result?.ok) {
        setStatus('');
        window.close();
      } else {
        const blocked = /cannot access|cannot be scripted|extensions gallery/i.test(result?.error ?? '');
        setStatus(blocked ? "Chrome doesn't let extensions read this page." : result?.error ?? "Tellry couldn't start screen region OCR on this page.", true);
      }
    });
  }
}

// A newer release (update-check.js): a line under the footer, drawn from what's stored before the
// popup is shown; a check, if the day's is due, never holds it up, and its answer only adds the line.
function setUpUpdateLine() {
  const line = $('#update-line');
  const link = $('#update-link');
  let first = true;
  const notice = followUpdateNotice({
    chrome,
    getSettings,
    show(found) {
      line.hidden = !found;
      // Found by a check while the popup is open, it's said too; what was known as it opened is just there.
      $('#update-said').textContent = found && !first ? `Tellry ${found.latest} is out.` : '';
      first = false;
      if (!found) return;
      link.textContent = `Tellry ${found.latest} is out`;
      link.href = found.url;
    },
  });
  link.addEventListener('click', (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return; // the browser's own new tab
    event.preventDefault();
    Promise.resolve(chrome.tabs.create({ url: link.href })).catch(() => {});
    window.close();
  });
  $('#update-later').addEventListener('click', () => {
    line.hidden = true;
    $('#settings-link').focus();
    notice.dismiss().catch(() => {});
  });
}

async function init() {
  setUpUpdateLine();
  today = new Date();
  settings = await getSettings();
  isMac = (await chrome.runtime.getPlatformInfo().catch(() => ({}))).os === 'mac';
  $('#open-sidepanel').innerHTML = icon('sidepanel');
  $('#settings').innerHTML = icon('gear');
  $('#voice-chevron').innerHTML = icon('down');
  $('#sleep-icon').innerHTML = icon('moon');
  enhanceSelect($('#server'));

  const modelsLoad = fetch(chrome.runtime.getURL('models.json')).then((res) => (res.ok ? res.json() : {})).catch(() => ({}));
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  onReaderPage = await isReaderTab(activeTab);
  currentHost = onReaderPage ? '' : siteHostOf(activeTab?.url ?? '');
  const storedSleep = (await chrome.storage.session.get(SLEEP_TIMER_KEY).catch(() => ({})))[SLEEP_TIMER_KEY];
  sleepTimer = normalizeSleepTimer(storedSleep);
  if (sleepTimer && isSleepTimerExpired(sleepTimer)) sleepTimer = null;
  sources.models = await modelsLoad;

  // Locked keys (key-vault-adapter.js): only unlocking is offered here; the rest is under API keys.
  const vault = await keyVaultAdapter();
  unlock = setUpKeyUnlock($('#unlock'), vault, {
    needsKey: unlockHelps,
    why: () => {
      const eff = effectiveSettings();
      return eff.engine === 'localServer' ? 'Your server needs its key to read.' : `${ENGINE_NAMES[eff.engine]} needs its key to read.`;
    },
    openSettings: () => openSettings('keys'),
    onStatus: (status, reason) => {
      if (reason === 'unlock') {
        setStatus('Keys unlocked.');
        clearNotice();
        $('#read').focus();
      }
    },
  });
  await unlock.ready;

  // Its first state after it's set up is what was stored (or a newer change): the bar is drawn then.
  let settingUpNow = true;
  let nowKnown;
  const nowDrawn = new Promise((resolve) => { nowKnown = resolve; });
  setUpNowReading($('#now'), {
    onError: (text) => setStatus(text, true),
    onChange: (state) => {
      readerState = state;
      $('#reading-hint').hidden = !state;
      if (settings) renderReadActions();
      if (!settingUpNow) nowKnown();
    },
  });
  settingUpNow = false;

  render();

  $('#open-sidepanel').addEventListener('click', () => {
    if (!chrome.sidePanel?.open) {
      setStatus('Side panel is not available in this browser.', true);
      return;
    }
    const windowId = activeTab?.windowId;
    if (windowId == null) {
      setStatus("Tellry couldn't find a browser window to open the side panel.", true);
      return;
    }
    // Called synchronously inside the click handler so Chrome keeps the user gesture.
    Promise.resolve(chrome.sidePanel.open({ windowId })).then(
      () => window.close(),
      (error) => setStatus(error?.message || "Tellry couldn't open the side panel.", true),
    );
  });
  $('#settings').addEventListener('click', () => openSettings());
  $('#settings-link').addEventListener('click', () => openSettings(settings.engine === 'localServer' ? 'voices' : undefined));
  $('#read').addEventListener('click', () => startOnPage(words > 0 ? 'selection' : 'toggle'));
  $('#read-page').addEventListener('click', () => startOnPage('toggle'));
  $('#pick').addEventListener('click', () => startOnPage('pick'));
  $('#server').addEventListener('change', () => useServer($('#server').value));
  $('#voice').addEventListener('click', () => openVoicePicker($('#voice-dialog'), {
    getSettings: effectiveSettings,
    getSources: currentSources,
    loadLive,
    choose: chooseFromPicker,
    openSettings,
    opener: $('#voice'),
  }));
  $('#rate').addEventListener('input', () => setRate($('#rate').value));
  $('#rate').addEventListener('change', () => setRate($('#rate').value, { now: true }));
  $('#slower').addEventListener('click', () => setRate(Number($('#rate').value) - 0.1));
  $('#faster').addEventListener('click', () => setRate(Number($('#rate').value) + 0.1));
  for (const chip of document.querySelectorAll('[data-preset]')) chip.addEventListener('click', () => setRate(chip.dataset.preset, { now: true }));
  $('#site-save').addEventListener('click', () => {
    if (!currentHost) return;
    const eff = effectiveSettings();
    save((s) => {
      s.siteOverrides = setSiteOverride(s.siteOverrides, currentHost, { rate: eff.rate, voice: voiceTarget(eff) });
    }).then(() => setStatus(`Saved voice and speed for ${currentHost}.`));
  });
  $('#site-reset').addEventListener('click', () => {
    if (!currentHost) return;
    save((s) => {
      s.siteOverrides = removeSiteOverride(s.siteOverrides, currentHost);
    }).then(() => setStatus(`Cleared custom settings for ${currentHost}.`));
  });
  for (const chip of document.querySelectorAll('[data-sleep-min]')) {
    chip.addEventListener('click', async () => {
      const res = await chrome.runtime.sendMessage({ type: 'sleep-timer-set', mode: 'minutes', minutes: Number(chip.dataset.sleepMin) }).catch(() => null);
      if (res?.ok) {
        sleepTimer = normalizeSleepTimer(res.timer);
        renderSleepBar();
      }
    });
  }
  for (const chip of document.querySelectorAll('[data-sleep-mode]')) {
    chip.addEventListener('click', async () => {
      const res = await chrome.runtime.sendMessage({ type: 'sleep-timer-set', mode: chip.dataset.sleepMode }).catch(() => null);
      if (res?.ok) {
        sleepTimer = normalizeSleepTimer(res.timer);
        renderSleepBar();
      }
    });
  }
  $('#sleep-extend').addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'sleep-timer-extend', minutes: 5 }).catch(() => null);
    if (res?.ok) {
      sleepTimer = normalizeSleepTimer(res.timer);
      renderSleepBar();
    }
  });
  $('#sleep-cancel').addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'sleep-timer-clear' }).catch(() => null);
    if (res?.ok) {
      sleepTimer = null;
      renderSleepBar();
    }
  });

  // Changes made anywhere else: the settings page, the player's speed buttons, another popup.
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'session' && SLEEP_TIMER_KEY in changes) {
      sleepTimer = normalizeSleepTimer(changes[SLEEP_TIMER_KEY].newValue);
      renderSleepBar();
      return;
    }
    if (area !== 'local' || !changes.settings) return;
    settings = bringUpToDate(await getSettings(), today);
    render();
    $('#voice-dialog').dispatchEvent(new Event('refresh'));
  });
  // The date changing while the popup is open: the models still offered and the prices in force.
  newDay = watchForNewDay((day) => {
    today = day;
    bringUpToDate(settings, today);
    render();
    $('#voice-dialog').dispatchEvent(new Event('refresh'));
  }, { shownFor: today });

  setUpPageTools();
  // Save as audio: the settings page quotes the page in this tab (Tellry may read it until it moves on).
  setUpExportEntry($('#save-audio'), {
    tab: activeTab,
    canSave: canRead(activeTab) && (onReaderPage || /^(https?|file):/.test(activeTab?.url ?? '')),
    openSettings,
  });
  // The reading queue: web pages (and what a reader view shows) can be added.
  setUpQueue($('#queue'), {
    mode: 'popup',
    canAdd: canRead(activeTab) && (onReaderPage || /^https?:/.test(activeTab?.url ?? '')),
    setStatus,
    openSettings,
  }).catch(() => {});
  ({ words, pdf: onPdf } = await lookAtPage(activeTab));
  onDoc = !onPdf && !!googleDocAt(activeTab?.url ?? '');
  // Text selected in Docs' menus or side panels isn't the document: Read reads the document.
  if (onDoc) words = 0;
  renderReadActions();
  // A voice that can't read yet says so in a banner above the buttons: drawn before they're shown.
  await checkVoiceReady().catch(() => {});
  await nowDrawn;
  clearTimeout(revealAnyway);
  reveal();
  // The voice line names voices that only a provider or the browser can list.
  if (['elevenlabs', 'openrouter', 'system'].includes(settings.engine)) loadLive(settings.engine).catch(() => {});
}

init();
