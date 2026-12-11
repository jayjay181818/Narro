// Tellry Side Panel Listening Hub (sidepanel.html):
// Persistent listening home showing Now Playing controls, a live clickable transcript (including
// for Google Docs and Kindle), the reading queue, and Continue Listening history.
// Strict XSS safety: every piece of page/transcript/history text is inserted via `textContent`.

import { getSettings, updateSettings } from './settings.js';
import { siteHostOf, resolveSettingsForHost } from './site-prefs.js';
import { READER_STATE_KEY, readerPosition } from './reader-state.js';
import {
  READER_TRANSCRIPT_KEY,
  groupSentencesByParagraph,
  isValidTranscript,
  sourceLabel,
} from './transcript-store.js';
import { POSITIONS_KEY, listRecentPositions, removePosition } from './positions.js';
import { setUpQueue, ADD_PROBLEMS } from './queue-ui.js';
import { followAccent } from './accent.js';
import { icon, clampRate, rateText } from './ui.js';
import {
  SIDEPANEL_TABS,
  counterText,
  displayHost,
  displayTitle,
  findMatchingTab,
  formatProgress,
  formatRelativeTime,
  nextTabId,
  safeResumeUrl,
  shouldAutoScroll,
  statusBadgeFor,
  transcriptMatchesState,
} from './sidepanel-state.js';

// Follow Tellry's saved theme colour (accent.js).
followAccent({ getSettings });

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const RESTRICTED = /^(chrome|edge|about|chrome-extension|chrome-search|devtools|view-source):|^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/;
const READER_PAGE = chrome.runtime.getURL('reader.html');

let readerState = null;
let transcript = null;
let recentItems = [];
let latestSettings = null;
let currentRate = 1;
let activeTabName = 'transcript';

// Transcript rendering & follow-scroll state.
let renderedTranscriptKey = '';
let sentenceNodes = [];
let activeSentenceIndex = -1;
let followEnabled = true;
let pausedByScroll = false;
let lastScrolledIndex = -1;
let programmaticScroll = false;
let scrollGuardTimer = 0;

function setFeedback(text, isError = false) {
  const el = $('#sp-feedback');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('error', isError);
}

const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function canReadTab(tab) {
  if (!tab || tab.id == null) return false;
  const url = tab.url || '';
  if (url.startsWith(READER_PAGE)) return true;
  return !RESTRICTED.test(url);
}

async function isReaderTab(tab) {
  if (tab?.url) return tab.url.startsWith(READER_PAGE);
  if (tab?.id == null || !chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'], tabIds: [tab.id] }).catch(() => []);
  return contexts.some((context) => context.documentUrl?.startsWith(READER_PAGE));
}

// --- Remote control & settings ------------------------------------------------------------------

async function sendControl(message) {
  setFeedback('');
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'remote-control', ...message });
    if (reply?.error) setFeedback(reply.error, true);
    return reply;
  } catch (error) {
    setFeedback(error.message, true);
    return { error: error.message };
  }
}

function effectiveRateForReading() {
  if (!latestSettings) return currentRate;
  const activeTranscript = transcriptMatchesState(transcript, readerState) ? transcript : null;
  const host = activeTranscript?.url ? siteHostOf(activeTranscript.url) : '';
  const resolved = host ? resolveSettingsForHost(latestSettings, host) : latestSettings;
  return clampRate(resolved?.rate ?? latestSettings.rate);
}

function renderRate() {
  const out = $('#sp-rate');
  if (out) out.textContent = rateText(currentRate);
}

async function adjustRate(delta) {
  const next = clampRate(currentRate + delta);
  currentRate = next;
  renderRate();
  if (statusBadgeFor(readerState).active) {
    // Route through the reading tab so per-site speed overrides update live audio and persist to
    // the right scope (site override or global speed).
    const reply = await sendControl({ action: delta > 0 ? 'faster' : 'slower' });
    if (!reply?.error) return;
  }
  try {
    await updateSettings((s) => { s.rate = next; });
  } catch (error) {
    setFeedback(`Couldn't save speed: ${error.message}`, true);
  }
}

