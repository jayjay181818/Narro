// Saving a page as audio (an MP3 file): the popup's "Save as audio…" button, which opens the
// settings page's Save as audio tab for the page in the tab, and that tab: the quote (how long the
// file will be and what it costs), agreeing to pay it, then each file being made, saved or deleted.
// Nothing is made, or paid for, until "Make the MP3" is pressed for the quote on screen, and nothing
// ever starts by itself: not after a price change, an expiry, locked keys or a busy refusal, and not
// the rest of a file that stopped part way. It talks to the backend only through export-client.js.
import { createMessageExportClient } from './export-client.js';

/** Set by the popup's button: the tab to quote ({ tabId, title }), in chrome.storage.session. */
export const EXPORT_REQUEST_KEY = 'exportRequest';
const FILES_KEY = 'exportFiles'; // chrome.storage.session: the files made from Tellry's pages
const MAX_FILES = 8;

const ENGINES = {
  openai: 'OpenAI', elevenlabs: 'ElevenLabs', openrouter: 'OpenRouter', localServer: 'Your server', gemini: 'Google Gemini',
  kokoro: 'Kokoro', piper: 'Piper', supertonic: 'Supertonic', kitten: 'Kitten TTS', system: 'System voice',
};

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** An amount in dollars: '<$0.01' for a positive amount under a cent, which isn't nothing. */
export function money(usd) {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return dollars.format(usd);
}

// A rate, which can be a fraction of a cent: $0.015 a minute.
const rate = (usd) => `$${Number(usd.toPrecision(3))}`;

/**
 * What a quote's cost says: { amount, detail, agree }. `agree` is the sentence the person ticks to
 * agree to pay, or null for a free file.
 */
export function costWords(quote) {
  const { cost } = quote;
  if (cost.kind === 'free') return { amount: 'Free', detail: '', agree: null };
  if (cost.kind === 'unknown' || !cost.usd) {
    return {
      amount: 'Unknown', detail: "Tellry doesn't know what this voice charges, so it can't say what this file costs.",
      agree: "I understand this file may cost money, and that Tellry can't say how much.",
    };
  }
  const { low, likely, high } = cost.usd;
  if (cost.kind === 'exact') {
    const counted = quote.characters != null && cost.rate != null ? `${quote.characters.toLocaleString('en')} characters at ${rate(cost.rate)} per 1,000.` : '';
    const plan = quote.engine === 'elevenlabs' ? ' ElevenLabs may take it from your plan instead.' : '';
    return { amount: money(likely), detail: `${counted}${plan}`.trim(), agree: `I agree to pay ${money(likely)} for this file.` };
  }
  const spread = money(low) !== money(high);
  const at = cost.rate != null ? `${rate(cost.rate)} a minute` : null;
  const detail = spread
    ? `An estimate from the length: between ${money(low)} and ${money(high)}${at ? `, at ${at}` : ''}.`
    : `An estimate from the length${at ? `, at ${at}` : ''}.`;
  return {
    amount: `About ${money(likely)}`, detail,
    agree: spread ? `I agree to pay about ${money(likely)}, and up to ${money(high)}, for this file.` : `I agree to pay about ${money(likely)} for this file.`,
  };
}

const minutesWord = (m) => `${m} minute${m === 1 ? '' : 's'}`;
function spokenLength(minutes) {
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return minutesWord(Math.round(minutes));
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes - hours * 60);
  return `${hours} h${rest ? ` ${rest} min` : ''}`;
}

/** How long the file will be, from the quote's minutes: 'About 12 minutes (10 to 14)'. */
export function lengthWords(minutes) {
  if (!minutes || minutes.likely == null) return null;
  const said = spokenLength(minutes.likely);
  const low = Math.round(minutes.low ?? minutes.likely);
  const high = Math.round(minutes.high ?? minutes.likely);
  const ranged = minutes.likely >= 1 && minutes.likely < 60 && low !== high;
  return `${minutes.likely < 1 ? 'Under a minute' : `About ${said}`}${ranged ? ` (${low} to ${high})` : ''}`;
}

