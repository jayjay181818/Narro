import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  savePosition,
  loadPosition,
  listRecentPositions,
  removePosition,
  POSITIONS_KEY,
} from '../src/positions.js';
import {
  SIDEPANEL_TABS,
  nextTabId,
  statusBadgeFor,
  transcriptMatchesState,
  counterText,
  shouldAutoScroll,
  safeResumeUrl,
  normalizeUrlForMatch,
  findMatchingTab,
  displayTitle,
  displayHost,
  formatProgress,
  formatRelativeTime,
} from '../src/sidepanel-state.js';
import { READER_TRANSCRIPT_KEY } from '../src/transcript-store.js';
import { accentCss, logoSvg } from '../src/accent-colours.js';
import { browserProfile, openPage, wait, until } from './page-fixture.js';

// Built once up front before registering tests so page-fixture.js's `after()` hook runs after all tests.
const sidepanelScript = (await build({
  entryPoints: [fileURLToPath(new URL('../src/sidepanel.js', import.meta.url))],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome116',
})).outputFiles[0].text;
const sidepanelHtml = readFileSync(new URL('../src/sidepanel.html', import.meta.url), 'utf8');

// --- Enriched positions.js helpers --------------------------------------------------------------

const memoryStorage = (initial = {}) => {
  const store = structuredClone(initial);
  return {
    store,
    get: async (key) => ({ [key]: store[key] }),
    set: async (values) => Object.assign(store, structuredClone(values)),
  };
};

