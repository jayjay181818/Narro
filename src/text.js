// Extracts readable text from the page as a list of sentences, each mapped back to a DOM Range
// so it can be highlighted while it is spoken.

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME',
  'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'LABEL',
  'NAV', 'ASIDE', 'FOOTER', 'PRE', 'SUP', 'RP', 'RT',
]);

const SKIP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'menubar', 'toolbar', 'dialog', 'alert']);

const INLINE_DISPLAYS = new Set(['inline', 'inline-block', 'inline-flex', 'inline-grid', 'contents', 'ruby', 'ruby-text']);

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'etc', 'e.g', 'i.e', 'cf', 'al', 'fig', 'no', 'vol',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'inc', 'ltd', 'co', 'corp', 'gen', 'gov', 'sen', 'rep', 'lt', 'col', 'capt',
]);

// Terminal punctuation, optionally followed by closing quotes/brackets.
const COMPLETE_RE = /[.!?…。！？‼⁇][\s"'”’»)\]]*$/;
const MAX_CHUNK = 350;

export function isCompleteSentence(text) {
  return COMPLETE_RE.test(text.trim());
}

// Regions that hold site navigation rather than the page's own content.
const NAVIGATION = 'nav, aside, header, footer, [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"]';
const TEXT_BLOCKS = 'p, blockquote, li, dd, td, th';
const isShown = (el) => !el.closest('[hidden], [aria-hidden="true"]') && (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true }));

// A text box the page lets its visitor type in: a chat's message being written, a comment draft.
// (By attribute: isContentEditable is a property some DOMs, and pages' own frameworks, leave out.)
export const EDITABLE = '[contenteditable]:not([contenteditable="false" i]), [role="textbox"]';
const isEditable = (el) => {
  const editable = el.getAttribute('contenteditable');
  return (editable !== null && editable.toLowerCase() !== 'false' && editable.toLowerCase() !== 'inherit') || el.getAttribute('role') === 'textbox';
};

// The usual "visually hidden" pattern (sr-only, visually-hidden, cdk-visually-hidden…): kept for
// screen readers, clipped to nothing on screen. Chat sites put copies of a message's text, or labels
// such as "You said:", in these; read aloud they'd be heard twice, or heard where nothing shows.
export function isVisuallyHidden(style) {
  if (style.position !== 'absolute' && style.position !== 'fixed') return false;
  const clip = /^rect\((.*)\)$/.exec(style.clip || '');
  if (clip) {
    const [top, right, bottom, left] = clip[1].split(/[\s,]+/).map(parseFloat);
    if (right - left <= 1 && bottom - top <= 1) return true;
  }
  if (/^inset\((50|100)%\)$/.test(style.clipPath || '')) return true;
  const tiny = parseFloat(style.width) <= 1 && parseFloat(style.height) <= 1;
  return tiny && [style.overflow, style.overflowX, style.overflowY].some((value) => /hidden|clip/.test(value || ''));
}

/**
 * Picks the element that most likely holds the main article text. With `skipEditable`, text the
 * visitor is typing (EDITABLE) doesn't count towards it.
 */
export function findContentRoot(doc = document, { skipEditable = false } = {}) {
  const landmark = [...doc.querySelectorAll('main, [role="main"]')].find(isShown) || null;
  const scores = new Map();
  let inLandmark = 0;
  for (const block of doc.body.querySelectorAll(TEXT_BLOCKS)) {
    // Count each piece of visible page text once: skip navigation (e.g. a sidebar page tree),
    // hidden text (e.g. closed dialogs) and blocks containing other blocks (nested lists).
    if (block.closest(NAVIGATION) || block.querySelector(TEXT_BLOCKS) || !isShown(block)) continue;
    if (skipEditable && block.closest(EDITABLE)) continue;
    const len = block.textContent.trim().length;
    if (len < 40) continue;
    if (landmark?.contains(block)) inLandmark += len;
    let el = block.parentElement;
    for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
      scores.set(el, (scores.get(el) || 0) + len / (depth + 1));
    }
  }
  // The page's own <main> landmark is the strongest hint, when it holds real text.
  if (landmark && inLandmark >= 300) return landmark;
  let best = null;
  let bestScore = 0;
  for (const [el, score] of scores) {
    if (score > bestScore) [best, bestScore] = [el, score];
  }
  // Prefer a semantic container that wraps the best candidate (keeps the article title).
  const semantic = best?.closest('article, main, [role="main"]');
  if (semantic) return semantic;
  return best && bestScore > 500 ? best : doc.body;
}