// --- Header & Now Playing -----------------------------------------------------------------------

function renderHeaderAndNow() {
  const badge = statusBadgeFor(readerState);
  const pill = $('#sp-status-pill');
  pill.dataset.status = badge.status;
  $('#sp-status-text').textContent = badge.label;

  const now = $('#sp-now');
  now.hidden = !badge.active;
  if (!badge.active) return;

  const matchingTranscript = transcriptMatchesState(transcript, readerState) ? transcript : null;
  const title = matchingTranscript?.title || readerState.title || 'Untitled page';
  $('#sp-now-title').textContent = title;
  $('#sp-source-badge').textContent = sourceLabel(matchingTranscript?.source || 'page');
  $('#sp-counter').textContent = counterText(readerState);

  const paused = readerState.status === 'paused';
  const toggle = $('#sp-toggle');
  toggle.innerHTML = icon(paused ? 'play' : 'pause');
  const toggleLabel = paused ? 'Resume reading' : 'Pause reading';
  toggle.setAttribute('aria-label', toggleLabel);
  toggle.title = toggleLabel;

  const pos = readerPosition(readerState);
  $('#sp-prev').disabled = !pos || pos.sentenceIndex <= 0;
  $('#sp-next').disabled = !pos || pos.sentenceIndex >= pos.sentenceCount - 1;
}

// --- Live Transcript ----------------------------------------------------------------------------

function transcriptSignature(item) {
  if (!item) return '';
  return `${item.tabId}:${item.updatedAt}:${item.sentences.length}:${item.truncated}`;
}

function updateFollowControls() {
  const followBtn = $('#sp-follow-toggle');
  followBtn.setAttribute('aria-pressed', String(followEnabled));
  followBtn.textContent = followEnabled ? 'Following' : 'Follow';
  const showBack = sentenceNodes.length > 0 && activeSentenceIndex >= 0 && (pausedByScroll || !followEnabled);
  $('#sp-back-current').hidden = !showBack;
}