test('positions: enriched metadata is optional, backwards-compatible, listable and removable', async () => {
  const storage = memoryStorage();
  const sentences = [{ text: 'First line.' }, { text: 'Second line.' }, { text: 'Third line.' }, { text: 'Fourth line.' }];

  // Legacy 4-argument save stores no text
  await savePosition(storage, 'https://example.com/legacy', sentences, 1);
  assert.equal(JSON.stringify(storage.store).includes('Second'), false);

  // Enriched save stores metadata for Continue Listening
  await savePosition(storage, 'gdoc:123:t.0', sentences, 2, {
    title: 'Project Roadmap',
    url: 'https://docs.google.com/document/d/12345678901234567890/edit?tab=t.0',
    sentenceIndex: 2,
    sentenceCount: 4,
    preview: 'Third line.',
    updatedAt: 5000,
  });
  await savePosition(storage, 'https://example.com/newer', sentences, 0, {
    title: 'Newer Article',
    url: 'https://example.com/newer',
    sentenceIndex: 0,
    sentenceCount: 10,
    preview: 'Opening line.',
    updatedAt: 9000,
  });

  // Backwards-compatible loadPosition still works, and body text preview is never persisted to disk
  const loaded = await loadPosition(storage, 'gdoc:123:t.0');
  assert.equal(loaded.index, 2);
  assert.equal(loaded.title, 'Project Roadmap');
  assert.equal(loaded.sentenceCount, 4);
  assert.equal(loaded.preview, undefined, 'page body text is never stored in positions');
  assert.equal(JSON.stringify(storage.store).includes('Third line'), false);

  // listRecentPositions orders newest first, handles legacy entries, and respects limit
  const recent = await listRecentPositions(storage, 12);
  assert.equal(recent.length, 3);
  assert.equal(recent[0].key, 'https://example.com/legacy', 'legacy Date.now() is newest');
  assert.equal(recent[0].url, 'https://example.com/legacy');
  assert.equal(recent[0].progress, null);

  assert.equal(recent[1].key, 'https://example.com/newer');
  assert.equal(recent[1].progress, 10);
  assert.equal(recent[2].key, 'gdoc:123:t.0');
  assert.equal(recent[2].progress, 75);
  assert.equal(recent[2].title, 'Project Roadmap');

  const topTwo = await listRecentPositions(storage, 2);
  assert.equal(topTwo.length, 2);

  // Polymorphic call without explicit storage uses globalThis.chrome.storage.local
  const prevChrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: storage } };
  try {
    const viaGlobal = await listRecentPositions(2);
    assert.equal(viaGlobal.length, 2);
    assert.equal(await removePosition('gdoc:123:t.0'), true);
    assert.equal(await removePosition('gdoc:123:t.0'), false);
    assert.equal((await listRecentPositions(12)).length, 2);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

// --- Pure sidepanel-state.js helpers ------------------------------------------------------------

test('sidepanel-state: tab navigation, status badges, URL safety, tab matching and formatting', () => {
  assert.deepEqual(SIDEPANEL_TABS, ['transcript', 'queue', 'recent']);
  assert.equal(nextTabId('transcript', 'ArrowRight'), 'queue');
  assert.equal(nextTabId('recent', 'ArrowRight'), 'transcript');
  assert.equal(nextTabId('transcript', 'ArrowLeft'), 'recent');
  assert.equal(nextTabId('queue', 'Home'), 'transcript');
  assert.equal(nextTabId('transcript', 'End'), 'recent');
  assert.equal(nextTabId('transcript', 'Enter'), null);

  assert.deepEqual(statusBadgeFor(null), { status: 'idle', label: 'Idle', active: false });
  assert.deepEqual(statusBadgeFor({ status: 'playing' }), { status: 'playing', label: 'Reading', active: true });
  assert.deepEqual(statusBadgeFor({ status: 'paused' }), { status: 'paused', label: 'Paused', active: true });
  assert.deepEqual(statusBadgeFor({ status: 'loading' }), { status: 'loading', label: 'Starting…', active: true });

  assert.equal(transcriptMatchesState({ tabId: 5 }, { tabId: 5 }), true);
  assert.equal(transcriptMatchesState({ tabId: 5 }, { tabId: 6 }), false);
  assert.equal(counterText({ sentenceIndex: 3, sentenceCount: 20, paragraphIndex: 1, paragraphCount: 5 }), 'Sentence 4 of 20 · Paragraph 2 of 5');
  assert.equal(counterText({ status: 'loading' }), '');

  assert.equal(shouldAutoScroll({ follow: true, pausedByScroll: false, activeSentenceIndex: 2, lastScrolledIndex: 1 }), true);
  assert.equal(shouldAutoScroll({ follow: true, pausedByScroll: true, activeSentenceIndex: 2, lastScrolledIndex: 1 }), false);
  assert.equal(shouldAutoScroll({ follow: false, pausedByScroll: false, activeSentenceIndex: 2, lastScrolledIndex: 1 }), false);
  assert.equal(shouldAutoScroll({ follow: true, pausedByScroll: false, activeSentenceIndex: 2, lastScrolledIndex: 2 }), false);

  // Strict URL validation prevents XSS / unsafe protocol schemes
  assert.equal(safeResumeUrl('https://example.com/a?x=1'), 'https://example.com/a?x=1');
  assert.equal(safeResumeUrl('http://localhost:3000/page'), 'http://localhost:3000/page');
  for (const unsafe of ['javascript:alert(1)', 'data:text/html,<script>', 'chrome://settings', 'file:///etc/passwd', '', null]) {
    assert.equal(safeResumeUrl(unsafe), null, String(unsafe));
  }

  assert.equal(normalizeUrlForMatch('https://example.com/a#sec1'), 'https://example.com/a');

  const docId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz';
  const tabs = [
    { id: 1, windowId: 10, url: 'https://example.com/story#top' },
    { id: 2, windowId: 10, url: `https://docs.google.com/document/d/${docId}/view?tab=t.0` },
  ];
  assert.equal(findMatchingTab(tabs, 'https://example.com/story#bottom')?.id, 1);
  assert.equal(findMatchingTab(tabs, `https://docs.google.com/document/d/${docId}/edit?tab=t.0`)?.id, 2);
  assert.equal(findMatchingTab(tabs, 'https://other.example/new'), null);

  assert.equal(displayTitle({ title: 'My Doc', url: 'https://example.com' }), 'My Doc');
  assert.equal(displayTitle({ title: '', url: 'https://example.com/hello%20world' }), 'example.com/hello world');
  assert.equal(displayTitle({ title: '', url: '' }), 'Untitled page');
  assert.equal(displayHost('https://docs.google.com/document/d/123'), 'docs.google.com');

  assert.deepEqual(formatProgress(3, 10), { percent: 40, label: '40% · 4 / 10' });
  assert.deepEqual(formatProgress(4, null), { percent: null, label: 'Sentence 5' });

  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  assert.equal(formatRelativeTime(now - 20_000, now), 'Just now');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago');
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), '2d ago');
  assert.equal(formatRelativeTime(Date.UTC(2026, 10, 15, 12, 0, 0), now), 'Nov 15');
});

