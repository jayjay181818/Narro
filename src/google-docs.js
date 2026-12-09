// Google Docs. Its editor draws the document on a canvas: the page holds Docs' menus, toolbar and
// outline, but none of the document's own text. So on a document in the editor Tellry reads the
// text of Docs' own download of it (File › Download › Plain text), fetched by Tellry's script in
// that tab, the way the tab itself would fetch it: as the account signed in there, from Docs'
// address and nowhere else. Only a document that account may download is read (an owner can turn
// downloading off for viewers). Fetching creates no download file. Playback uses the selected voice.
//
// What the download adds to the document: comments, as [a], [b]… after the text they're on, and
// their words at the end; those are left out. Footnotes are kept as Docs writes them. Nothing on the
// page shows which sentence is being read: there is no text there to mark (see FORK_CHANGES.md).
//
// No chrome.* APIs: content.js passes in the page's address and fetch.

import { splitSentences } from './text.js';

const HOST = 'docs.google.com';
// Without these the download could be another tab of the document (tab), refused for a document
// shared by link (resourcekey), or asked of another signed-in account (authuser).
const CARRIED = ['tab', 'resourcekey', 'authuser'];
// Docs sends the download from its own address or, after a redirect, from a one-time address on
// googleusercontent.com. Anywhere else (a sign-in page, say) isn't the document.
const FROM = (url) => url.protocol === 'https:' && (url.hostname === HOST || url.hostname.endsWith('.googleusercontent.com'));
// Plain text of about four million characters: hours of reading. A longer document is read in part.
export const MAX_DOC_BYTES = 4 * 1024 * 1024;
export const DOC_TIMEOUT_MS = 30_000;
const LETTER = /[\p{L}\p{N}]/u;

/**
 * The Google Doc open in Docs' editor at `href`: { id, path, tab, params }, or null for anything
 * else. `path` keeps the signed-in account's slot (/document/u/1/d/…); `params` are the address's
 * CARRIED values. A document published to the web (/d/e/…/pub) and the simple /mobilebasic view are
 * ordinary pages, whose text is on the page: those are read like any page.
 */
export function googleDocAt(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== HOST) return null;
  const segments = url.pathname.split('/');
  if (segments[1] !== 'document') return null;
  const at = segments[2] === 'u' && /^\d{1,3}$/.test(segments[3] ?? '') ? 4 : 2;
  const id = segments[at + 1] ?? '';
  if (segments[at] !== 'd' || !/^[\w-]{20,}$/.test(id)) return null;
  if (!['', 'edit', 'view', 'preview', 'comment'].includes(segments[at + 2] ?? '')) return null;
  const params = {};
  for (const name of CARRIED) {
    const value = url.searchParams.get(name);
    if (value) params[name] = value;
  }
  return { id, path: segments.slice(0, at + 2).join('/'), tab: params.tab ?? '', params };
}

/** The address of `doc`'s plain-text download, on Docs' own origin. */
export function exportUrl(doc) {
  const url = new URL(`${doc.path}/export`, `https://${HOST}`);
  url.searchParams.set('format', 'txt');
  for (const name of CARRIED) if (doc.params?.[name]) url.searchParams.set(name, doc.params[name]);
  return url.href;
}

/**
 * Whether `now` (the address's document now) is still `doc`, the one being read: the same document
 * and tab. A tab added to the address by Docs as it opens (none before, t.0 after) is the same one.
 */
export function sameDoc(doc, now) {
  return !!doc && !!now && doc.path === now.path && doc.params.authuser === now.params.authuser
    && (doc.tab === now.tab || (!doc.tab && now.tab === 't.0'));
}

/** Where reading stopped in `doc` is remembered by this key (positions.js): its id and tab, not the address. */
export const docKey = (doc) => `gdoc:${doc.id}${doc.tab ? `:${doc.tab}` : ''}`;

/** The document's name, from the tab's title ("Name - Google Docs"). */
export const docTitle = (title) => String(title ?? '').replace(/\s+-\s+Google Docs$/, '').trim();