function scrollToSentence(index, { force = false } = {}) {
  const node = sentenceNodes[index];
  if (!node) return;
  if (!force && !shouldAutoScroll({
    follow: followEnabled,
    pausedByScroll,
    activeSentenceIndex: index,
    lastScrolledIndex,
  })) return;
  lastScrolledIndex = index;
  programmaticScroll = true;
  clearTimeout(scrollGuardTimer);
  node.scrollIntoView?.({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
  // Smooth scrolling in Chromium typically lasts 200-400 ms; scrollend clears this early when
  // supported, and the fallback timer avoids stranding programmaticScroll in older engines/tests.
  scrollGuardTimer = setTimeout(() => {
    programmaticScroll = false;
  }, reducedMotion() ? 150 : 800);
}

function applyActiveSentenceHighlight() {
  const pos = readerPosition(readerState);
  const nextIndex = pos && pos.sentenceIndex < sentenceNodes.length ? pos.sentenceIndex : -1;
  if (activeSentenceIndex >= 0 && sentenceNodes[activeSentenceIndex] && activeSentenceIndex !== nextIndex) {
    const prev = sentenceNodes[activeSentenceIndex];
    prev.classList.remove('is-active');
    prev.removeAttribute('aria-current');
  }
  activeSentenceIndex = nextIndex;
  if (activeSentenceIndex >= 0 && sentenceNodes[activeSentenceIndex]) {
    const current = sentenceNodes[activeSentenceIndex];
    current.classList.add('is-active');
    current.setAttribute('aria-current', 'true');
    scrollToSentence(activeSentenceIndex);
  }
  updateFollowControls();
}

function renderTranscript() {
  const hasState = statusBadgeFor(readerState).active;
  const activeTranscript = transcriptMatchesState(transcript, readerState) && isValidTranscript(transcript)
    ? transcript
    : null;

  const emptyEl = $('#sp-transcript-empty');
  const loadingEl = $('#sp-transcript-loading');
  const barEl = $('#sp-transcript-bar');
  const scrollEl = $('#sp-transcript-scroll');
  const truncatedEl = $('#sp-truncated-note');
  const contentEl = $('#sp-transcript-content');

  if (!activeTranscript) {
    renderedTranscriptKey = '';
    sentenceNodes = [];
    activeSentenceIndex = -1;
    lastScrolledIndex = -1;
    pausedByScroll = false;
    contentEl.replaceChildren();
    barEl.hidden = true;
    scrollEl.hidden = true;
    truncatedEl.hidden = true;
    emptyEl.hidden = hasState;
    loadingEl.hidden = !hasState;
    return;
  }

  emptyEl.hidden = true;
  loadingEl.hidden = true;
  barEl.hidden = false;
  scrollEl.hidden = false;

  if (activeTranscript.truncated) {
    truncatedEl.hidden = false;
    truncatedEl.textContent = `Showing the first ${activeTranscript.sentences.length.toLocaleString()} sentences of this long document.`;
  } else {
    truncatedEl.hidden = true;
    truncatedEl.textContent = '';
  }

  const sig = transcriptSignature(activeTranscript);
  if (sig !== renderedTranscriptKey) {
    renderedTranscriptKey = sig;
    sentenceNodes = new Array(activeTranscript.sentences.length);
    activeSentenceIndex = -1;
    lastScrolledIndex = -1;
    pausedByScroll = false;

    const groups = groupSentencesByParagraph(activeTranscript);
    const fragment = document.createDocumentFragment();
    for (const group of groups) {
      const p = document.createElement('p');
      p.className = 'sp-paragraph';
      p.dataset.paragraph = String(group.paragraphIndex);
      p.dir = 'auto';
      group.sentences.forEach((sentence, offset) => {
        if (offset > 0) p.append(document.createTextNode(' '));
        const span = document.createElement('span');
        span.className = 'sp-sentence';
        span.setAttribute('role', 'button');
        span.tabIndex = 0;
        span.dataset.sentence = String(sentence.index);
        span.dataset.paragraph = String(sentence.paragraphIndex);
        // Strict XSS safety: always assign via textContent, never innerHTML.
        span.textContent = sentence.text;
        sentenceNodes[sentence.index] = span;
        p.append(span);
      });
      fragment.append(p);
    }
    contentEl.replaceChildren(fragment);
  }

  applyActiveSentenceHighlight();
}

function handleSentenceActivate(target) {
  const el = target?.closest?.('.sp-sentence');
  if (!el) return;
  const sentenceIndex = Number(el.dataset.sentence);
  if (!Number.isInteger(sentenceIndex) || sentenceIndex < 0) return;
  pausedByScroll = false;
  sendControl({ action: 'seek-sentence', sentenceIndex });
}

function handleManualScrollAway() {
  if (programmaticScroll || !followEnabled || activeSentenceIndex < 0) return;
  if (!pausedByScroll) {
    pausedByScroll = true;
    updateFollowControls();
  }
}

function handleUserScrollIntent() {
  programmaticScroll = false;
  clearTimeout(scrollGuardTimer);
  handleManualScrollAway();
}

// --- Continue Listening (Recent) ----------------------------------------------------------------

function renderRecent() {
  const list = $('#sp-recent-list');
  const empty = $('#sp-recent-empty');
  const focused = document.activeElement?.closest?.('.sp-recent-item');
  const keepKey = focused && list.contains(focused) ? focused.dataset.key : null;
  const keepIndex = focused && list.contains(focused) ? [...list.children].indexOf(focused) : -1;

  empty.hidden = recentItems.length > 0;
  const fragment = document.createDocumentFragment();
  const now = Date.now();

  for (const item of recentItems) {
    const li = document.createElement('li');
    li.className = 'sp-recent-item';
    li.dataset.key = item.key;

    const titleText = displayTitle(item);
    const resumeUrl = safeResumeUrl(item.url);

    const head = document.createElement('div');
    head.className = 'sp-recent-head';
    const title = document.createElement('span');
    title.className = 'sp-recent-title';
    title.dir = 'auto';
    title.textContent = titleText;
    if (resumeUrl) title.title = resumeUrl;
    head.append(title);
    li.append(head);

    const metaParts = [];
    const host = displayHost(resumeUrl);
    if (host) metaParts.push(host);
    const rel = formatRelativeTime(item.updatedAt, now);
    if (rel) metaParts.push(rel);
    if (metaParts.length) {
      const meta = document.createElement('div');
      meta.className = 'sp-recent-meta';
      meta.textContent = metaParts.join(' · ');
      li.append(meta);
    }

    const progress = formatProgress(item.sentenceIndex, item.sentenceCount);
    const progWrap = document.createElement('div');
    progWrap.className = 'sp-recent-progress';
    if (progress.percent !== null) {
      const track = document.createElement('div');
      track.className = 'sp-progress-track';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `Progress for ${titleText}`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(progress.percent));
      const fill = document.createElement('div');
      fill.className = 'sp-progress-fill';
      fill.style.width = `${progress.percent}%`;
      track.append(fill);
      progWrap.append(track);
    }
    const progLabel = document.createElement('span');
    progLabel.className = 'sp-progress-label';
    progLabel.textContent = progress.label;
    progWrap.append(progLabel);
    li.append(progWrap);

    const actions = document.createElement('div');
    actions.className = 'sp-recent-actions';

    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'btn small primary';
    resumeBtn.dataset.action = 'resume';
    resumeBtn.textContent = 'Resume';
    resumeBtn.setAttribute('aria-label', `Resume: ${titleText}`);
    if (!resumeUrl) {
      resumeBtn.disabled = true;
      resumeBtn.title = 'Open this book or page directly to resume.';
    }

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn small ghost sp-recent-remove';
    removeBtn.dataset.action = 'remove';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove: ${titleText}`);

    actions.append(resumeBtn, removeBtn);
    li.append(actions);
    fragment.append(li);
  }

  list.replaceChildren(fragment);

  if (keepKey) {
    const rows = [...list.children];
    const row = rows.find((el) => el.dataset.key === keepKey) ?? rows[Math.min(keepIndex, rows.length - 1)];
    row?.querySelector('button:not(:disabled)')?.focus();
  }
}

async function refreshRecent() {
  try {
    recentItems = await listRecentPositions(12);
  } catch {
    recentItems = [];
  }
  renderRecent();
}

async function resumeRecentItem(item) {
  setFeedback('');
  const url = safeResumeUrl(item?.url);
  if (!url) {
    setFeedback('This item has no resumable web address.', true);
    return;
  }
  try {
    // Without the broad "tabs" permission, tabs.query({}) omits .url on non-granted tabs.
    // Check the active reading tab via its session transcript first before querying open tabs.
    const activeTranscript = transcriptMatchesState(transcript, readerState) ? transcript : null;
    if (readerState?.tabId != null && activeTranscript?.url && findMatchingTab([{ id: readerState.tabId, url: activeTranscript.url }], url)) {
      const updated = await chrome.tabs.update(readerState.tabId, { active: true }).catch(() => null);
      if (updated) {
        if (updated.windowId != null) await chrome.windows?.update?.(updated.windowId, { focused: true }).catch(() => {});
        return;
      }
    }
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const match = findMatchingTab(tabs, url);
    if (match) {
      const updated = await chrome.tabs.update(match.id, { active: true });
      const winId = updated?.windowId ?? match.windowId;
      if (winId != null) await chrome.windows?.update?.(winId, { focused: true }).catch(() => {});
    } else {
      await chrome.tabs.create({ url, active: true });
    }
  } catch (error) {
    setFeedback(error?.message || "Tellry couldn't open that page.", true);
  }
}

// --- Tabs ---------------------------------------------------------------------------------------

function selectTab(tabName, { focus = false } = {}) {
  if (!SIDEPANEL_TABS.includes(tabName)) return;
  activeTabName = tabName;
  for (const name of SIDEPANEL_TABS) {
    const tab = $(`#tab-${name}`);
    const panel = $(`#panel-${name}`);
    const selected = name === tabName;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
    if (selected && focus) tab.focus();
  }
}

function updateQueueBadge(view) {
  const badge = $('#sp-queue-badge');
  if (!badge || !Array.isArray(view?.items)) return;
  const remaining = view.items.filter((item) => item.status === 'queued' || view.current?.id === item.id).length;
  badge.hidden = remaining === 0;
  badge.textContent = remaining > 0 ? String(remaining) : '';
}

// --- Actions ------------------------------------------------------------------------------------

async function readActiveTab() {
  setFeedback('');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!(canReadTab(tab) || await isReaderTab(tab))) {
    setFeedback("Chrome doesn't let extensions read this page. Open an ordinary web page or Google Doc and try again.", true);
    return;
  }
  const reply = await chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab.id, mode: 'toggle' }).catch((error) => ({ error: error.message }));
  if (reply?.error) {
    if (/cannot access a |extensions gallery|cannot be scripted/i.test(reply.error)) {
      setFeedback("Chrome doesn't let extensions read this page. Open an ordinary web page and try again.", true);
    } else if (/cannot access|permission|host/i.test(reply.error)) {
      setFeedback("Click Tellry's toolbar icon once to read this tab.", true);
    } else {
      setFeedback(reply.error, true);
    }
  }
}