// --- Full Side Panel UI harness in JSDOM --------------------------------------------------------

async function openSidePanel({
  profile = null,
  settings = { engine: 'kokoro', rate: 1.2 },
  readerState = null,
  transcript = null,
  positions = null,
  activeTab = { id: 7, windowId: 1, url: 'https://example.com/story', title: 'Story' },
  openTabs = null,
  queueView = { active: false, current: null, items: [] },
  reply = null,
} = {}) {
  profile ??= await browserProfile({ settings, readerState });
  if (transcript) profile.session.data.set(READER_TRANSCRIPT_KEY, structuredClone(transcript));
  if (positions) profile.local.data.set(POSITIONS_KEY, structuredClone(positions));

  const dom = new JSDOM(sidepanelHtml, { url: 'chrome-extension://narro/sidepanel.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const record = {
    messages: [],
    openedOptions: 0,
    tabsCreated: [],
    tabsUpdated: [],
    windowsUpdated: [],
    scrolledIntoView: [],
    listeners: new Set(),
  };

  window.structuredClone = structuredClone;
  Object.defineProperty(window, 'crypto', { value: globalThis.crypto, configurable: true });
  Object.defineProperty(window.navigator, 'locks', { value: profile.locks, configurable: true });
  window.indexedDB = profile.idb;
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(options) {
    record.scrolledIntoView.push({ sentence: this.dataset?.sentence ?? null, options });
  };
  const tabsList = openTabs ?? (activeTab ? [activeTab] : []);
  window.chrome = {
    storage: { local: profile.local, session: profile.session, sync: profile.sync, onChanged: profile.onChanged },
    runtime: {
      id: 'narro',
      getURL: (path) => `chrome-extension://narro/${path}`,
      openOptionsPage: () => { record.openedOptions += 1; },
      onMessage: { addListener: (fn) => record.listeners.add(fn), removeListener: (fn) => record.listeners.delete(fn) },
      sendMessage: async (msg) => {
        record.messages.push(structuredClone(msg));
        if (reply) {
          const custom = await reply(msg);
          if (custom !== undefined) return custom;
        }
        if (msg.type === 'queue' && msg.action === 'get') return structuredClone(queueView);
        if (msg.type === 'queue' && msg.action === 'origins') return { origins: [] };
        return { ok: true };
      },
    },
    tabs: {
      query: async (q) => {
        if (q?.active) return activeTab ? [activeTab] : [];
        return tabsList;
      },
      create: async (props) => { record.tabsCreated.push(structuredClone(props)); return { id: 99, ...props }; },
      update: async (id, props) => {
        record.tabsUpdated.push([id, structuredClone(props)]);
        const found = tabsList.find((t) => t.id === id);
        return { id, windowId: found?.windowId ?? 1 };
      },
    },
    windows: {
      update: async (id, props) => { record.windowsUpdated.push([id, structuredClone(props)]); },
    },
    permissions: { request: async () => true },
  };

  window.eval(sidepanelScript);
  const { document } = window;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const press = (key, target = document.activeElement) => target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await until(() => $('#sp-rate').textContent !== '' && $('#sp-settings').innerHTML !== '', 'side panel to initialize');
  await wait(20);
  return { window, document, $, $$, press, profile, record, close: () => window.close() };
}

test('side panel empty state guides the user and Read active tab starts reading', async () => {
  const sp = await openSidePanel();
  try {
    assert.equal(sp.$('#sp-status-pill').dataset.status, 'idle');
    assert.equal(sp.$('#sp-status-text').textContent, 'Idle');
    assert.equal(sp.$('#sp-now').hidden, true);
    assert.equal(sp.$('#sp-transcript-empty').hidden, false);
    assert.equal(sp.$('#sp-transcript-scroll').hidden, true);

    sp.$('#sp-read-active').click();
    await wait();
    assert.deepEqual(sp.record.messages.filter((m) => m.type === 'start-reading'), [{ type: 'start-reading', tabId: 7, mode: 'toggle' }]);

    sp.$('#sp-settings').click();
    assert.equal(sp.record.openedOptions, 1);
  } finally {
    sp.close();
  }

  // Restricted chrome:// page shows friendly feedback instead of sending start-reading
  const blocked = await openSidePanel({ activeTab: { id: 3, windowId: 1, url: 'chrome://settings/' } });
  try {
    blocked.$('#sp-read-active').click();
    await wait();
    assert.equal(blocked.record.messages.filter((m) => m.type === 'start-reading').length, 0);
    assert.match(blocked.$('#sp-feedback').textContent, /Chrome doesn't let extensions read this page/);
  } finally {
    blocked.close();
  }
});

test('side panel live transcript renders Google Docs safely (XSS-proof), highlights active sentence, and jumps on click/Enter/Space', async () => {
  const xss = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>Safe text.';
  const transcript = {
    tabId: 15,
    url: 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyz/edit',
    title: '<b>Roadmap</b>',
    source: 'google-docs',
    sentences: [
      { text: xss, paragraphIndex: 0 },
      { text: 'Second sentence in first paragraph.', paragraphIndex: 0 },
      { text: 'Second paragraph sentence.', paragraphIndex: 1 },
    ],
    totalSentences: 3,
    truncated: false,
    updatedAt: 1000,
  };
  const readerState = {
    tabId: 15,
    status: 'paused',
    title: '<b>Roadmap</b>',
    sentenceIndex: 0,
    sentenceCount: 3,
    paragraphIndex: 0,
    paragraphCount: 2,
  };
  const sp = await openSidePanel({ readerState, transcript, settings: { engine: 'kokoro', rate: 1.0 } });
  try {
    assert.equal(sp.$('#sp-now').hidden, false);
    assert.equal(sp.$('#sp-status-text').textContent, 'Paused');
    assert.equal(sp.$('#sp-source-badge').textContent, 'Google Docs');
    assert.equal(sp.$('#sp-now-title').textContent, '<b>Roadmap</b>');
    assert.equal(sp.$('#sp-now-title').querySelector('b'), null, 'title uses textContent');
    assert.equal(sp.$('#sp-counter').textContent, 'Sentence 1 of 3 · Paragraph 1 of 2');

    // Paragraphs and sentences rendered via textContent (strict XSS safety)
    const paragraphs = sp.$$('.sp-paragraph');
    assert.equal(paragraphs.length, 2);
    const sentences = sp.$$('.sp-sentence');
    assert.equal(sentences.length, 3);
    assert.equal(sentences[0].textContent, xss);
    assert.equal(sp.$('#sp-transcript-content').querySelector('img, script'), null, 'zero injected HTML elements');
    assert.equal(sp.window.__xss, undefined);

    // Active sentence marked aria-current="true"
    assert.equal(sentences[0].getAttribute('aria-current'), 'true');
    assert.equal(sentences[1].getAttribute('aria-current'), null);

    // Clicking a sentence while paused sends seek-sentence
    sentences[2].click();
    await wait();
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'remote-control').at(-1),
      { type: 'remote-control', action: 'seek-sentence', sentenceIndex: 2 },
    );

    // Keyboard Enter and Space also seek
    sentences[1].focus();
    sp.press('Enter', sentences[1]);
    await wait();
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'remote-control').at(-1),
      { type: 'remote-control', action: 'seek-sentence', sentenceIndex: 1 },
    );
    sp.press(' ', sentences[0]);
    await wait();
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'remote-control').at(-1),
      { type: 'remote-control', action: 'seek-sentence', sentenceIndex: 0 },
    );

    // Transport buttons & Jump to tab & Speed controls
    sp.$('#sp-toggle').click();
    sp.$('#sp-next').click();
    sp.$('#sp-stop').click();
    await wait();
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'remote-control').slice(-3).map((m) => m.action),
      ['toggle', 'next', 'stop'],
    );

    sp.$('#sp-jump-tab').click();
    await wait();
    assert.deepEqual(sp.record.tabsUpdated.at(-1), [15, { active: true }]);
    assert.deepEqual(sp.record.windowsUpdated.at(-1), [1, { focused: true }]);

    sp.$('#sp-faster').click();
    await wait(50);
    assert.equal(sp.$('#sp-rate').textContent, '1.1×');
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'remote-control').at(-1),
      { type: 'remote-control', action: 'faster' },
      'speed controls while reading route through remote-control to honor per-site overrides',
    );
  } finally {
    sp.close();
  }
});

