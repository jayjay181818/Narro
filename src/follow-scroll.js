// Keeping the text being read in view (settings.autoScroll). An article scrolls with the page; a
// chat's messages scroll inside a pane of a page that doesn't scroll at all, so the nearest panes
// around the text are scrolled, innermost first, then the page.
//
// It stays still where it can: nothing moves while the text is in its band (away from the edges,
// and above the player); reading starts where the reader is looking without a jump; a sentence
// taller than the band is brought in once, by its first line, and then followed line by line as
// its words are read; and the same place isn't asked for twice while a smooth scroll gets there.

const SCROLLS = /^(auto|scroll|overlay)$/;
// The page's band (as Tellry has always kept it): 80px from the top, 160 from the bottom (the player).
const PAGE_TOP = 80;
const PAGE_BOTTOM = 160;
const PANE_MARGIN = 80; // at most, for a pane: a short one keeps less
const SAME_PLACE = 4; // px: a scroll asked for again within this of the last isn't asked for
const SETTLE_MS = 1000; // how long a smooth scroll is given to get there

const nextParent = (at) => at.assignedSlot || at.parentElement || (at.parentNode?.nodeType === 11 ? at.parentNode.host : null);

/** The elements around `el` that scroll vertically, innermost first (the page itself isn't one). */
export function scrollPanes(el, cache = null) {
  const panes = [];
  const doc = el?.ownerDocument;
  const win = doc?.defaultView;
  if (!win) return panes;
  for (let at = el; at && at !== doc.body && at !== doc.documentElement; at = nextParent(at)) {
    let scrolls = cache?.get(at);
    if (scrolls === undefined) {
      scrolls = at.scrollHeight > at.clientHeight + 1 && SCROLLS.test(win.getComputedStyle(at).overflowY);
      cache?.set(at, scrolls);
    }
    if (scrolls) panes.push(at);
  }
  return panes;
}

// The part of the viewport a pane shows ({ top, bottom }), inside its borders.
function paneBox(pane, view) {
  const rect = pane.getBoundingClientRect();
  const top = rect.top + (pane.clientTop || 0);
  return { top: Math.max(view.top, top), bottom: Math.min(view.bottom, top + pane.clientHeight) };
}

/** The part of the viewport ({ top, bottom }) the panes `panes` (scrollPanes) all show. */
export function shownBy(panes, viewportHeight) {
  const view = { top: 0, bottom: viewportHeight };
  let box = view;
  for (const pane of panes) {
    const shown = paneBox(pane, view);
    box = { top: Math.max(box.top, shown.top), bottom: Math.min(box.bottom, shown.bottom) };
  }
  return box;
}

/** The part of the viewport where text inside `el` can be seen: the viewport, cut by its panes. */
export function visibleBox(el, cache = null) {
  return shownBy(el ? scrollPanes(el, cache) : [], el?.ownerDocument?.defaultView?.innerHeight ?? 0);
}

/**
 * Where text is kept in a box ({ top, bottom }, viewport coordinates): the page's band, or a pane's,
 * whose margins shrink with it, and which keeps clear of the player at the foot of the viewport.
 * A band too small for a line of text (`line` px) is the whole box.
 */
export function readingBand(box, { page, viewportHeight, line = 0 }) {
  if (page) return { top: box.top + PAGE_TOP, bottom: box.bottom - PAGE_BOTTOM };
  const margin = Math.min(PANE_MARGIN, (box.bottom - box.top) * 0.15);
  const band = { top: box.top + margin, bottom: Math.min(box.bottom - margin, viewportHeight - PAGE_BOTTOM) };
  return band.bottom - band.top < line * 2 ? box : band;
}

const within = (rect, band) => rect.top >= band.top && rect.bottom <= band.bottom;

/**
 * How far to scroll a box so the text is in its band (positive: down), or 0. `whole`: the sentence's
 * rect; `line`: its first line, or with `word` the line of the word being read, which is followed
 * only in a sentence taller than the band (one that fits is kept in it as a whole, when it starts).
 * `gentle`: reading starts or jumps here: if that line can be seen at all, nothing moves. Brought
 * in, the text goes a third of the way down the box.
 */
export function scrollDelta({ whole, line = whole, box, band, gentle = false, word = false }) {
  if (gentle && within(line, box)) return 0;
  const goal = box.top + (box.bottom - box.top) / 3;
  const fits = whole.bottom - whole.top <= band.bottom - band.top;
  if (word) return fits || within(line, band) ? 0 : line.top - goal;
  if (fits ? within(whole, band) : within(line, band)) return 0;
  return (fits ? whole.top : line.top) - goal;
}