async function addCurrentTabToQueue() {
  setFeedback('');
  const queueMessage = $('#panel-queue .queue-message');
  const showQueueMsg = (text, isError = false) => {
    if (queueMessage) {
      queueMessage.textContent = text;
      queueMessage.classList.toggle('error', isError);
    } else {
      setFeedback(text, isError);
    }
  };
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab) return showQueueMsg(ADD_PROBLEMS['not-found'], true);
  const result = await chrome.runtime.sendMessage({ type: 'queue', action: 'add', tabId: tab.id }).catch((error) => ({ error: error.message }));
  if (result?.ok) showQueueMsg('Added current tab to the reading queue.');
  else showQueueMsg(ADD_PROBLEMS[result?.code] ?? result?.error ?? "Tellry couldn't add this tab.", true);
}

// --- Init ---------------------------------------------------------------------------------------

async function init() {
  $('#sp-settings').innerHTML = icon('gear');
  $('#sp-jump-tab').innerHTML = `${icon('external')} <span>Jump to tab</span>`;
  $('#sp-prev').innerHTML = icon('prev');
  $('#sp-toggle').innerHTML = icon('pause');
  $('#sp-next').innerHTML = icon('next');
  $('#sp-stop').innerHTML = icon('stop');
  $('#tab-icon-transcript').innerHTML = icon('transcript');
  $('#tab-icon-queue').innerHTML = icon('queue');
  $('#tab-icon-recent').innerHTML = icon('history');

  // Header & Now Playing listeners
  $('#sp-settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#sp-toggle').addEventListener('click', () => sendControl({ action: 'toggle' }));
  $('#sp-prev').addEventListener('click', () => sendControl({ action: 'prev' }));
  $('#sp-next').addEventListener('click', () => sendControl({ action: 'next' }));
  $('#sp-stop').addEventListener('click', () => sendControl({ action: 'stop' }));
  $('#sp-slower').addEventListener('click', () => adjustRate(-0.1));
  $('#sp-faster').addEventListener('click', () => adjustRate(0.1));
  $('#sp-jump-tab').addEventListener('click', async () => {
    if (readerState?.tabId == null) return;
    const tab = await chrome.tabs.update(readerState.tabId, { active: true }).catch(() => null);
    if (tab?.windowId != null) await chrome.windows?.update?.(tab.windowId, { focused: true }).catch(() => {});
  });
  $('#sp-read-active').addEventListener('click', readActiveTab);

  // Tab navigation (click + accessible keyboard arrow support)
  const tablist = $('#sp-tablist');
  tablist.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (tab?.dataset.tab) selectTab(tab.dataset.tab);
  });
  tablist.addEventListener('keydown', (event) => {
    const next = nextTabId(activeTabName, event.key);
    if (!next) return;
    event.preventDefault();
    selectTab(next, { focus: true });
  });

  // Transcript interactions: click + Enter/Space to seek, Follow toggle, manual scroll detection
  const contentEl = $('#sp-transcript-content');
  contentEl.addEventListener('click', (event) => handleSentenceActivate(event.target));
  contentEl.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const sentence = event.target?.closest?.('.sp-sentence');
    if (!sentence) return;
    event.preventDefault();
    handleSentenceActivate(sentence);
  });

  const scrollEl = $('#sp-transcript-scroll');
  scrollEl.addEventListener('wheel', handleUserScrollIntent, { passive: true });
  scrollEl.addEventListener('touchmove', handleUserScrollIntent, { passive: true });
  scrollEl.addEventListener('pointerdown', handleUserScrollIntent, { passive: true });
  scrollEl.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
      handleUserScrollIntent();
    }
  }, { passive: true });
  scrollEl.addEventListener('scrollend', () => {
    programmaticScroll = false;
    clearTimeout(scrollGuardTimer);
  }, { passive: true });
  scrollEl.addEventListener('scroll', handleManualScrollAway, { passive: true });

  $('#sp-follow-toggle').addEventListener('click', () => {
    followEnabled = !followEnabled;
    if (followEnabled) {
      pausedByScroll = false;
      scrollToSentence(activeSentenceIndex, { force: true });
    }
    updateFollowControls();
  });

  $('#sp-back-current').addEventListener('click', () => {
    followEnabled = true;
    pausedByScroll = false;
    updateFollowControls();
    scrollToSentence(activeSentenceIndex, { force: true });
  });

  // Queue tab: reuse queue-ui.js + Add current tab button
  $('#sp-queue-add-tab').addEventListener('click', addCurrentTabToQueue);
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'queue-changed' && message.queue) updateQueueBadge(message.queue);
  });

  // Recent tab actions
  $('#sp-recent-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    const row = button?.closest('.sp-recent-item');
    if (!button || !row) return;
    const key = row.dataset.key;
    const item = recentItems.find((entry) => entry.key === key);
    if (button.dataset.action === 'resume' && item) {
      await resumeRecentItem(item);
    } else if (button.dataset.action === 'remove') {
      await removePosition(key);
      await refreshRecent();
    }
  });

  // Live storage updates (subscribed before initial reads so newer events are never overwritten).
  let stateChanged = false;
  let transcriptChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session') {
      let needsRender = false;
      if (READER_STATE_KEY in changes) {
        stateChanged = true;
        readerState = changes[READER_STATE_KEY].newValue ?? null;
        needsRender = true;
      }
      if (READER_TRANSCRIPT_KEY in changes) {
        transcriptChanged = true;
        transcript = changes[READER_TRANSCRIPT_KEY].newValue ?? null;
        needsRender = true;
      }
      if (needsRender) {
        currentRate = effectiveRateForReading();
        renderRate();
        renderHeaderAndNow();
        renderTranscript();
      }
    } else if (area === 'local') {
      if ('settings' in changes) {
        getSettings().then((s) => {
          latestSettings = s;
          currentRate = effectiveRateForReading();
          renderRate();
        }, () => {});
      }
      if (POSITIONS_KEY in changes) {
        refreshRecent();
      }
    }
  });

  // Initial reads in parallel.
  const [settings, session] = await Promise.all([
    getSettings().catch(() => ({ rate: 1 })),
    chrome.storage.session.get([READER_STATE_KEY, READER_TRANSCRIPT_KEY]).catch(() => ({})),
  ]);
  latestSettings = settings;
  if (!stateChanged) readerState = session?.[READER_STATE_KEY] ?? null;
  if (!transcriptChanged) transcript = session?.[READER_TRANSCRIPT_KEY] ?? null;
  currentRate = effectiveRateForReading();
  renderRate();
  renderHeaderAndNow();
  renderTranscript();

  await Promise.all([
    setUpQueue($('#panel-queue'), { mode: 'page' }).catch(() => {}),
    chrome.runtime.sendMessage({ type: 'queue', action: 'get' }).then(updateQueueBadge, () => {}),
    refreshRecent(),
  ]);
}

init();