// What's left out of the text besides what never is (SKIP_TAGS, hidden…), for text read without
// being chosen (a page, a chat; text.js callers name it):
//   skipEditable: text boxes (EDITABLE), such as a message being written;
//   skipClipped: visually hidden text (isVisuallyHidden);
//   exclude: a selector for a site's own labels and buttons around its text (chat.js).
// A selection reads what was chosen in a text box, so it leaves skipEditable off.
function isSkipped(el, cache, options = {}) {
  if (cache.has(el)) return cache.get(el);
  let skip = false;
  if (SKIP_TAGS.has(el.tagName.toUpperCase())) skip = true;
  else if (el.getAttribute('aria-hidden') === 'true' || el.hidden) skip = true;
  else if (SKIP_ROLES.has(el.getAttribute('role'))) skip = true;
  else if (el.id === 'ai-reader-host') skip = true;
  else if (options.skipEditable && isEditable(el)) skip = true;
  else if (options.exclude && el.matches(options.exclude)) skip = true;
  // A display: contents element has no box, so checkVisibility() reports it hidden even though its
  // children show (ChatGPT wraps the whole conversation in one). Its children are checked instead.
  else if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })
    && el.ownerDocument.defaultView.getComputedStyle(el).display !== 'contents') skip = true;
  else if (options.skipClipped && isVisuallyHidden(el.ownerDocument.defaultView.getComputedStyle(el))) skip = true;
  cache.set(el, skip);
  return skip;
}

/**
 * Whether `el` or an element around it (up to the document) holds text that isn't read. `cache`
 * (a Map) may be shared by calls with the same options, for elements with ancestors in common.
 */
export function inSkippedRegion(el, options = {}, cache = new Map()) {
  for (let at = el; at && at.nodeType === Node.ELEMENT_NODE; at = at.parentElement) {
    if (isSkipped(at, cache, options)) return true;
  }
  return false;
}

/**
 * A test for text nodes under `root` that the reading leaves out, as extractBlocks does with
 * `options` (the root itself is never tested, as there): for matching a sentence's words to the page
 * (word-ranges.js) without anchoring them in a hidden copy of the same text.
 */
export function unreadTest(root, options = {}) {
  const cache = new Map();
  return (node) => {
    for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
      if (isSkipped(el, cache, options)) return true;
    }
    return false;
  };
}

function blockAncestor(node, root, cache) {
  let el = node.parentElement;
  while (el && el !== root) {
    let display = cache.get(el);
    if (display === undefined) {
      display = el.ownerDocument.defaultView.getComputedStyle(el).display;
      cache.set(el, display);
    }
    if (!INLINE_DISPLAYS.has(display)) return el;
    el = el.parentElement;
  }
  return root;
}

// The roots text is taken from: an element, or a list of elements or of { el, key } (a chat's
// messages, chat.js, each with the key that names it on the page, if it has one).
const rootsOf = (root) => (Array.isArray(root) ? root : [root]).map((r) => (r?.el ? { el: r.el, key: r.key ?? null } : { el: r, key: null }));

/**
 * Collects runs of text nodes that belong to the same block element, under `root` (an element, or
 * several: see rootsOf; a block never runs from one into the next). `options`: see isSkipped.
 * Returns [{ el, text, pieces: [{ node, start }], root, key }] in document order, `root` and `key`
 * being the root it came from and that root's key.
 */
export function extractBlocks(root, options = {}) {
  const skipCache = new Map();
  const displayCache = new Map();
  const blocks = [];
  for (const { el: top, key } of rootsOf(root)) {
    const walker = top.ownerDocument.createTreeWalker(top, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === Node.ELEMENT_NODE) {
          if (n.tagName === 'BR') return NodeFilter.FILTER_ACCEPT; // a line break ends the run of text
          // Skipping an element rejects its whole subtree.
          return n !== top && isSkipped(n, skipCache, options) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return n.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let current = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        // <br>: the next line starts a new block, so its words don't run into this line's and the
        // reader pauses between them, as between paragraphs.
        current = null;
        continue;
      }
      const el = blockAncestor(node, top, displayCache);
      if (!current || current.el !== el) {
        current = { el, text: '', pieces: [], root: top, key };
        blocks.push(current);
      }
      current.pieces.push({ node, start: current.text.length });
      current.text += node.data;
    }
  }
  return blocks.filter((b) => /[\p{L}\p{N}]/u.test(b.text));
}

