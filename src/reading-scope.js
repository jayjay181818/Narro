// The text a page reads by itself, without a selection: for Play and the reading queue (and the
// clips fetched ahead of it), for an export and for reader view alike, so they never differ.
//
// On a chat site (chat.js), its messages. Elsewhere, the article (text.js findContentRoot). Never
// text being typed (a message or comment draft) or visually hidden text (screen-reader copies and
// labels); except that a page that's mostly an editor's text (a note open for editing, a page in
// design mode) is read as before, since that text is its article.

import { chatSite, messageBodies, readOptions } from './chat.js';
import { EDITABLE, extractBlocks, findContentRoot } from './text.js';

const isShown = (el) => !el.closest('[hidden], [aria-hidden="true"]') && (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true }));
const letters = (blocks) => blocks.reduce((sum, block) => sum + block.text.trim().length, 0);

// How much shown text the page's text boxes hold, each counted once.
function editableLetters(doc) {
  let sum = 0;
  for (const el of doc.body.querySelectorAll(EDITABLE)) {
    if (el.parentElement?.closest(EDITABLE) || !isShown(el)) continue;
    sum += el.textContent.trim().length;
  }
  return sum;
}

/**
 * The page's own text: { blocks (text.js extractBlocks), roots, options (how they were read: see
 * text.js isSkipped), site (chat.js, or null), chat (whether its messages were found) }.
 */
export function automaticText(doc = document, location = doc.defaultView?.location) {
  const site = chatSite(location);
  if (site) {
    const options = readOptions(site);
    const bodies = messageBodies(doc, site);
    const roots = bodies.length ? bodies : [findContentRoot(doc, { skipEditable: true })];
    return { blocks: extractBlocks(roots, options), roots, options, site, chat: bodies.length > 0 };
  }
  const options = { skipEditable: true, skipClipped: true };
  const root = findContentRoot(doc, { skipEditable: true });
  const editing = doc.designMode === 'on' || !!root.closest(EDITABLE);
  if (!editing) {
    const blocks = extractBlocks(root, options);
    if (editableLetters(doc) <= letters(blocks)) return { blocks, roots: [root], options, site: null, chat: false };
  }
  const whole = findContentRoot(doc);
  const read = { skipClipped: true };
  return { blocks: extractBlocks(whole, read), roots: [whole], options: read, site: null, chat: false };
}