const rectOf = (r) => ({ top: r.top, bottom: r.bottom });
const shift = (r, by) => ({ top: r.top - by, bottom: r.bottom - by });
const asked = new WeakMap(); // pane (or the window) -> { top, at }: the last scroll asked of it

// Scrolls `target` (a pane, or the window) to `top`, unless it's there or was just asked to go there.
// Returns how far it will move.
function scrollTo(target, top, behavior, isPage) {
  const doc = isPage ? target.document : target.ownerDocument;
  const now = target === doc?.defaultView ? target.scrollY : target.scrollTop;
  const max = isPage ? (doc.scrollingElement?.scrollHeight ?? doc.documentElement.scrollHeight) - target.innerHeight
    : target.scrollHeight - target.clientHeight;
  const reversed = !isPage && doc.defaultView.getComputedStyle(target).flexDirection === 'column-reverse';
  const limit = Math.max(0, max);
  const goal = Math.round(reversed ? Math.max(-limit, Math.min(0, top)) : Math.max(0, Math.min(limit, top)));
  if (Math.abs(goal - now) < 2) return 0;
  const last = asked.get(target);
  const time = performance.now();
  if (behavior === 'smooth' && last?.behavior === 'smooth' && Math.abs(last.top - goal) < SAME_PLACE && time - last.at < SETTLE_MS) return goal - now;
  asked.set(target, { top: goal, at: time, behavior });
  if (typeof target.scrollTo === 'function') target.scrollTo({ top: goal, behavior });
  else if (!isPage) target.scrollTop = goal;
  return goal - now;
}

/**
 * Brings the text `range` (inside the element `el`) into view, as scrollDelta says, in each pane
 * around it and then the page. `sentence`: the Range of the sentence when `range` is the word being
 * read in it. `reduced`: the reader asked for less motion, so it jumps rather than glides.
 */
export function keepInView(range, el, { gentle = false, sentence = null, reduced = false, stillReading = null } = {}) {
  const win = el?.ownerDocument?.defaultView;
  if (!range || !win) return;
  const word = !!sentence;
  const rects = range.getClientRects?.() ?? [];
  let whole = rectOf((sentence ?? range).getBoundingClientRect());
  let line = rectOf(rects[0] ?? range.getBoundingClientRect());
  if (!(whole.bottom > whole.top) && !(line.bottom > line.top)) return; // not laid out: nothing to follow
  const panes = scrollPanes(el);
  const visible = shownBy(panes, win.innerHeight);
  // A virtualised chat can cancel a smooth jump and pin the reader to the bottom.
  // Go directly to an offscreen starting line. Keep normal tracking smooth once there.
  const jump = gentle && (line.bottom <= visible.top || line.top >= visible.bottom);
  const behavior = win.document.hidden || jump ? 'instant' : reduced ? 'auto' : 'smooth';
  const height = line.bottom - line.top;
  const view = { top: 0, bottom: win.innerHeight };
  for (const pane of panes) {
    const box = paneBox(pane, view);
    if (!(box.bottom > box.top)) continue;
    const band = readingBand(box, { page: false, viewportHeight: win.innerHeight, line: height });
    const delta = scrollDelta({ whole, line, box, band, gentle, word });
    if (!delta) continue;
    const moved = scrollTo(pane, pane.scrollTop + delta, behavior, false);
    whole = shift(whole, moved);
    line = shift(line, moved);
  }
  const band = readingBand(view, { page: true, viewportHeight: win.innerHeight, line: height });
  const delta = scrollDelta({ whole, line, box: view, band, gentle, word });
  if (delta) scrollTo(win, win.scrollY + delta, behavior, true);
  if (jump && stillReading) {
    // A chat may pin itself to the latest message just after our jump. Check once after
    // its handlers settle, yielding immediately to anyone navigating the page.
    const interaction = new win.AbortController();
    const cancel = () => interaction.abort();
    for (const event of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
      win.addEventListener(event, cancel, { capture: true, passive: true, signal: interaction.signal });
    }
    win.setTimeout(() => {
      const interrupted = interaction.signal.aborted;
      cancel();
      if (!interrupted && el.isConnected && stillReading()) keepInView(range, el, { gentle: true, reduced });
    }, 180);
  }
}
