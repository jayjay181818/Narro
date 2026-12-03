// Maps part of a sentence's text (its whitespace-collapsed `text`, as spoken) back to the page, as
// a DOM Range, for highlighting the word being spoken. The sentence's own Range gives the text
// nodes; text.js leaves some of their text out of what's read (footnote markers, hidden spans), so
// the spoken characters are matched against the page's in order, skipping what isn't read.

// Text under these is never read (see text.js SKIP_TAGS and isSkipped), so it can't be matched.
const UNREAD = 'script, style, noscript, template, sup, rp, rt, [hidden], [aria-hidden="true"]';
// How many page characters may be passed over in a row before giving up: the sentence's text
// can't be found in its range, so no word highlight rather than a wrong one.
const MAX_SKIPPED = 400;
const SPACE = /\s/u;

const positionsCache = new WeakMap(); // sentence -> [{ node, offset }] per character of its text, or null

function textNodes(range) {
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) return [root];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.parentElement?.closest(UNREAD)) continue;
    nodes.push(node);
  }
  return nodes;
}

/** Each character of `text` found in `range`, as { node, offset }; null if it can't be matched. */
export function textPositions(range, text) {
  const positions = new Array(text.length);
  let index = 0;
  let skipped = 0;
  for (const node of textNodes(range)) {
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    for (let offset = from; offset < to && index < text.length; offset++) {
      const ch = node.data[offset];
      const wanted = text[index];
      // A space in the spoken text stands for a run of any whitespace on the page.
      if (wanted === ' ' ? SPACE.test(ch) : ch === wanted) {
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

/** A Range over characters from..to of `sentence.text`, or null (no Range, or no match on the page). */
export function wordRange(sentence, from, to) {
  if (!sentence?.range || !(from >= 0) || !(to > from) || to > sentence.text.length) return null;
  let positions = positionsCache.get(sentence);
  if (positions === undefined) {
    try {
      positions = textPositions(sentence.range, sentence.text);
    } catch {
      positions = null; // a detached node, say
    }
    positionsCache.set(sentence, positions);
  }
  if (!positions) return null;
  const first = positions[from];
  const last = positions[to - 1];
  const range = first.node.ownerDocument.createRange();
  try {
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
  } catch {
    return null;
  }
  return range;
}
