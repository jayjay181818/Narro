// Inert DOM text-block extraction for EPUB chapters and local HTML documents.
//
// Operates strictly on documents parsed via DOMParser (whose defaultView is null, so no scripts run
// and no external resources load). Never relies on getComputedStyle; determines block structure and
// skipped regions from semantic tags, ARIA roles, hidden attributes, and EPUB semantics.
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

const LETTER = /[\p{L}\p{N}]/u;
const LANG_RE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8}){0,4}$/;
const EPUB_NS = 'http://www.idpf.org/2007/ops';

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'math', 'canvas', 'video', 'audio',
  'iframe', 'object', 'embed', 'head', 'title', 'meta', 'link', 'base',
  'nav', 'aside', 'footer', 'button', 'input', 'textarea', 'select', 'option', 'label',
  'form', 'dialog', 'rp', 'rt', 'pre', 'img', 'picture', 'source', 'track', 'map', 'area',
]);

const SKIP_ROLES = new Set([
  'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'menubar',
  'toolbar', 'dialog', 'alert', 'doc-toc', 'doc-pagelist', 'doc-pagebreak', 'doc-landmarks', 'doc-noteref',
]);

const SKIP_EPUB_TYPES = new Set([
  'toc', 'page-list', 'landmarks', 'pagebreak', 'noteref', 'cover',
]);

const BLOCK_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'dd', 'dt', 'blockquote',
  'div', 'section', 'article', 'main', 'header', 'ul', 'ol', 'dl',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'figure', 'figcaption', 'hr', 'address', 'details', 'summary', 'center',
]);

const HEADING_RE = /^h[1-6]$/;
const HIDDEN_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const FOOTNOTE_SUP_RE = /^[\[\]()*†‡§\d\s,.-]{1,8}$/;
const FOOTNOTE_CLASS_RE = /\b(footnote|endnote|noteref|fnref|reference|cite)\b/i;

/** Validates and normalizes a BCP-47 language tag, returning '' when malformed. */
export function cleanLang(lang) {
  const value = String(lang ?? '').trim();
  return LANG_RE.test(value) ? value : '';
}

function tagOf(node) {
  return (node.localName || node.tagName || '').toLowerCase();
}

function epubTypesOf(el) {
  const raw = el.getAttribute?.('epub:type') || el.getAttributeNS?.(EPUB_NS, 'type') || '';
  return raw ? raw.trim().toLowerCase().split(/\s+/) : [];
}

function isHiddenStyle(el) {
  const style = el.getAttribute?.('style');
  return !!style && HIDDEN_STYLE_RE.test(style);
}

function isFootnoteSup(el, { epub = false } = {}) {
  const text = (el.textContent || '').trim();
  if (!text) return true;
  if ((el.getAttribute?.('role') || '').trim().toLowerCase() === 'doc-noteref') return true;
  if (epub && epubTypesOf(el).includes('noteref')) return true;
  const link = el.querySelector?.('a');
  if (link) {
    if ((link.getAttribute?.('role') || '').trim().toLowerCase() === 'doc-noteref') return true;
    if (epub && epubTypesOf(link).includes('noteref')) return true;
    const href = (link.getAttribute?.('href') || '').trim();
    if ((href.startsWith('#') || (epub && href.includes('#'))) && FOOTNOTE_SUP_RE.test(text)) return true;
  }
  const cls = `${el.getAttribute?.('class') || ''} ${el.getAttribute?.('id') || ''}`;
  if (FOOTNOTE_CLASS_RE.test(cls) && FOOTNOTE_SUP_RE.test(text)) return true;
  return false;
}

function isSkippedElement(el, { epub = false } = {}) {
  const tag = tagOf(el);
  if (SKIP_TAGS.has(tag)) return true;
  if (tag === 'sup' && isFootnoteSup(el, { epub })) return true;
  if (el.hasAttribute?.('hidden')) return true;
  if (el.getAttribute?.('aria-hidden') === 'true') return true;
  if (isHiddenStyle(el)) return true;
  const role = (el.getAttribute?.('role') || '').trim().toLowerCase();
  if (role && SKIP_ROLES.has(role)) return true;
  if (epub) {
    for (const token of epubTypesOf(el)) {
      if (SKIP_EPUB_TYPES.has(token)) return true;
    }
  }
  return false;
}

/**
 * Extracts structured reader blocks (`h1`–`h6`, `p`, `li`, `quote`) from an inert DOM element.
 * Supports accumulating across multiple documents (such as EPUB chapters) via `blocks` and `chars`.
 */