/** Why a document couldn't be read, in Tellry's own words (the player shows them as they are). */
export const DOC_PROBLEMS = {
  denied: "Google Docs didn't share this document's text. Tellry reads a Google Doc through Docs' own download, as the account signed in on this tab, so it can't read one that account can't open, or one whose owner turned off downloading.",
  missing: "Google Docs couldn't find this document. It may have been deleted or moved.",
  'not-text': "Google Docs sent a page instead of this document's text. If you were signed out, sign in on this tab and try again. If the owner turned off downloading, Tellry can't read it.",
  busy: 'Google Docs asked Tellry to slow down. Wait a moment, then try again.',
  server: 'Google Docs had a problem sending the text. Try again in a moment.',
  unreachable: "Tellry couldn't get this document's text from Google Docs. Check the internet connection. If the document needs you signed in, sign in on this tab and try again.",
  timeout: "Google Docs took too long to send this document's text. Try again in a moment.",
  failed: "Google Docs didn't send this document's text. Try again in a moment.",
};

/** A document that couldn't be read: `reason` is a DOC_PROBLEMS key; `code` is Tellry's error code. */
export class DocError extends Error {
  constructor(reason) {
    super(DOC_PROBLEMS[reason] ?? DOC_PROBLEMS.failed);
    this.name = 'DocError';
    this.code = 'google-docs';
    this.reason = Object.hasOwn(DOC_PROBLEMS, reason) ? reason : 'failed';
  }
}

const problemFor = (status) => (status === 401 || status === 403 ? 'denied'
  : status === 404 || status === 410 ? 'missing'
    : status === 429 ? 'busy'
      : status >= 500 ? 'server' : 'failed');

// Text cut at a limit, without its cut-off last line (if it has more than one).
const wholeLines = (text) => {
  const cut = text.lastIndexOf('\n');
  return { text: cut > 0 ? text.slice(0, cut + 1) : text, truncated: true };
};

// The body as text, up to `maxBytes`: { text, truncated }.
async function readCapped(response, maxBytes) {
  const decoder = new TextDecoder('utf-8');
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    return text.length <= maxBytes ? { text, truncated: false } : wholeLines(text.slice(0, maxBytes));
  }
  let text = '';
  let received = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const room = maxBytes - received;
    if (chunk.value.byteLength > room) {
      reader.cancel().catch(() => {});
      return wholeLines(text + decoder.decode(chunk.value.subarray(0, room)));
    }
    received += chunk.value.byteLength;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { text: text + decoder.decode(), truncated: false };
}

/**
 * The plain text of `doc` (googleDocAt), downloaded with `fetch` (the page's): { text, truncated }.
 * Throws a DocError when Docs doesn't send it: refused, missing, a page rather than text (a sign-in
 * page), or no answer within `timeout` ms. Aborting `signal` (the reading stopped) cancels it and
 * throws its reason.
 */