test('side panel follow-scroll pauses on manual scroll away and resumes via Back to current sentence', async () => {
  const transcript = {
    tabId: 15,
    url: 'https://example.com/long',
    title: 'Long Doc',
    source: 'page',
    sentences: [
      { text: 'One.', paragraphIndex: 0 },
      { text: 'Two.', paragraphIndex: 0 },
      { text: 'Three.', paragraphIndex: 1 },
    ],
    totalSentences: 2500,
    truncated: true,
    updatedAt: 2000,
  };
  const readerState = {
    tabId: 15,
    status: 'playing',
    title: 'Long Doc',
    sentenceIndex: 0,
    sentenceCount: 3,
    paragraphIndex: 0,
    paragraphCount: 2,
  };
  const sp = await openSidePanel({ readerState, transcript });
  try {
    assert.equal(sp.$('#sp-truncated-note').hidden, false, 'shows truncation notice');
    assert.equal(sp.$('#sp-follow-toggle').getAttribute('aria-pressed'), 'true');
    assert.equal(sp.$('#sp-back-current').hidden, true);
    assert.equal(sp.record.scrolledIntoView.at(-1).sentence, '0');

    // Let initial programmatic scroll guard settle, then simulate manual wheel scroll away
    await wait(180);
    sp.$('#sp-transcript-scroll').dispatchEvent(new sp.window.Event('wheel'));
    assert.equal(sp.$('#sp-back-current').hidden, false, 'offers Back to current sentence');

    // Advancing to sentence 1 does NOT auto-scroll while paused by user scroll
    const scrollsBefore = sp.record.scrolledIntoView.length;
    await sp.profile.session.set({ readerState: { ...readerState, sentenceIndex: 1 } });
    await wait();
    assert.equal(sp.record.scrolledIntoView.length, scrollsBefore, 'does not hijack user scroll');
    assert.equal(sp.$$('.sp-sentence')[1].getAttribute('aria-current'), 'true');

    // Clicking Back to current sentence resumes follow and scrolls to sentence 1
    sp.$('#sp-back-current').click();
    assert.equal(sp.$('#sp-back-current').hidden, true);
    assert.equal(sp.record.scrolledIntoView.at(-1).sentence, '1');

    // Toggling Follow off disables auto-scroll; toggling Follow back on re-syncs
    sp.$('#sp-follow-toggle').click();
    assert.equal(sp.$('#sp-follow-toggle').getAttribute('aria-pressed'), 'false');
    assert.equal(sp.$('#sp-back-current').hidden, false);
    const scrollsWhileOff = sp.record.scrolledIntoView.length;
    await sp.profile.session.set({ readerState: { ...readerState, sentenceIndex: 2 } });
    await wait();
    assert.equal(sp.record.scrolledIntoView.length, scrollsWhileOff);
    sp.$('#sp-follow-toggle').click();
    assert.equal(sp.$('#sp-follow-toggle').getAttribute('aria-pressed'), 'true');
    assert.equal(sp.record.scrolledIntoView.at(-1).sentence, '2');

    // Clearing readerState returns to empty state cleanly
    await sp.profile.session.remove(['readerState', READER_TRANSCRIPT_KEY]);
    await wait();
    assert.equal(sp.$('#sp-transcript-empty').hidden, false);
    assert.equal(sp.$('#sp-now').hidden, true);
  } finally {
    sp.close();
  }
});