export function extractHtmlBlocks(root, {
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
  epub = false,
  blocks = [],
  chars = 0,
} = {}) {
  const state = { blocks, chars, truncated: false };
  if (!root) return state;

  let buffer = '';
  let bufferKind = 'p';

  function truncatePrefix(text, limit) {
    if (limit <= 0) return '';
    let cut = Math.min(text.length, limit);
    if (cut > 0 && cut < text.length) {
      const code = text.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
    }
    let slice = text.slice(0, cut);
    if (cut < text.length && !/\s/.test(text[cut])) {
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace > 0 && cut - lastSpace <= 80) slice = slice.slice(0, lastSpace);
    }
    return slice.trim();
  }

  function flush() {
    if (!buffer) return;
    const text = buffer.replace(/\s+/g, ' ').trim();
    buffer = '';
    if (!LETTER.test(text)) return;
    if (state.blocks.length >= maxBlocks || state.chars + text.length > maxChars) {
      if (state.blocks.length === 0 && maxBlocks > 0 && maxChars > 0) {
        const prefix = truncatePrefix(text, maxChars);
        if (LETTER.test(prefix)) {
          state.chars += prefix.length;
          state.blocks.push({ kind: bufferKind, text: prefix });
        }
      }
      state.truncated = true;
      return;
    }
    state.chars += text.length;
    state.blocks.push({ kind: bufferKind, text });
  }

  function walk(node, contextKind, insideMain) {
    if (state.truncated || !node) return;
    if (node.nodeType === 3) { // TEXT_NODE
      if (!buffer) bufferKind = contextKind;
      buffer += node.data || '';
      return;
    }
    if (node.nodeType !== 1) return; // ELEMENT_NODE

    const tag = tagOf(node);
    const nextMain = insideMain || tag === 'main' || tag === 'article' || node.getAttribute?.('role') === 'main';
    if (node !== root && isSkippedElement(node, { epub, insideMain: nextMain })) return;

    if (tag === 'br') {
      if (HEADING_RE.test(contextKind)) {
        if (buffer && !/\s$/.test(buffer)) buffer += ' ';
      } else {
        flush();
      }
      return;
    }

    if (BLOCK_TAGS.has(tag)) {
      flush();
      let childKind = contextKind;
      if (HEADING_RE.test(tag)) childKind = tag;
      else if (tag === 'li' || tag === 'dd') childKind = 'li';
      else if (tag === 'blockquote') childKind = 'quote';

      for (let child = node.firstChild; child && !state.truncated; child = child.nextSibling) {
        walk(child, childKind, nextMain);
      }
      flush();
      return;
    }

    // Inline element: walk children into the same text run.
    for (let child = node.firstChild; child && !state.truncated; child = child.nextSibling) {
      walk(child, contextKind, nextMain);
    }
  }

  const rootTag = tagOf(root);
  const startMain = epub || rootTag === 'main' || rootTag === 'article' || root.getAttribute?.('role') === 'main';
  if (root !== null && isSkippedElement(root, { epub, insideMain: startMain })) return state;
  for (let child = root.firstChild; child && !state.truncated; child = child.nextSibling) {
    walk(child, 'p', startMain);
  }
  flush();
  return state;
}

/**
 * Picks the element most likely to hold the primary content of an inert HTML document.
 * Prefers a non-empty `<main>` / `[role="main"]` landmark, then a single substantial `<article>`,
 * falling back to `doc.body` (or `doc.documentElement`).
 */
export function pickHtmlRoot(doc) {
  const body = doc?.body || doc?.documentElement || null;
  if (!body) return null;

  const isVisible = (el) => {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hasAttribute?.('hidden') || cur.getAttribute?.('aria-hidden') === 'true' || isHiddenStyle(cur)) return false;
    }
    return true;
  };

  for (const landmark of doc.querySelectorAll('main, [role="main"]')) {
    if (!isVisible(landmark)) continue;
    const probe = extractHtmlBlocks(landmark, { maxBlocks: 1, maxChars: 10_000 });
    if (probe.blocks.length > 0) return landmark;
  }

  const articles = [...doc.querySelectorAll('article')].filter((el) => isVisible(el) && !el.closest('nav, aside, footer'));
  if (articles.length === 1) {
    const probe = extractHtmlBlocks(articles[0], { maxBlocks: 1, maxChars: 10_000 });
    if (probe.blocks.length > 0) return articles[0];
  }

  return body;
}