/** Where a Range is on the page: its boundary points, to tell later whether the page moved them. */
export function anchorOf(range) {
  return { sc: range.startContainer, so: range.startOffset, ec: range.endContainer, eo: range.endOffset };
}

function locate(block, offset, preferEnd) {
  const { pieces } = block;
  for (let i = 0; i < pieces.length; i++) {
    const { node, start } = pieces[i];
    const end = start + node.data.length;
    if (offset < end || (preferEnd && offset === end) || i === pieces.length - 1) {
      return { node, offset: Math.min(Math.max(offset - start, 0), node.data.length) };
    }
  }
  return null;
}

export function splitSentences(text, lang) {
  const out = [];
  let segmenter;
  try {
    segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
  } catch {
    segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  }
  for (const { segment, index } of segmenter.segment(text)) {
    out.push({ start: index, end: index + segment.length });
  }

  // Re-join splits after common abbreviations ("Dr. Smith") and initials ("J. R. R. Tolkien").
  const merged = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const prevText = text.slice(prev.start, prev.end).trimEnd();
      const lastWord = (prevText.match(/(\S+)\.$/) || [])[1];
      if (lastWord && (ABBREVIATIONS.has(lastWord.toLowerCase()) || /^\p{Lu}$/u.test(lastWord))) {
        prev.end = s.end;
        continue;
      }
    }
    merged.push({ ...s });
  }

  // Very long sentences delay the first audio and bloat requests; split them at clause boundaries.
  const result = [];
  for (const s of merged) {
    let { start } = s;
    while (s.end - start > MAX_CHUNK) {
      const window = text.slice(start, start + MAX_CHUNK);
      const cut = Math.max(window.lastIndexOf('; '), window.lastIndexOf(': '), window.lastIndexOf(' — '), window.lastIndexOf(', '));
      const at = cut > MAX_CHUNK / 3 ? cut + 1 : window.lastIndexOf(' ');
      if (at <= 0) break;
      result.push({ start, end: start + at });
      start += at;
    }
    result.push({ start, end: s.end });
  }
  return result;
}

/**
 * Builds the reading list for the page, from `root` (see extractBlocks; `options` are its options
 * too). Returns [{ text, range, blockIndex, el, root, key, read, anchor }]: `root` and `key` say
 * which root (which chat message) the sentence came from, `read` the options it was read with, and
 * `anchor` where its Range was (anchorOf) when it was made.
 */
export function buildSentences(root, options = {}) {
  return sentencesOf(extractBlocks(root, options), options);
}

/**
 * The sentences of `blocks` (extractBlocks). `skipIncompleteLast`: drop the trailing run without a
 * full stop; with `lastBlockOnly`, only within the last block (a chat: the end of its last message,
 * which may still be being written, not lists without full stops before it). `dropped`, an array if
 * given, gets the sentences dropped.
 */
export function sentencesOf(blocks, { lang = 'en', skipIncompleteLast = true, lastBlockOnly = false, dropped = null, ...read } = {}) {
  const sentences = [];
  blocks.forEach((block, blockIndex) => {
    const doc = block.el.ownerDocument;
    for (let { start, end } of splitSentences(block.text, lang)) {
      // Trim whitespace so the highlight hugs the words.
      while (start < end && /\s/.test(block.text[start])) start++;
      while (end > start && /\s/.test(block.text[end - 1])) end--;
      const text = block.text.slice(start, end).replace(/\s+/g, ' ');
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      const a = locate(block, start, false);
      const b = locate(block, end, true);
      const range = doc.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      sentences.push({ text, range, blockIndex, el: block.el, root: block.root ?? null, key: block.key ?? null, read, anchor: anchorOf(range) });
    }
  });

  if (skipIncompleteLast) {
    // Drop the trailing run of sentences without terminal punctuation: a sentence cut off at the
    // page boundary, plus any trailing chrome ("Next chapter") after it. Never drop everything.
    let keep = sentences.length;
    const lastBlock = sentences[keep - 1]?.blockIndex;
    while (keep > 0 && !isCompleteSentence(sentences[keep - 1].text) && (!lastBlockOnly || sentences[keep - 1].blockIndex === lastBlock)) keep--;
    if (keep > 0) {
      const cut = sentences.splice(keep);
      dropped?.push(...cut);
    }
  }
  return sentences;
}