test('side panel tabs support keyboard arrows, Queue embeds queue controls, and Recent resumes/removes positions', async () => {
  const now = Date.now();
  const positions = {
    'https://example.com/open-article': {
      sentence: 'fp1',
      index: 3,
      time: now - 120_000,
      updatedAt: now - 120_000,
      title: '<b>Already Open Article</b>',
      url: 'https://example.com/open-article',
      sentenceIndex: 3,
      sentenceCount: 10,
    },
    'https://example.com/closed-article': {
      sentence: 'fp2',
      index: 1,
      time: now - 600_000,
      updatedAt: now - 600_000,
      title: 'Closed Article',
      url: 'https://example.com/closed-article',
      sentenceIndex: 1,
      sentenceCount: 4,
      preview: 'Second preview.',
    },
  };
  const queueView = {
    active: false,
    current: null,
    items: [
      { id: 'q1', url: 'https://news.example/one', title: 'Queued Story', status: 'queued', addedAt: 1 },
    ],
  };
  const sp = await openSidePanel({
    positions,
    queueView,
    activeTab: { id: 7, windowId: 1, url: 'https://example.com/current', title: 'Current' },
    openTabs: [
      { id: 7, windowId: 1, url: 'https://example.com/current', title: 'Current' },
      { id: 22, windowId: 3, url: 'https://example.com/open-article#section', title: 'Already Open Article' },
    ],
  });
  try {
    // Accessible tablist navigation with arrow keys
    const tabs = sp.$$('#sp-tablist [role="tab"]');
    assert.equal(tabs.length, 3);
    tabs[0].focus();
    sp.press('ArrowRight', tabs[0]);
    assert.equal(sp.document.activeElement, tabs[1]);
    assert.equal(sp.$('#panel-queue').hidden, false);
    assert.equal(sp.$('#panel-transcript').hidden, true);
    assert.equal(sp.$('#sp-queue-badge').textContent, '1');

    // Queue panel renders items and Add current tab works
    assert.equal(sp.$('#panel-queue .queue-title').textContent, 'Queued Story');
    sp.$('#sp-queue-add-tab').click();
    await wait();
    assert.deepEqual(
      sp.record.messages.filter((m) => m.type === 'queue' && m.action === 'add').at(-1),
      { type: 'queue', action: 'add', tabId: 7 },
    );

    // Move to Recent tab via ArrowRight
    sp.press('ArrowRight', tabs[1]);
    assert.equal(sp.document.activeElement, tabs[2]);
    assert.equal(sp.$('#panel-recent').hidden, false);

    const rows = sp.$$('#sp-recent-list .sp-recent-item');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('.sp-recent-title').textContent, '<b>Already Open Article</b>');
    assert.equal(rows[0].querySelector('.sp-recent-title b'), null, 'title uses textContent');
    assert.equal(rows[0].querySelector('.sp-recent-preview'), null, 'no body text preview rendered');
    assert.equal(rows[0].querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '40');

    // Resume on an already-open tab focuses it instead of creating a duplicate
    rows[0].querySelector('button[data-action="resume"]').click();
    await wait();
    assert.deepEqual(sp.record.tabsUpdated.at(-1), [22, { active: true }]);
    assert.deepEqual(sp.record.windowsUpdated.at(-1), [3, { focused: true }]);
    assert.equal(sp.record.tabsCreated.length, 0);

    // Resume on a closed page opens a new tab
    rows[1].querySelector('button[data-action="resume"]').click();
    await wait();
    assert.deepEqual(sp.record.tabsCreated.at(-1), { url: 'https://example.com/closed-article', active: true });

    // Remove deletes the item from storage and updates UI
    rows[0].querySelector('button[data-action="remove"]').click();
    await wait(50);
    assert.equal(sp.$$('#sp-recent-list .sp-recent-item').length, 1);
    assert.equal(sp.$('#sp-recent-list .sp-recent-title').textContent, 'Closed Article');
  } finally {
    sp.close();
  }
});

