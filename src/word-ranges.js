// Maps part of a sentence's text (its whitespace-collapsed `text`, as spoken) back to the page, as
// a DOM Range, for highlighting the word being spoken. The sentence's own Range gives the text
// nodes; text.js leaves some of their text out of what's read (footnote markers, hidden spans), so
// the spoken characters are matched against the page's in order, skipping what isn't read.
import { isNodeConnected, readText, unreadTest } from './text.js';

// Text under these is never read (see text.js SKIP_TAGS and isSkipped), so it can't be matched.
// For a sentence text.js made, its own test (unreadTest) is used instead: the same rules it was
// read with, so its words aren't anchored in a visually hidden copy of the same text.
const UNREAD = 'script, style, noscript, template, sup, rp, rt, [hidden], [aria-hidden="true"]';
const unreadByTag = (node) => {
  if (!node) return true;
  const parent = node.parentElement;
  if (parent?.tagName === 'DETAILS' && !parent.open) return true;
  if (parent?.closest?.(UNREAD)) return true;
  for (let el = parent; el; el = el.parentElement) {
    if (el.parentElement?.tagName === 'DETAILS' && !el.parentElement.open && el.tagName !== 'SUMMARY') return true;
  }
  return false;
};
// How many page characters may be passed over in a row before giving up: the sentence's text
// can't be found in its range, so no word highlight rather than a wrong one.
const MAX_SKIPPED = 400;
const SPACE = /\s/u;

const positionsCache = new WeakMap(); // sentence -> [{ node, offset }] per character of its text, or null

function textNodes(range, unread) {
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) return unread(root) ? [] : [root];
  const doc = root.ownerDocument;
  if (!doc) return [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (unread(node)) continue;
    nodes.push(node);
  }
  return nodes;
}

/**
 * Each character of `text` found in `range`, as { node, offset }; null if it can't be matched.
 * `unread`: which text nodes aren't read (default: those under UNREAD).
 */
export function textPositions(range, text, unread = unreadByTag) {
  const positions = new Array(text.length);
  let index = 0;
  let skipped = 0;
  for (const node of textNodes(range, unread)) {
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    for (let offset = from; offset < to && index < text.length; offset++) {
      const ch = node.data[offset];
      const wanted = text[index];
      // A space in the spoken text stands for a run of any whitespace on the page.
      if (sameChar(ch, wanted)) {
        positions[index++] = { node, offset };
        skipped = 0;
      } else if (++skipped > MAX_SKIPPED) {
        return null;
      }
    }
    if (index === text.length) break;
  }
  return index === text.length ? positions : null;
}

/** The test for text a sentence's words can't be on: what it was read without, if text.js says. */
export const unreadFor = (sentence) => (sentence?.root ? unreadTest(sentence.root, sentence.read) : unreadByTag);

/**
 * Whether the text nodes the sentence's characters were last found in (textPositions) are all still
 * on the page: a page drawing again just some of a sentence's text (one word's node, say) leaves its
 * Range's boundaries where they were, but not its words. True if they haven't been looked for.
 */
export function nodesOnPage(sentence) {
  const positions = positionsCache.get(sentence);
  if (!positions) return true;
  let last = null;
  for (const { node } of positions) {
    if (node === last) continue;
    if (!isNodeConnected(node)) return false;
    last = node;
  }
  return true;
}

const sameChar = (ch, wanted) => (wanted === ' ' ? SPACE.test(ch ?? '') : ch === wanted);

/** Each character of the sentence's text on the page (textPositions), or null; worked out again
 * when the page has since taken out a node they were in. */
function positionsOf(sentence) {
  let positions = positionsCache.get(sentence);
  if (positions && !nodesOnPage(sentence)) positions = undefined;
  if (positions === undefined) {
    try {
      positions = textPositions(sentence.range, sentence.text, unreadFor(sentence));
    } catch {
      positions = null; // a detached node, say
    }
    positionsCache.set(sentence, positions);
  }
  return positions;
}

/** A Range over characters from..to of `sentence.text`, or null (no Range, or no match on the page). */
export function wordRange(sentence, from, to) {
  if (!sentence?.range || !(from >= 0) || !(to > from) || to > sentence.text.length) return null;
  const positions = positionsOf(sentence);
  if (!positions) return null;
  const first = positions[from];
  const last = positions[to - 1];
  if (!isNodeConnected(first.node) || !isNodeConnected(last.node)) return null;
  if (first.node.ownerDocument !== last.node.ownerDocument || first.node.getRootNode() !== last.node.getRootNode()) return null;
  const range = first.node.ownerDocument.createRange();
  try {
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
  } catch {
    return null;
  }
  return range;
}

/**
 * Whether the page still shows the sentence's text where its Range is: its boundaries are where they
 * were put (text.js anchorOf; the page replacing or rewriting a text node moves them) and its
 * characters are still there, in order: in the same text nodes, once they have been looked for.
 */
export function sentenceIntact(sentence) {
  const { range, anchor: a } = sentence ?? {};
  if (!range || !a) return false;
  if (range.startContainer !== a.sc || range.startOffset !== a.so || range.endContainer !== a.ec || range.endOffset !== a.eo) return false;
  if (!isNodeConnected(a.sc) || !isNodeConnected(a.ec) || !nodesOnPage(sentence)) return false;
  // An insertion between two original nodes leaves all cached characters intact.
  // Check what would be read now, allowing the same omissions as extractBlocks.
  const normalize = (text) => text.replace(/\s+/g, ' ').trim();
  if (normalize(range.toString()) !== sentence.text) {
    const unread = unreadFor(sentence);
    const visible = readText(range, (node) => !node.data.trim() || unread(node));
    if (normalize(visible) !== sentence.text) return false;
  }
  const known = positionsCache.get(sentence);
  if (known) return known.every(({ node, offset }, i) => sameChar(node.data[offset], sentence.text[i]));
  try {
    const positions = textPositions(range, sentence.text, unreadFor(sentence));
    positionsCache.set(sentence, positions);
    return positions !== null;
  } catch {
    return false;
  }
}
