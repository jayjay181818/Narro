// The text a page reads by itself, without a selection: for Play and the reading queue (and the
// clips fetched ahead of it), for an export and for reader view alike, so they never differ.
//
// On a chat site (chat.js), its messages. Elsewhere, the article (text.js findContentRoot). Never
// text being typed (a message or comment draft, however long) or visually hidden text (screen-
// reader copies and labels). Text in an editor is read when the reader says so, by selecting it, or
// when the page itself is the editor: in design mode, or with the whole page open for editing (an
// editor in part of the page, however large, is read by selecting its text).

import { chatSite, messageBodies, readOptions } from './chat.js';
import { EDITABLE, extractBlocks, findContentRoot } from './text.js';

const isShown = (el) => !el.closest('[hidden], [aria-hidden="true"]') && (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true }));

// On a chat site whose messages weren't found (a conversation still loading, a page that isn't one,
// a design Tellry doesn't know yet): its main region's text (its article, if it holds one), if it has
// one; never the rest of the app (conversation lists and menus that aren't marked as navigation).
function chatFallback(doc) {
  const main = [...doc.querySelectorAll('main, [role="main"]')].find((el) => !el.closest(EDITABLE) && isShown(el));
  if (!main) return [];
  const root = findContentRoot(doc, { skipEditable: true });
  return [main.contains(root) ? root : main];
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
    const roots = bodies.length ? bodies : chatFallback(doc);
    return { blocks: extractBlocks(roots, options), roots, options, site, chat: bodies.length > 0 };
  }
  const root = findContentRoot(doc, { skipEditable: true });
  const editing = doc.designMode === 'on' || !!root.closest(EDITABLE);
  const options = editing ? { skipClipped: true } : { skipEditable: true, skipClipped: true };
  return { blocks: extractBlocks(root, options), roots: [root], options, site: null, chat: false };
}
