// The reader view's document (reader.html): a page's text as plain blocks (headings, paragraphs,
// list items, quotes), taken from the page by the content script, kept in chrome.storage.session
// (Tellry's pages and its service worker only; emptied when Chrome closes) and shown by the reader
// page. Only text is kept: no links, images, markup or styles from the page, and the reader page
// puts it in with textContent, so nothing in it can run or load anything.

export const READER_DOC_PREFIX = 'readerDoc:';
export const READER_DOCS_KEY = 'readerDocs'; // ids of the documents kept, most recent first
export const MAX_READER_DOCS = 4; // documents kept at once; the oldest goes first
export const MAX_READER_CHARS = 1_000_000; // text kept from one page
export const MAX_READER_BLOCKS = 20_000;
const MAX_TITLE = 300;

const KINDS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'quote']);
const ID = /^[0-9a-f]{32}$/;

/** What a block of page text is, from the element holding it. */
export function blockKind(el) {
  const tag = el?.tagName?.toLowerCase?.() ?? '';
  if (/^h[1-6]$/.test(tag)) return tag;
  if (el?.closest?.('li, dd')) return 'li';
  if (el?.closest?.('blockquote')) return 'quote';
  return 'p';
}

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const LETTER = /[\p{L}\p{N}]/u;

/**
 * The page's blocks of text (text.js extractBlocks: [{ el, text }]) for the reader view, as
 * [{ kind, text }], up to MAX_READER_CHARS in all. `truncated` is set when some were left out.
 */
export function readerBlocks(blocks) {
  const out = [];
  let chars = 0;
  let truncated = false;
  for (const block of blocks) {
    const text = clean(block.text);
    if (!LETTER.test(text)) continue;
    if (out.length >= MAX_READER_BLOCKS || chars + text.length > MAX_READER_CHARS) {
      truncated = true;
      break;
    }
    chars += text.length;
    out.push({ kind: blockKind(block.el), text });
  }
  return { blocks: out, truncated };
}

// A language tag as a page sets it: only a well-formed one is kept.
const langOf = (lang) => (typeof lang === 'string' && /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8}){0,4}$/.test(lang) ? lang : '');
// The address of the page the text came from, kept to name it and to go back to it.
function sourceOf(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:', 'file:'].includes(parsed.protocol) ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * A reader document as kept, checked (it comes from a page's text): { id, url, title, lang,
 * blocks, truncated }, or null if it isn't one.
 */
export function readerDocOf(value) {
  if (!value || typeof value !== 'object' || !ID.test(value.id ?? '') || !Array.isArray(value.blocks)) return null;
  const blocks = [];
  let chars = 0;
  let truncated = value.truncated === true || value.blocks.length > MAX_READER_BLOCKS;
  for (const block of value.blocks.slice(0, MAX_READER_BLOCKS)) {
    const text = typeof block?.text === 'string' ? clean(block.text) : '';
    if (!text) continue;
    // Cut short where the text passes the limit (never with a gap in it), and said so.
    if (chars + text.length > MAX_READER_CHARS) {
      truncated = true;
      break;
    }
    chars += text.length;
    const kept = { kind: KINDS.has(block.kind) ? block.kind : 'p', text };
    if (Number.isInteger(block.page) && block.page > 0) kept.page = block.page; // a PDF's page
    blocks.push(kept);
  }
  if (!blocks.length) return null;
  return {
    id: value.id,
    url: sourceOf(value.url),
    title: clean(value.title).slice(0, MAX_TITLE),
    lang: langOf(value.lang),
    blocks,
    truncated,
  };
}

/** A page's reader document id: the same page (address without its #fragment) always has the same one. */
export async function readerDocId(url) {
  const { origin, pathname, search } = new URL(url);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${origin}${pathname}${search}`)));
  return [...bytes.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Whether `id` (from the reader page's address) can be a reader document's id. */
export const isReaderDocId = (id) => typeof id === 'string' && ID.test(id);

const lower = (text) => text.toLocaleLowerCase();

/**
 * Puts `doc` (from readerDocOf) into `article`: its title as a heading unless the text starts
 * with one saying the same (or `heading` is false: a PDF's title is its file's name or what its
 * metadata says, often not what its pages say, and isn't read out as part of its text), then its blocks, each as text in its own element (consecutive list
 * items in one list), with dir="auto" so each paragraph runs in its own script's direction. A
 * PDF's blocks are marked with the page each starts on: a page mark is shown before each page's
 * first, in CSS (`data-page`), and named for screen readers, but not read aloud (it has no text).
 */
export function renderDoc(doc, article, { heading = true } = {}) {
  const d = article.ownerDocument;
  const element = (tag, text) => {
    const el = d.createElement(tag);
    el.dir = 'auto';
    if (text !== undefined) el.textContent = text;
    return el;
  };
  article.replaceChildren();
  const opening = doc.blocks.slice(0, 3).filter((b) => /^h[1-6]$/.test(b.kind));
  const titled = opening.some((b) => b.kind === 'h1' || (doc.title && lower(doc.title).includes(lower(b.text))));
  if (heading && doc.title && !titled) article.append(element('h1', doc.title));
  let list = null;
  let page = 0;
  for (const block of doc.blocks) {
    if (block.page && block.page !== page) {
      page = block.page;
      const mark = d.createElement('div');
      mark.className = 'page-mark';
      mark.setAttribute('role', 'separator');
      mark.setAttribute('aria-label', `Page ${page}`);
      mark.dataset.page = String(page);
      article.append(mark);
      list = null;
    }
    if (block.kind === 'li') {
      list ??= article.appendChild(d.createElement('ul'));
      list.append(element('li', block.text));
      continue;
    }
    list = null;
    if (block.kind === 'quote') article.appendChild(d.createElement('blockquote')).append(element('p', block.text));
    else article.append(element(block.kind, block.text));
  }
}
