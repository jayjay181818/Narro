// Pure state, formatting and tab-matching helpers for Tellry's Side Panel Listening Hub.
// No DOM, no chrome.* APIs, so every rule is testable on its own.

import { googleDocAt, sameDoc } from './google-docs.js';
import { readerPosition } from './reader-state.js';

export const SIDEPANEL_TABS = Object.freeze(['transcript', 'queue', 'recent']);

/**
 * Keyboard navigation for the horizontal tablist: ArrowLeft/ArrowRight wrap around,
 * Home/End jump to the ends. Returns the next tab id, or null if the key isn't handled.
 */
export function nextTabId(currentTab, key, tabs = SIDEPANEL_TABS) {
  if (!Array.isArray(tabs) || !tabs.length) return null;
  const idx = Math.max(0, tabs.indexOf(currentTab));
  if (key === 'ArrowRight') return tabs[(idx + 1) % tabs.length];
  if (key === 'ArrowLeft') return tabs[(idx - 1 + tabs.length) % tabs.length];
  if (key === 'Home') return tabs[0];
  if (key === 'End') return tabs[tabs.length - 1];
  return null;
}

/** Header status pill state derived from `readerState`. */
export function statusBadgeFor(readerState) {
  switch (readerState?.status) {
    case 'playing': return { status: 'playing', label: 'Reading', active: true };
    case 'loading': return { status: 'loading', label: 'Starting…', active: true };
    case 'paused': return { status: 'paused', label: 'Paused', active: true };
    default: return { status: 'idle', label: 'Idle', active: false };
  }
}

/** Whether `transcript` belongs to the tab currently reported by `readerState`. */
export function transcriptMatchesState(transcript, readerState) {
  return !!transcript && !!readerState && Number.isInteger(transcript.tabId) && transcript.tabId === readerState.tabId;
}

/** Counter text for the Now Playing bar, e.g. "Sentence 4 of 24 · Paragraph 2 of 6". */
export function counterText(readerState) {
  const pos = readerPosition(readerState);
  if (!pos) return '';
  return `Sentence ${pos.sentenceIndex + 1} of ${pos.sentenceCount} · Paragraph ${pos.paragraphIndex + 1} of ${pos.paragraphCount}`;
}

/** Whether the side panel should auto-scroll to the active sentence. */
export function shouldAutoScroll({ follow, pausedByScroll, activeSentenceIndex, lastScrolledIndex }) {
  if (!follow || pausedByScroll) return false;
  if (!Number.isInteger(activeSentenceIndex) || activeSentenceIndex < 0) return false;
  return activeSentenceIndex !== lastScrolledIndex;
}

/**
 * Validates a URL for Continue Listening Resume: only `http:` and `https:` URLs are allowed,
 * preventing `javascript:`, `data:`, or internal `chrome:` URLs from ever being opened.
 */
export function safeResumeUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Normalizes an http(s) URL for matching an already-open tab (drops `#fragment`). */
export function normalizeUrlForMatch(url) {
  const safe = safeResumeUrl(url);
  if (!safe) return '';
  const parsed = new URL(safe);
  parsed.hash = '';
  return parsed.href;
}

/**
 * Finds an existing open tab matching `targetUrl` so Resume focuses it instead of duplicating it.
 * Checks exact match first, then Google Doc id+tab match, then URL match ignoring `#fragment`.
 */
export function findMatchingTab(tabs, targetUrl) {
  const safe = safeResumeUrl(targetUrl);
  if (!safe || !Array.isArray(tabs) || !tabs.length) return null;
  const exact = tabs.find((tab) => tab && Number.isInteger(tab.id) && tab.url === safe);
  if (exact) return exact;

  const targetDoc = googleDocAt(safe);
  if (targetDoc) {
    const docMatch = tabs.find((tab) => tab && Number.isInteger(tab.id) && sameDoc(targetDoc, googleDocAt(tab.url || '')));
    if (docMatch) return docMatch;
  }

  const normalized = normalizeUrlForMatch(safe);
  return tabs.find((tab) => tab && Number.isInteger(tab.id) && normalizeUrlForMatch(tab.url || '') === normalized) ?? null;
}

/** Display title for a Continue Listening entry or active tab, safely falling back to its address. */
export function displayTitle(entry) {
  if (typeof entry?.title === 'string' && entry.title.trim()) return entry.title.trim();
  const safe = safeResumeUrl(entry?.url || entry?.key || '');
  if (safe) {
    const bare = safe.replace(/^https?:\/\//i, '');
    try {
      return decodeURI(bare);
    } catch {
      return bare;
    }
  }
  return 'Untitled page';
}

/** Hostname (with port if any) for display metadata, or '' for non-URLs. */
export function displayHost(url) {
  const safe = safeResumeUrl(url);
  if (!safe) return '';
  try {
    return new URL(safe).host;
  } catch {
    return '';
  }
}

/** Formats progress for a Continue Listening item: `{ percent, label }`. */
export function formatProgress(sentenceIndex, sentenceCount) {
  const idx = Number.isInteger(sentenceIndex) && sentenceIndex >= 0 ? sentenceIndex : 0;
  if (Number.isInteger(sentenceCount) && sentenceCount > 0) {
    const shown = Math.min(idx + 1, sentenceCount);
    const percent = Math.min(100, Math.max(0, Math.round((shown / sentenceCount) * 100)));
    return { percent, label: `${percent}% · ${shown} / ${sentenceCount}` };
  }
  return { percent: null, label: `Sentence ${idx + 1}` };
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Relative timestamp for Continue Listening items ("Just now", "5m ago", "2h ago", "3d ago", or "Dec 3"). */
export function formatRelativeTime(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diffMs = Math.max(0, now - timestamp);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const date = new Date(timestamp);
  const nowDate = new Date(now);
  const base = `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === nowDate.getFullYear() ? base : `${base}, ${date.getFullYear()}`;
}