test('side panel follows Tellry theme colour (accent.js)', async () => {
  const profile = await browserProfile({ settings: { engine: 'kokoro', display: { accent: 'purple' } } });
  const sp = await openSidePanel({ profile });
  try {
    assert.equal(sp.$('#tellry-accent').textContent, accentCss('purple'));
    assert.equal(sp.$('.wordmark img.logo').getAttribute('src'), `data:image/svg+xml,${encodeURIComponent(logoSvg('purple'))}`);
  } finally {
    sp.close();
  }
});

test('popup entry point opens side panel when supported and handles absence gracefully', async () => {
  // Without chrome.sidePanel: does not throw and shows friendly status
  const noApi = await openPage('popup.html', { tab: { id: 7, windowId: 5, url: 'https://example.com/a', title: 'A' } });
  await wait();
  assert.equal(noApi.$('#open-sidepanel').getAttribute('aria-label'), 'Open side panel');
  noApi.$('#open-sidepanel').click();
  await wait();
  assert.match(noApi.$('#status').textContent, /Side panel is not available/i);
  assert.equal(noApi.record.closed, 0);

  // With chrome.sidePanel.open: calls it with activeTab.windowId and closes popup
  const opened = [];
  const withApi = await openPage('popup.html', { tab: { id: 7, windowId: 5, url: 'https://example.com/a', title: 'A' } });
  withApi.window.chrome.sidePanel = { open: async (opts) => { opened.push(structuredClone(opts)); } };
  await wait();
  withApi.$('#open-sidepanel').click();
  await wait();
  assert.deepEqual(opened, [{ windowId: 5 }]);
  assert.equal(withApi.record.closed, 1);
});