/** A file's length: '4 min 12 s'. */
export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min ${s % 60} s`;
}

/** A file's size: '26 KB', '11.2 MB'. */
export function size(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

// Why a quote can't be made into a file.
const PROBLEMS = {
  'no-text': "There's no text here to save.",
  'too-long': 'There is more text here than one file can take.',
  'system-voice': "System voices play through your computer's speech service, which gives Tellry no audio to save. Choose another voice to save audio.",
};
export const problemText = (quote) => PROBLEMS[quote.problem] ?? quote.problemText ?? "This can't be saved as audio.";

// Why a quote couldn't be made.
const QUOTE_FAILURES = {
  'needs-access': "Tellry can't read this page. Open Tellry's popup on the page and press Save as audio… again.",
  unreadable: "Tellry couldn't read this page's text. Reload the page, then press Save as audio… in Tellry's popup again.",
  'no-remainder': 'The unfinished part is no longer available: Tellry keeps it only as long as the file it belongs to.',
  pdf: "This is a PDF in Chrome's viewer, which doesn't give Tellry its text. Open it in reader view, then press Save as audio… in Tellry's popup there.",
};

/** Why a file stopped part way, in a sentence. */
export function stopWords(exported) {
  switch (exported.code) {
    case 'cancelled': return 'Cancelled.';
    case 'keys-locked': return 'Stopped: your API keys locked while it was made.';
    case 'no-key': return "Stopped: the voice's API key was removed while it was made.";
    case 'key-changed': return 'Stopped: the API key changed while it was made, so nothing more was billed to another account.';
    case 'stale-quote': case 'voice-changed': return 'Stopped: the voice or server changed while it was made.';
    case 'quote-changed': return 'Stopped: the price changed while it was made, so nothing more was made at the new price.';
    case 'storage': case 'write': return "Stopped: the file couldn't be written.";
    case 'decode': case 'encode': return "Stopped: the speech couldn't be made into an MP3 file.";
    // Before each clip the month's spending limit is checked again (export-authority.js).
    case 'budget-reached': return "Stopped: this month's spending limit is reached, so nothing more was sent to the paid voice.";
    case 'budget-unavailable': return "Stopped: Tellry couldn't check this month's spending limit, so nothing was sent to the paid voice.";
  }
  return exported.message ? `Stopped: ${exported.message.trim().replace(/([^.!?])$/, '$1.')}` : 'Stopped: something went wrong.';
}

/** A page's title, without what Tellry's reader view adds to its tab's title. */
export const cleanTitle = (title) => String(title ?? '').replace(/^Tellry reader view$/, '').replace(/ · Tellry reader view$/, '').trim();

/** A file name for `title`: without characters file systems refuse, and never empty. */
export function fileName(title) {
  const name = String(title ?? '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 120).trim();
  return `${name || 'Tellry audio'}.mp3`;
}

/** The file name to save as: the title's, with its part when the file came in parts. */
export function saveName(entry, exported) {
  const name = fileName(entry.title);
  const parted = (entry.part ?? 1) > 1 || exported?.file?.partial;
  return parted ? name.replace(/\.mp3$/, ` (part ${entry.part ?? 1}).mp3`) : name;
}

const timeOf = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function dateOf(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/**
 * The popup's "Save as audio…" button, drawn disabled at its final size: enabled for a page Tellry
 * may read (`canSave`). A click hands the tab to the settings page's Save as audio tab, which quotes
 * it: Tellry's access to the tab, given by opening the popup on it, lasts until the tab moves on.
 */
export function setUpExportEntry(button, { tab, canSave, openSettings, session = chrome.storage.session }) {
  if (!button) return;
  button.disabled = !canSave || tab?.id == null;
  if (button.disabled) button.title = "Chrome doesn't let extensions read this page.";
  button.addEventListener('click', async () => {
    button.disabled = true;
    await session.set({ [EXPORT_REQUEST_KEY]: { tabId: tab.id, title: cleanTitle(tab.title) } }).catch(() => {});
    openSettings('export');
  });
}

/**
 * The settings page's Save as audio tab (`section`). A tab handed over by the popup
 * (EXPORT_REQUEST_KEY) is quoted. `storage` is chrome.storage.session. `beforeStart()`, on the
 * Make the MP3 click: whatever the voice needs first (Chrome's permission for its server); false
 * stops the start. `unlockKeys()` takes the person to the unlock form, `openSpending()` to the
 * month's spending limit (Usage & spend).
 */
export async function setUpExport({
  section, client = createMessageExportClient(), storage = chrome.storage.session, onStorage = chrome.storage.onChanged,
  tabs = chrome.tabs, now = () => Date.now(), timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) },
  beforeStart = async () => true, unlockKeys = null, openSpending = null,
  openReader = (tabId) => chrome.runtime.sendMessage({ type: 'open-reader', tabId }),
}) {
  const doc = section.ownerDocument;
  const $ = (selector) => section.querySelector(selector);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(doc.createElement(tag), props);
    node.append(...children.filter((child) => child != null && child !== false));
    return node;
  };
  const heading = $('#export-title');
  const card = $('#export-quote');
  const list = $('#export-files');
  const live = $('#export-live');

  let source = null; // what the quote is for: { tabId, title } or { remainderOf, title, part }
  let quote = null;
  let phase = 'idle'; // 'quoting' | 'quoted' | 'starting'
  let failure = null; // why no quote could be made: { text, action?, retry? }
  let notice = null; // what the person needs to know about the quote: { text, action?, retry? }
  let dead = null; // why the quote on screen can't be started any more
  let agreed = false;
  let cancelRequested = false;
  let expiry = null;
  let asked = 0; // the latest quote asked for; older answers are dropped
  let files = []; // [{ id, title, part, remainderOf, startedAt }], newest first
  const exports = new Map(); // id -> the export, as export-client.js gives it

  const say = (text) => {
    live.textContent = '';
    timers.set(() => { live.textContent = text; }, 50);
  };
  const nameOf = (entry) => entry.title || 'Untitled page';
  const quoteName = () => {
    const name = quote?.title || source?.title || 'This page';
    return source?.remainderOf ? `${name}: the rest (part ${source.part})` : name;
  };
  const free = () => quote?.cost.kind === 'free';
  const expired = () => quote?.expiresAt != null && now() >= quote.expiresAt;
  const canStart = () => phase === 'quoted' && quote?.supported && !dead && !expired() && (free() || agreed);
  const requotable = () => !!source && (Number.isInteger(source.tabId) || typeof source.remainderOf === 'string');

  function clearQuote() {
    if (expiry) timers.clear(expiry);
    expiry = null;
    source = null;
    quote = null;
    phase = 'idle';
    failure = null;
    notice = null;
    dead = null;
    agreed = false;
    cancelRequested = false;
  }
  const requoteAction = () => ({ label: 'Get a new quote', run: () => requestQuote({ ...source }) });

  // A quote is good until its expiresAt: after that, Make the MP3 goes and a new quote is offered.
  function watchExpiry() {
    if (expiry) timers.clear(expiry);
    expiry = null;
    if (quote?.expiresAt == null) return;
    const shown = quote;
    expiry = timers.set(() => {
      if (quote !== shown || phase !== 'quoted' || dead) return;
      dead = 'quote-expired';
      notice = { text: 'This quote has expired. Get a new one to see the price now.', action: requotable() ? requoteAction() : null };
      render();
      say('The quote has expired.');
    }, Math.max(0, quote.expiresAt - now()));
  }

  async function titleOf(src) {
    if (src.title) return src.title;
    if (!Number.isInteger(src.tabId)) return '';
    try {
      return cleanTitle((await tabs.get(src.tabId))?.title);
    } catch {
      return '';
    }
  }

  async function requestQuote(src) {
    clearQuote();
    source = src;
    phase = 'quoting';
    render();
    const mine = ++asked;
    const [reply, title] = await Promise.all([client.quote(src), titleOf(src)]);
    if (mine !== asked || source !== src) {
      // Closed or replaced while it was worked out: the backend needn't keep it (it holds the text).
      if (reply.quote?.id) client.dismiss(reply.quote);
      return;
    }
    if (title && !src.title) src.title = title;
    if (reply.quote) {
      quote = { ...reply.quote, title: cleanTitle(reply.quote.title) };
      phase = 'quoted';
      watchExpiry();
      render();
      if (!quote.supported) say(problemText(quote));
      else say(free() ? `${quoteName()}: free. Press Make the MP3 when you're ready.` : `${quoteName()}: ${costWords(quote).amount}. Agree to the cost, then press Make the MP3.`);
      return;
    }
    phase = 'idle';
    failure = {
      text: QUOTE_FAILURES[reply.code] ?? (['kindle', 'google-docs'].includes(reply.code) && reply.message ? reply.message : `Tellry couldn't work out the cost: ${reply.message || 'the export backend did not answer.'}`),
      retry: requotable() && !['pdf', 'no-remainder', 'kindle'].includes(reply.code),
    };
    if (reply.code === 'pdf' && Number.isInteger(src.tabId)) failure.action = { label: 'Open in reader view', run: () => openPdf(src.tabId) };
    render();
    say(failure.text);
  }

  // A PDF in Chrome's viewer: opened in reader view, beside it, to save from there.
  async function openPdf(tabId) {
    const opened = await Promise.resolve(openReader(tabId)).catch((error) => ({ error: error.message }));
    failure = opened?.ok
      ? { text: "The PDF is open in reader view, in the tab beside it. Press Save as audio… in Tellry's popup there." }
      : {
        text: `Tellry couldn't open the PDF in reader view${opened?.error ? `: ${opened.error}` : '. If its tab was closed, open the PDF again.'}`,
        action: { label: 'Open in reader view', run: () => openPdf(tabId) },
      };
    render();
    say(failure.text);
  }

  async function start() {
    if (!canStart()) return;
    const accepted = quote;
    const from = source;
    phase = 'starting';
    notice = null;
    cancelRequested = false;
    render();
    // Asked on the click itself: Chrome's permission prompt needs it.
    const ready = await Promise.resolve(beforeStart()).catch(() => false);
    if (!ready || cancelRequested) {
      if (quote !== accepted) return;
      phase = 'quoted';
      notice = cancelRequested ? null : { text: "Tellry needs your permission to reach this voice's server or service. Press Make the MP3 to be asked again." };
      cancelRequested = false;
      render();
      say(notice?.text ?? 'Cancelled.');
      return;
    }
    const reply = await client.start(accepted);
    const current = quote === accepted;
    if (reply.ok) {
      // Started: kept in the list even if another quote was asked for meanwhile.
      const entry = { id: reply.exportId, title: from.title || accepted.title || '', part: from.part ?? 1, remainderOf: from.remainderOf ?? null, startedAt: now() };
      // (Its first progress may have come before this answer.)
      if (!exports.has(entry.id)) exports.set(entry.id, { id: entry.id, state: 'running', completed: 0, total: accepted.clips ?? 0, seconds: 0, bytes: 0, file: null, code: null });
      const cancelling = current && cancelRequested;
      if (current) clearQuote();
      await keepFile(entry);
      render();
      if (cancelling) client.cancel(entry.id);
      say(`Making ${nameOf(entry)}.`);
      if (current) itemFor(entry.id)?.querySelector('button')?.focus();
      return;
    }
    if (!current) return;
    phase = 'quoted';
    notice = explain(reply);
    render();
    say(notice?.text ?? 'Cancelled.');
  }

  // What a refused start means for the quote on screen. None of these starts anything again.
  function explain(reply) {
    const until = quote.expiresAt != null ? ` This quote is good until ${timeOf(quote.expiresAt)}.` : '';
    switch (reply.code) {
      case 'price-changed':
        quote = { ...reply.quote, title: quote.title };
        agreed = false;
        dead = null;
        watchExpiry();
        return {
          text: quote.supported
            ? 'The price changed since your quote. Check the new one: nothing is made until you agree to it and press Make the MP3 again.'
            : 'The price changed since your quote, and this can no longer be saved as audio.',
        };
      case 'cancelled':
        clearQuote();
        return null;
      case 'busy':
        return { text: `Another file is still being made. Press Try again once it has finished.${until}`, retry: true };
      case 'keys-locked':
        return {
          text: `Your API keys are locked. Unlock them, then press Make the MP3 again.${until}`,
          action: unlockKeys ? { label: 'Unlock your keys', run: unlockKeys } : null,
        };
      case 'no-key':
        return { text: `This voice has no API key. Add it under API keys, then press Make the MP3 again.${until}` };
      case 'budget-reached':
        return {
          text: `This month's spending limit is reached, so nothing was sent to the paid voice. Raise the limit under Usage & spend, or wait for next month, then press Make the MP3 again.${until}`,
          action: openSpending ? { label: 'Open Usage & spend', run: openSpending } : null,
        };
      case 'budget-unavailable':
        return { text: `Tellry couldn't check this month's spending limit, so nothing was sent to the paid voice. Press Try again in a moment.${until}`, retry: true };
      case 'voice-changed':
        dead = reply.code;
        return { text: 'The voice changed after this quote, so it no longer applies.', action: requotable() ? requoteAction() : null };
      case 'quote-expired':
        dead = reply.code;
        return { text: 'This quote has expired. Get a new one to see the price now.', action: requotable() ? requoteAction() : null };
      case 'no-quote':
        dead = reply.code;
        return { text: 'This quote was replaced by a newer one, asked for in another Tellry tab, or it was already used.', action: requotable() ? requoteAction() : null };
    }
    return { text: `The file couldn't be started: ${reply.message || 'the export backend did not answer.'}` };
  }

  function cancelStart() {
    if (phase !== 'starting' || cancelRequested) return;
    cancelRequested = true;
    client.cancelStart(quote);
    render();
  }

  function dismiss() {
    if (quote?.id && !dead) client.dismiss(quote);
    asked++;
    clearQuote();
    render();
    heading.focus();
  }

  // --- The files ------------------------------------------------------------------------------------

  const itemFor = (id) => [...list.children].find((li) => li.dataset.id === id);

  async function keepFile(entry) {
    files = [entry, ...files.filter((file) => file.id !== entry.id)].slice(0, MAX_FILES);
    await storage.set({ [FILES_KEY]: files });
  }

  async function forgetFile(id) {
    files = files.filter((file) => file.id !== id);
    exports.delete(id);
    await storage.set({ [FILES_KEY]: files });
  }

  async function refresh(entry) {
    const status = await client.status(entry.id);
    if (status?.state) exports.set(entry.id, status);
  }

  function save(entry, exported) {
    try {
      const link = el('a', { href: client.fileUrl(exported), download: saveName(entry, exported), hidden: true });
      doc.body.append(link);
      link.click();
      link.remove();
      say(`Saving ${saveName(entry, exported)}.`);
    } catch (error) {
      say(`The file couldn't be saved: ${error?.message || error}`);
    }
  }

  async function remove(entry, exported) {
    if (exported && exported.state !== 'gone') {
      const reply = await client.release(entry.id);
      if (reply.code) {
        say(`The file couldn't be deleted: ${reply.message || reply.code}`);
        return;
      }
    }
    const items = [...list.children];
    const at = items.findIndex((li) => li.dataset.id === entry.id);
    await forgetFile(entry.id);
    render();
    say(`Deleted ${nameOf(entry)}.`);
    const next = list.children[Math.min(at, list.children.length - 1)];
    (next?.querySelector('button') ?? heading).focus();
  }

  function act(entry, action, button) {
    const exported = exports.get(entry.id);
    if (action === 'cancel') {
      button.disabled = true;
      client.cancel(entry.id);
    } else if (action === 'save') save(entry, exported);
    else if (action === 'rest') {
      requestQuote({ remainderOf: entry.id, title: entry.title, part: (entry.part ?? 1) + 1 });
      card.scrollIntoView?.({ block: 'nearest' });
      $('#export-name').focus();
    } else if (action === 'spending') openSpending?.();
    else if (action === 'delete') remove(entry, exported);
  }

  function fileStatus(exported) {
    switch (exported?.state) {
      case 'running':
        return exported.total ? `Making the file: ${exported.completed} of ${exported.total} parts done.` : 'Making the file…';
      case 'done':
        return `Ready: ${exported.seconds ? `${duration(exported.seconds)}, ` : ''}${size(exported.file?.bytes ?? exported.bytes)}.`;
      case 'stopped': {
        // Only what's in the file counts as saved.
        const kept = exported.file
          ? ` The first ${exported.file.clips} of ${exported.total} parts are in the file.`
          : exported.completed > 0 ? ' No file was kept.' : '';
        return `${stopWords(exported)}${kept}`;
      }
      case 'gone':
        return 'Tellry no longer has this file.';
    }
    return 'Checking…';
  }

  function fileItem(entry) {
    const exported = exports.get(entry.id);
    const name = nameOf(entry);
    const parted = (entry.part ?? 1) > 1 || files.some((file) => file.remainderOf === entry.id);
    const buttons = [];
    const add = (action, label, primary = false) => {
      const b = el('button', { type: 'button', className: primary ? 'primary' : 'secondary', textContent: label });
      b.dataset.action = action;
      b.setAttribute('aria-label', `${label}: ${name}${parted ? `, part ${entry.part ?? 1}` : ''}`);
      buttons.push(b);
    };
    const state = exported?.state ?? 'checking';
    if (state === 'running') add('cancel', 'Cancel');
    if (exported?.file) add('save', exported.file.partial ? 'Save the finished part' : 'Save MP3', true);
    if (state === 'stopped' && exported.remainder) add('rest', exported.file ? 'Quote the rest' : 'Quote it again');
    if (state === 'stopped' && exported.code === 'budget-reached' && openSpending) add('spending', 'Spending limit');
    if (state === 'done' || state === 'stopped') add('delete', 'Delete');
    if (state === 'gone') add('delete', 'Remove');
    const progress = state === 'running' && exported.total
      ? el('progress', { className: 'export-progress', max: exported.total, value: exported.completed })
      : null;
    progress?.setAttribute('aria-label', `Progress: ${name}`);
    return el('li', { className: 'export-file' },
      el('div', { className: 'export-file-text' },
        el('span', { className: 'export-file-name', dir: 'auto', textContent: name }),
        parted ? el('span', { className: 'export-part', textContent: `Part ${entry.part ?? 1}` }) : null,
        el('span', { className: 'export-file-status', textContent: fileStatus(exported) }),
        progress),
      el('div', { className: 'export-file-actions' }, ...buttons));
  }

  function renderFiles() {
    const focused = doc.activeElement?.closest?.('.export-file') && list.contains(doc.activeElement)
      ? { id: doc.activeElement.closest('.export-file').dataset.id, action: doc.activeElement.dataset.action } : null;
    list.replaceChildren(...files.map((entry) => {
      const li = fileItem(entry);
      li.dataset.id = entry.id;
      li.dataset.state = exports.get(entry.id)?.state ?? 'checking';
      return li;
    }));
    if (focused) {
      const item = itemFor(focused.id);
      (item?.querySelector(`button[data-action="${focused.action}"]`) ?? item?.querySelector('button'))?.focus();
    }
    $('#export-files-title').hidden = files.length === 0;
    $('#export-none').hidden = files.length > 0 || !!source;
  }

  // --- The quote ------------------------------------------------------------------------------------

  function renderQuote() {
    card.hidden = !source;
    if (!source) return;
    $('#export-name').textContent = quoteName();
    const waiting = phase === 'quoting';
    $('#export-wait').textContent = waiting ? 'Working out how long it is and what it costs…' : '';
    $('#export-wait').hidden = !waiting;
    const shown = quote && !waiting;
    const facts = $('#export-facts');
    facts.hidden = !shown || !quote.supported;
    if (shown && quote.supported) {
      const cost = costWords(quote);
      const row = (term, ...value) => el('div', {}, el('dt', { textContent: term }), el('dd', {}, ...value));
      const voice = [ENGINES[quote.engine] ?? quote.engine, quote.model].filter(Boolean).join(' · ');
      const text = quote.characters != null
        ? `${quote.characters.toLocaleString('en')} characters${quote.clips ? `, in ${quote.clips} part${quote.clips === 1 ? '' : 's'}` : ''}` : null;
      facts.replaceChildren(
        voice ? row('Voice', voice) : null,
        lengthWords(quote.minutes) ? row('Length', lengthWords(quote.minutes)) : null,
        text ? row('Text', text) : null,
        row('Cost', el('strong', { className: 'export-amount', textContent: cost.amount }),
          cost.detail ? el('span', { className: 'export-cost-detail', textContent: cost.detail }) : null,
          quote.nextPrice ? el('span', { className: 'export-cost-detail', textContent: `The price changes on ${dateOf(quote.nextPrice.from)}.` }) : null),
      );
    } else facts.replaceChildren();
    const problem = $('#export-problem');
    problem.hidden = !(shown && !quote.supported) && !failure;
    problem.textContent = failure?.text ?? (shown && !quote.supported ? problemText(quote) : '');

    const open = shown && quote.supported && !dead;
    const expiryNote = $('#export-expiry');
    expiryNote.hidden = !(open && quote.expiresAt != null);
    expiryNote.textContent = open && quote.expiresAt != null
      ? `This price is good until ${timeOf(quote.expiresAt)}. Nothing is made, or paid for, until you press Make the MP3.` : '';

    const agreeRow = $('#export-agree-row');
    const agreeText = open ? costWords(quote).agree : null;
    agreeRow.hidden = !agreeText;
    $('#export-agree-text').textContent = agreeText ?? '';
    const agree = $('#export-agree');
    agree.checked = agreed;
    agree.disabled = phase === 'starting';

    const noticeBox = $('#export-notice');
    noticeBox.hidden = !notice;
    $('#export-notice-text').textContent = notice?.text ?? '';
    const noticeAction = $('#export-notice-action');
    noticeAction.hidden = !notice?.action;
    noticeAction.textContent = notice?.action?.label ?? '';

    const startButton = $('#export-start');
    startButton.hidden = !(shown && quote.supported) || !!dead;
    startButton.disabled = !canStart();
    startButton.textContent = phase === 'starting' ? 'Starting…' : notice?.retry ? 'Try again' : 'Make the MP3';
    const cancel = $('#export-cancel-start');
    cancel.hidden = phase !== 'starting';
    cancel.disabled = cancelRequested;
    cancel.textContent = cancelRequested ? 'Cancelling…' : 'Cancel';
    const retry = $('#export-retry');
    retry.hidden = !failure?.action && !failure?.retry;
    retry.textContent = failure?.action?.label ?? 'Try again';
    const close = $('#export-dismiss');
    close.hidden = phase === 'starting';
    close.textContent = open ? "Don't make it" : 'Close';
  }

  function render() {
    renderQuote();
    renderFiles();
  }

  // --- Wiring ---------------------------------------------------------------------------------------

  $('#export-agree').addEventListener('change', (event) => {
    agreed = event.target.checked;
    render();
  });
  $('#export-start').addEventListener('click', () => start());
  $('#export-cancel-start').addEventListener('click', () => cancelStart());
  $('#export-dismiss').addEventListener('click', () => dismiss());
  $('#export-retry').addEventListener('click', () => (failure?.action ? failure.action.run() : requestQuote({ ...source, title: source.title })));
  $('#export-notice-action').addEventListener('click', () => notice?.action?.run());
  list.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    const entry = files.find((file) => file.id === button?.closest('.export-file')?.dataset.id);
    if (button && entry && !button.disabled) act(entry, button.dataset.action, button);
  });

  // How each file is going, as the backend tells every page.
  client.onProgress((exported) => {
    if (!exported?.id) return;
    const before = exports.get(exported.id)?.state;
    exports.set(exported.id, exported);
    if (!files.some((file) => file.id === exported.id)) return;
    renderFiles();
    const entry = files.find((file) => file.id === exported.id);
    if (before !== exported.state && exported.state === 'done') say(`${nameOf(entry)} is ready to save.`);
    if (before !== exported.state && exported.state === 'stopped') say(`${nameOf(entry)}: ${stopWords(exported)}`);
  });
  // A newer quote, asked for in another tab, replaces the one shown here (there's one at a time).
  client.watchQuote((id) => {
    if (phase !== 'quoted' || !quote?.id || !id || id === quote.id || dead) return;
    dead = 'replaced';
    notice = { text: 'A newer quote, asked for in another Tellry tab, has replaced this one.', action: requotable() ? requoteAction() : null };
    render();
    say(notice.text);
  });

  // A tab handed over by the popup's button: quoted here, once.
  async function takeRequest(request) {
    if (!request || !Number.isInteger(request.tabId)) return;
    await storage.remove(EXPORT_REQUEST_KEY).catch(() => {});
    const asking = requestQuote({ tabId: request.tabId, title: typeof request.title === 'string' ? request.title : '' });
    $('#export-name').focus();
    await asking;
  }
  onStorage?.addListener((changes, area) => {
    if (area !== 'session') return;
    if (changes[EXPORT_REQUEST_KEY]?.newValue) takeRequest(changes[EXPORT_REQUEST_KEY].newValue);
    // Files made from another of Tellry's pages.
    if (changes[FILES_KEY]) {
      files = changes[FILES_KEY].newValue ?? [];
      Promise.all(files.filter((file) => !exports.has(file.id)).map(refresh)).then(renderFiles, renderFiles);
      renderFiles();
    }
  });

  files = (await storage.get(FILES_KEY))?.[FILES_KEY] ?? [];
  render();
  await Promise.all(files.map(refresh));
  renderFiles();
  await takeRequest((await storage.get(EXPORT_REQUEST_KEY).catch(() => ({})))?.[EXPORT_REQUEST_KEY]);
  return { requestQuote };
}
