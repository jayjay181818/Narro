// The parts of the reading display that need the page itself, shared by the content script and the
// settings page's preview: the colours a faded sentence is mixed from, and the reading ruler.
import { FORCED_COLOURS, isComputedColour, rulerColours } from './reading-display.js';
import { scrollPanes, shownBy } from './follow-scroll.js';

const TRANSPARENT = /^(?:transparent|rgba\(0, 0, 0, 0\)|.*\/ 0\))$/;

/**
 * The colours to fade `el`'s text with: its own text colour and the background behind it (the
 * nearest one that isn't transparent; the page's Canvas if none is).
 */
export function fadeColours(el) {
  const win = el?.ownerDocument?.defaultView ?? globalThis;
  const text = win.getComputedStyle(el).color;
  let background = 'Canvas';
  const next = (node) => node.assignedSlot || node.parentElement || (node.parentNode?.nodeType === 11 ? node.parentNode.host : null);
  for (let node = el; node && node.nodeType === 1; node = next(node)) {
    const colour = win.getComputedStyle(node).backgroundColor;
    if (colour && !TRANSPARENT.test(colour)) {
      background = colour;
      break;
    }
  }
  return isComputedColour(text) && isComputedColour(background) ? { text, background } : null;
}

const RULER_CSS = `
  :host { all: initial; }
  .band {
    position: fixed; left: 0; top: 0; width: 0; height: 0; box-sizing: border-box; pointer-events: none;
    border-top: 2px solid var(--edge); border-bottom: 2px solid var(--edge); background: var(--fill);
    border-radius: 3px; transition: transform .12s ease-out, height .12s ease-out;
  }
  .band[hidden] { display: none; }
  @media (prefers-reduced-motion: reduce) { .band { transition: none; } }
  /* Chrome would make the band's colours the system's: an outline in the highlight colour only. */
  @media ${FORCED_COLOURS} { .band { background: none; border-color: Highlight; } }
`;

/**
 * A reading ruler: a band across the line being read, as wide as its paragraph, drawn above the
 * page in a closed shadow root (the page's styles can't reach it, and it takes no clicks). It
 * follows the page as it scrolls. Returns { follow(range, block), style(display), hide(), remove() }.
 */
export function createRuler(parent = document.documentElement) {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.dataset.narroRuler = '';
  host.style.cssText = 'all: initial; position: fixed; inset: 0 auto auto 0; z-index: 2147483646; pointer-events: none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>${RULER_CSS}</style><div class="band" hidden></div>`;
  const band = root.querySelector('.band');
  let target = null; // { range, block, panes }: panes, the block's scroll panes (follow-scroll.js)
  let frame = 0;

  function place() {
    frame = 0;
    if (!target) return;
    const rects = target.range.getClientRects();
    const line = rects[0] ?? target.range.getBoundingClientRect();
    const column = target.block?.getBoundingClientRect() ?? line;
    // Out of view: off the page, or scrolled out of the pane it's in (a chat's).
    const shown = shownBy(target.panes, innerHeight);
    if (!line.height || line.bottom < shown.top || line.top > shown.bottom) {
      band.hidden = true;
      return;
    }
    const pad = Math.max(2, Math.round(line.height * 0.15));
    const left = Math.max(0, Math.min(column.left, line.left) - 8);
    const right = Math.min(document.documentElement.clientWidth, Math.max(column.right, line.right) + 8);
    band.style.width = `${Math.max(0, right - left)}px`;
    band.style.height = `${line.height + pad * 2}px`;
    band.style.transform = `translate(${left}px, ${line.top - pad}px)`;
    band.hidden = false;
  }
  const schedule = () => {
    if (!frame && target) frame = requestAnimationFrame(place);
  };

  addEventListener('scroll', schedule, { capture: true, passive: true });
  addEventListener('resize', schedule, { passive: true });
  // The paragraph's lines move without a scroll or resize when its text is restyled (the reader
  // view's size and spacing) or a font loads: it changes size then.
  const reflow = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  let watched = null;

  return {
    /** Puts the band over the first line of `range`, as wide as `block` (an element). */
    follow(range, block) {
      if (!host.isConnected) parent.append(host);
      target = { range, block, panes: block === target?.block ? target.panes : (block ? scrollPanes(block) : []) };
      if (block !== watched) {
        reflow?.disconnect();
        if (block) reflow?.observe(block);
        watched = block;
      }
      place();
    },
    /** Takes the band's colours from the reading display's choices. */
    style(display) {
      const { fill, edge } = rulerColours(display);
      band.style.setProperty('--fill', fill);
      band.style.setProperty('--edge', edge);
    },
    hide() {
      target = null;
      reflow?.disconnect();
      watched = null;
      band.hidden = true;
    },
    remove() {
      target = null;
      reflow?.disconnect();
      removeEventListener('scroll', schedule, { capture: true });
      removeEventListener('resize', schedule);
      host.remove();
    },
  };
}