test('side panel shows per-site override rate, focuses active reading tab on Resume without tabs.url, and guides activeTab clicks', async () => {
  const settings = {
    engine: 'kokoro',
    rate: 1.0,
    siteOverrides: [{ host: 'news.example.com', rate: 1.6 }],
  };
  const transcript = {
    tabId: 44,
    url: 'https://news.example.com/story',
    title: 'Breaking News',
    source: 'page',
    sentences: [{ text: 'Lead sentence.', paragraphIndex: 0 }],
    totalSentences: 1,
    truncated: false,
    updatedAt: 5000,
  };
  const readerState = {
    tabId: 44,
    status: 'playing',
    title: 'Breaking News',
    sentenceIndex: 0,
    sentenceCount: 1,
    paragraphIndex: 0,
    paragraphCount: 1,
  };
  const positions = {
    'https://news.example.com/story': {
      sentence: 'fp',
      index: 0,
      time: Date.now(),
      updatedAt: Date.now(),
      title: 'Breaking News',
      url: 'https://news.example.com/story',
      sentenceIndex: 0,
      sentenceCount: 1,
    },
  };
  const sp = await openSidePanel({
    settings,
    readerState,
    transcript,
    positions,
    // Simulate Chrome omitting `.url` on tabs without broad "tabs" permission.
    openTabs: [{ id: 44, windowId: 9 }],
    activeTab: { id: 90, windowId: 1 },
    reply: (msg) => {
      if (msg.type === 'start-reading') return { error: 'Cannot access contents of the page. Extension manifest must request permission to access the respective host.' };
      return { ok: true };
    },
  });
  try {
    assert.equal(sp.$('#sp-rate').textContent, '1.6×', 'displays per-site speed override for reading host');

    // Resume focuses the active reading tab via session transcript URL instead of creating a duplicate tab.
    sp.$('#tab-recent').click();
    sp.$('#sp-recent-list button[data-action="resume"]').click();
    await wait();
    assert.deepEqual(sp.record.tabsUpdated.at(-1), [44, { active: true }]);
    assert.equal(sp.record.tabsCreated.length, 0);

    // Clicking Read active tab without activeTab shows clear toolbar-icon guidance.
    sp.$('#sp-read-active').click();
    await wait();
    assert.match(sp.$('#sp-feedback').textContent, /Click Tellry's toolbar icon once to read this tab/i);
  } finally {
    sp.close();
  }
});