/**
 * The sentences inside `selection` (a Range), for reading just the selected text: those it only
 * partly covers are cut to where it starts and ends, and those outside it are left out. A cut
 * sentence keeps its whole sentence's text (`whole`) and where in it the cut starts (`cutAt`), so
 * the same part of it can be found again when the page draws it anew (rebind.js).
 */
export function sentencesIn(sentences, selection) {
  const out = [];
  for (const sentence of sentences) {
    const { range } = sentence;
    let before;
    let after;
    try {
      // -1: the point is before the selection, 0: inside it (ends included), 1: after it.
      before = selection.comparePoint(range.startContainer, range.startOffset);
      after = selection.comparePoint(range.endContainer, range.endOffset);
    } catch {
      continue; // in another document
    }
    if (after < 0 || before > 0) continue; // ends before the selection, or starts after it
    if (before === 0 && after === 0) {
      out.push(sentence);
      continue;
    }
    const cut = range.cloneRange();
    if (before < 0) cut.setStart(selection.startContainer, selection.startOffset);
    if (after > 0) cut.setEnd(selection.endContainer, selection.endOffset);
    const unread = sentence.root ? unreadTest(sentence.root, sentence.read) : null;
    const text = readText(cut, unread).replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const cutAt = cutOffset(sentence, cut, text, unread);
    out.push({ ...sentence, text, range: cut, anchor: anchorOf(cut),
      ...(cutAt >= 0 ? { whole: sentence.text, cutAt } : { partialSelection: true }) });
  }
  return out;
}

// Where in `sentence`'s text the text of `cut` (part of its Range) starts, or -1 if that's unsure.
function cutOffset(sentence, cut, text, unread) {
  const whole = sentence.text;
  const { range } = sentence;
  const startCut = cut.startContainer !== range.startContainer || cut.startOffset !== range.startOffset;
  if (!startCut) return whole.startsWith(text) ? 0 : -1;
  const endCut = cut.endContainer !== range.endContainer || cut.endOffset !== range.endOffset;
  if (!endCut) return whole.endsWith(text) ? whole.length - text.length : -1;
  // Cut at both ends: after the text before the cut.
  const before = range.cloneRange();
  before.setEnd(cut.startContainer, cut.startOffset);
  const at = readText(before, unread).replace(/\s+/g, ' ').trimStart().length;
  for (const n of [at, at + 1, at - 1]) if (n >= 0 && whole.startsWith(text, n)) return n;
  const first = whole.indexOf(text);
  return first >= 0 && first === whole.lastIndexOf(text) ? first : -1;
}

// The text of `range` that's read: without what `unread` (unreadTest) leaves out, as the whole
// sentence's text is, so a cut sentence's words still match the page (word-ranges.js).
export function readText(range, unread) {
  if (!unread) return range.toString();
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) return unread(root) ? '' : root.data.slice(range.startOffset, range.endOffset);
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node) || unread(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    text += node.data.slice(from, to);
  }
  return text;
}

/**
 * Index of the sentence containing (node, offset), or -1.
 * Unless `exact`, falls back to the first sentence after the point.
 */
export function sentenceAt(sentences, node, offset, { exact = false } = {}) {
  for (let i = 0; i < sentences.length; i++) {
    const r = sentences[i].range;
    try {
      if (r.comparePoint(node, offset) === 0) return i;
    } catch {
      // Different document/detached node.
    }
  }
  if (exact) return -1;
  // Fall back to the first sentence that starts after the point.
  for (let i = 0; i < sentences.length; i++) {
    try {
      if (sentences[i].range.comparePoint(node, offset) < 0) return i;
    } catch {}
  }
  return -1;
}