export async function fetchDocText(doc, { fetch, signal, timeout = DOC_TIMEOUT_MS, maxBytes = MAX_DOC_BYTES } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Google Docs took too long.', 'TimeoutError'));
  }, timeout);
  try {
    let response;
    try {
      // Docs' own cookies go with it (same origin); the redirect to googleusercontent.com carries a
      // one-time address and needs none. A redirect to a sign-in page fails here, unanswered.
      response = await fetch(exportUrl(doc), { signal: controller.signal, credentials: 'same-origin', cache: 'no-store', redirect: 'follow' });
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new DocError(timedOut ? 'timeout' : 'unreachable');
    }
    if (!response.ok) throw new DocError(problemFor(response.status));
    let from;
    try {
      from = new URL(response.url || exportUrl(doc));
    } catch {
      from = null;
    }
    if (!from || !FROM(from)) throw new DocError('denied');
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (type !== 'text/plain') throw new DocError('not-text');
    try {
      return await readCapped(response, maxBytes);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new DocError(timedOut ? 'timeout' : 'unreachable');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// Comment labels as Docs gives them: a, b, … z, aa, ab, …
const commentLabel = (n) => (n < 26 ? String.fromCharCode(97 + n) : commentLabel(Math.floor(n / 26) - 1) + String.fromCharCode(97 + (n % 26)));

/**
 * `text` (lines split by \n) without its comments: the download lists them at the end, each
 * starting with its label ([a], [b]…, in order; a reply on the lines after it), and marks where
 * each was made with its label. Only labels listed there are taken out of the text. Anything that
 * isn't such a list is left as it is. A footnote ([1]…) after the list ends it.
 */
export function withoutComments(text) {
  const lines = text.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i > 0; i--) {
    if (lines[i].startsWith('[a]')) {
      start = i;
      break;
    }
  }
  if (start < 0) return text;
  const body = lines.slice(0, start).join('\n');
  if (!body.includes('[a]')) return text;
  const labels = new Set();
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    const found = /^\[([a-z]{1,3}|\d{1,4})\]/.exec(lines[i]);
    if (!found) continue;
    if (/^\d/.test(found[1])) {
      end = i;
      break;
    }
    if (found[1] !== commentLabel(labels.size)) return text;
    labels.add(found[1]);
  }
  const seen = new Set();
  const cleaned = body.replace(/\[([a-z]{1,3})\]/g, (mark, label) => {
    if (!labels.has(label)) return mark;
    seen.add(label);
    return '';
  });
  if (seen.size !== labels.size) return text;
  const after = lines.slice(end).join('\n');
  return cleaned + (after ? `\n${after}` : '');
}

// A list item's bullet or number as the download writes it ("* ", "1. ", "a) ", "iv. "…). It isn't
// read: "1." on its own would be heard as a sentence of its own. Docs numbers lists "1." or "1)",
// never "(1)", so a line opening with "(123) 456-7890" keeps its "(123)".
const LIST_MARK = /^(?:[*•●○◦■□▪▫◆◇❖➢➤►‣⁃☐☑☒✓✔–-]|(?:\d{1,3}(?:\.\d{1,3})*|[a-z]|[ivxlc]{1,6})[.)])\s+/;

/**
 * The download's text as blocks for reading (and for reader view, reader-doc.js): [{ kind, text }],
 * kind 'li' for a list item, else 'p'. Each line is a paragraph; a table row's cells (between tabs)
 * are each a block of their own. Lines without a letter or digit (a page break's rule) are left out.
 */
export function docBlocks(raw) {
  const text = withoutComments(String(raw ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n'));
  const blocks = [];
  for (const line of text.split('\n')) {
    for (const cell of line.split('\t')) {
      let words = cell.replace(/\s+/g, ' ').trim();
      if (!LETTER.test(words)) continue;
      let kind = 'p';
      const mark = LIST_MARK.exec(words);
      if (mark && LETTER.test(words.slice(mark[0].length))) {
        words = words.slice(mark[0].length);
        kind = 'li';
      }
      blocks.push({ kind, text: words });
    }
  }
  return blocks;
}

/**
 * The reading list of `blocks` (docBlocks): [{ text, blockIndex }]. Nothing is dropped as cut off:
 * the whole document is there, so a last line without a full stop is the end of it.
 */
export function docSentences(blocks, { lang = 'en' } = {}) {
  const sentences = [];
  blocks.forEach((block, blockIndex) => {
    for (const { start, end } of splitSentences(block.text, lang)) {
      const text = block.text.slice(start, end).replace(/\s+/g, ' ').trim();
      if (LETTER.test(text)) sentences.push({ text, blockIndex });
    }
  });
  return sentences;
}

/**
 * The Google Doc open at `href`, read: { doc, blocks, sentences, truncated }. Throws a DocError (see
 * fetchDocText), or `signal`'s reason once it's aborted.
 */
export async function readGoogleDoc(href, { fetch, signal, lang, timeout, maxBytes } = {}) {
  const doc = googleDocAt(href);
  if (!doc) throw new DocError('missing');
  const { text, truncated } = await fetchDocText(doc, { fetch, signal, timeout, maxBytes });
  const blocks = docBlocks(text);
  return { doc, blocks, sentences: docSentences(blocks, { lang }), truncated };
}
