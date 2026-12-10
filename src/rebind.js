// Finding the reading list's sentences again after the page drew its text anew (a chat app redraws
// a message when it changes, or when it's scrolled back into view): the Ranges made earlier then
// point at nothing, or at the start of different text. The same text is looked for in the page's
// text read again, by message (chat.js keys) and by its words, and only taken when there's no doubt
// which it is: otherwise the reading stops rather than mark, or carry on with, the wrong text.
//
// Pure logic over sentences as text.js makes them ({ text, range, blockIndex, el, root, key, read,
// anchor }); the page itself is only touched to make Ranges.

import { anchorOf, isNodeConnected } from './text.js';
import { nodesOnPage, textPositions, unreadFor } from './word-ranges.js';

/**
 * Whether the sentence's Range is where it was put (text.js anchorOf), and its words are in the text
 * nodes they were found in: the page replacing or rewriting a text node it's in moves its boundaries,
 * or takes its words away from between them. A quick test, for every update; word-ranges.js
 * sentenceIntact also checks its characters.
 */
export function anchored(sentence) {
  const { range, anchor: a } = sentence ?? {};
  return !!range && !!a && range.startContainer === a.sc && range.startOffset === a.so && range.endContainer === a.ec
    && range.endOffset === a.eo && isNodeConnected(a.sc) && isNodeConnected(a.ec) && nodesOnPage(sentence);
}

// Sentences named by the same key (one chat message), or all those without one.
const sameKey = (a, b) => (a.key ?? null) === (b.key ?? null);

// The whole sentence's text: a sentence a selection cut short (text.js sentencesIn) is found by the
// sentence it's part of, and cut where it was.
const wholeText = (sentence) => sentence.whole ?? sentence.text;

// Which of `fresh` the list's sentence `i` is, as { index, offset } (offset: where its text starts
// in that sentence, for a sentence a selection cut short), or a problem.
function find(list, i, fresh, { ranked }) {
  const sentence = list[i];
  const own = wholeText(sentence);
  const group = [];
  fresh.forEach((candidate, index) => { if (sameKey(candidate, sentence)) group.push(index); });
  // A message named by a key that isn't on the page any more: scrolled out of view (and taken off the
  // page by the site), or deleted.
  if (!group.length) return { problem: sentence.key != null ? 'absent' : 'changed' };
  let candidates = group.filter((index) => fresh[index].text === own);
  let partial = false;
  if (!candidates.length && sentence.partialSelection) {
    // Cut by a selection where it isn't known how: part of a sentence, found once in it.
    candidates = group.filter((index) => {
      const at = fresh[index].text.indexOf(sentence.text);
      return at >= 0 && at === fresh[index].text.lastIndexOf(sentence.text);
    });
    partial = true;
  }
  if (!candidates.length) return { problem: 'changed' };
  if (candidates.length > 1 && ranked && !partial) {
    // The same text more than once: the n-th in the list is the n-th on the page, if there are as many.
    const twins = list.filter((other) => sameKey(other, sentence) && wholeText(other) === own);
    if (twins.length === candidates.length) candidates = [candidates[twins.indexOf(sentence)]];
  }
  if (candidates.length > 1) {
    // Or the one whose neighbours (in the same message) are the same as in the list.
    const near = (step) => {
      const other = list[i + step];
      return other && sameKey(other, sentence) && other.blockIndex === sentence.blockIndex ? other : null;
    };
    const [before, after] = [near(-1), near(1)];
    candidates = candidates.filter((index) => {
      const fits = (other, step) => !other || (fresh[index + step]?.text === wholeText(other) && sameKey(fresh[index + step], other));
      return fits(before, -1) && fits(after, 1);
    });
    if (candidates.length !== 1) return { problem: 'ambiguous' };
  }
  const [index] = candidates;
  return { index, offset: partial ? fresh[index].text.indexOf(sentence.text) : sentence.cutAt ?? 0 };
}

// The sentence `list[i]` at `fresh[index]` (from `offset` in its text): the list's text, block and
// key, with the page's new Range and elements.
function bind(sentence, target, offset) {
  let { range } = target;
  if (offset > 0 || sentence.text.length !== target.text.length) {
    const positions = textPositions(target.range, target.text, unreadFor(target));
    if (!positions) return null;
    const first = positions[offset];
    const last = positions[offset + sentence.text.length - 1];
    if (!first || !last || first.node.ownerDocument !== last.node.ownerDocument || first.node.getRootNode() !== last.node.getRootNode()) return null;
    range = first.node.ownerDocument.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset + 1);
  }
  return { ...sentence, range, el: target.el, root: target.root, read: target.read, anchor: anchorOf(range) };
}

/**
 * The list's sentences `from`..`to` found in `fresh` (the page's text read again, text.js
 * sentencesOf, with no sentence dropped): { sentences: [new sentence for each, in order], indexes:
 * [where each is in fresh] }, or { problem } if any of them isn't certainly there:
 *   'absent': its message (by key) isn't on the page;
 *   'changed': its text isn't there any more;
 *   'ambiguous': it is, more than once, and nothing says which;
 *   'reordered': they're all there, but no longer in the same order or paragraphs.
 * `ranked`: the list holds every sentence of the text it came from (not a selection's), so the n-th
 * of a repeated sentence is the n-th on the page.
 */
export function relocate(list, from, to, fresh, { ranked = true } = {}) {
  const sentences = [];
  const indexes = [];
  let absent = false;
  for (let i = from; i <= to; i++) {
    const found = find(list, i, fresh, { ranked });
    if (found.problem === 'absent') {
      absent = true;
      continue;
    }
    if (found.problem) return { problem: found.problem };
    const bound = bind(list[i], fresh[found.index], found.offset);
    if (!bound) return { problem: 'changed' };
    sentences.push(bound);
    indexes.push(found.index);
  }
  if (absent) return { problem: 'absent' };
  for (let n = 1; n < indexes.length; n++) {
    const [a, b] = [list[from + n - 1], list[from + n]];
    const together = a.blockIndex === b.blockIndex && sameKey(a, b);
    const [fa, fb] = [fresh[indexes[n - 1]], fresh[indexes[n]]];
    if (indexes[n] <= indexes[n - 1] || (together && fa.blockIndex !== fb.blockIndex)) return { problem: 'reordered' };
  }
  return { sentences, indexes };
}
