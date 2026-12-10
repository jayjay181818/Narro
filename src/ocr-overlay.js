// Accessible Shadow-DOM screen-region selection overlay and target-image locator for offline OCR.
// Kept free of tesseract.js so the content script stays lean.

export const MIN_REGION_SIZE = 12;

/**
 * Clamps two viewport points into a positive `{ left, top, width, height }` rectangle inside `viewport`.
 */
export function normalizeRect(startX, startY, endX, endY, viewport) {
  const maxWidth = Math.max(0, Number(viewport?.width) || 0);
  const maxHeight = Math.max(0, Number(viewport?.height) || 0);
  const clampX = (x) => Math.max(0, Math.min(maxWidth, Number.isFinite(x) ? x : 0));
  const clampY = (y) => Math.max(0, Math.min(maxHeight, Number.isFinite(y) ? y : 0));
  const x1 = clampX(startX);
  const y1 = clampY(startY);
  const x2 = clampX(endX);
  const y2 = clampY(endY);
  const left = Math.round(Math.min(x1, x2));
  const top = Math.round(Math.min(y1, y2));
  const right = Math.round(Math.max(x1, x2));
  const bottom = Math.round(Math.max(y1, y2));
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * Waits two animation frames so DOM removal/scrolling finishes painting before captureVisibleTab.
 */
export function waitTwoFrames(win = window) {
  return new Promise((resolve) => {
    const raf = typeof win?.requestAnimationFrame === 'function'
      ? win.requestAnimationFrame.bind(win)
      : (fn) => setTimeout(fn, 0);
    raf(() => raf(() => resolve()));
  });
}

const OVERLAY_STYLE = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, 0.36);
    cursor: crosshair;
    user-select: none;
    touch-action: none;
    outline: none;
    font: 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .backdrop.dragging {
    background: transparent;
  }
  .hint {
    position: fixed;
    top: 16px;
    left: 50%;
    transform: translateX(-50%);
    padding: 8px 14px;
    border-radius: 999px;
    background: rgba(26, 25, 23, 0.9);
    color: #f7f6f2;
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    pointer-events: none;
    white-space: nowrap;
  }
  .selection {
    position: fixed;
    display: none;
    border: 2px solid #4fb56e;
    border-radius: 3px;
    box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.44), inset 0 0 0 1px rgba(255, 255, 255, 0.7);
    pointer-events: none;
  }
  .selection.active {
    display: block;
  }
  .dims {
    position: fixed;
    display: none;
    padding: 3px 8px;
    border-radius: 6px;
    background: rgba(26, 25, 23, 0.92);
    color: #f7f6f2;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
    white-space: nowrap;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
  }
  .dims.active {
    display: block;
  }
  @media (forced-colors: active) {
    .selection { border-color: Highlight; }
    .hint, .dims { background: Canvas; color: CanvasText; border: 1px solid CanvasText; }
  }
`;

/**
 * Displays a full-viewport Shadow-DOM drag-selection overlay.
 * Resolves to `{ left, top, width, height }` in viewport CSS pixels after removing the overlay and
 * waiting two animation frames (so the overlay is never in the screenshot), or `null` on Escape,
 * abort, or accidental clicks smaller than `minSize`.
 */
export function selectScreenRegion({
  doc = document,
  win = window,
  signal,
  minSize = MIN_REGION_SIZE,
  beforeWaitFrames,
} = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const previousFocus = doc.activeElement;
    const host = doc.createElement('div');
    host.id = 'ai-reader-ocr-overlay';
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;cursor:crosshair;';
    const root = host.attachShadow({ mode: 'closed' });

    const style = doc.createElement('style');
    style.textContent = OVERLAY_STYLE;
    const backdrop = doc.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Select a screen region to read aloud');
    backdrop.tabIndex = -1;

    const hint = doc.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Drag to select an area to read · Esc to cancel';

    const selection = doc.createElement('div');
    selection.className = 'selection';

    const dims = doc.createElement('div');
    dims.className = 'dims';
    dims.setAttribute('aria-hidden', 'true');

    backdrop.append(hint, selection, dims);
    root.append(style, backdrop);

    let done = false;
    let dragging = false;
    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let currentRect = null;

    const viewport = () => ({ width: win.innerWidth || 0, height: win.innerHeight || 0 });

    function updateVisual(rect) {
      currentRect = rect;
      selection.style.left = `${rect.left}px`;
      selection.style.top = `${rect.top}px`;
      selection.style.width = `${rect.width}px`;
      selection.style.height = `${rect.height}px`;
      selection.classList.add('active');
      backdrop.classList.add('dragging');

      dims.textContent = `${rect.width} × ${rect.height}`;
      dims.classList.add('active');
      const vp = viewport();
      const labelLeft = Math.max(8, Math.min(rect.left, Math.max(8, vp.width - 110)));
      const labelTop = rect.top + rect.height + 28 <= vp.height
        ? rect.top + rect.height + 8
        : Math.max(8, rect.top - 28);
      dims.style.left = `${labelLeft}px`;
      dims.style.top = `${labelTop}px`;
    }

    function teardown() {
      win.removeEventListener('keydown', onKeyDown, true);
      win.removeEventListener('pointermove', onPointerMove, true);
      win.removeEventListener('pointerup', onPointerUp, true);
      win.removeEventListener('pointercancel', onCancelEvent, true);
      win.removeEventListener('mousemove', onMouseMove, true);
      win.removeEventListener('mouseup', onMouseUp, true);
      signal?.removeEventListener('abort', onAbort);
      host.remove();
    }

    function cancel() {
      if (done) return;
      done = true;
      teardown();
      if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus({ preventScroll: true }); } catch {}
      }
      resolve(null);
    }

    function finishDrag(endX, endY) {
      if (done || !dragging) return;
      dragging = false;
      const rect = normalizeRect(startX, startY, endX, endY, viewport());
      done = true;
      teardown();
      if (rect.width < minSize || rect.height < minSize) {
        if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
          try { previousFocus.focus({ preventScroll: true }); } catch {}
        }
        resolve(null);
        return;
      }
      beforeWaitFrames?.();
      waitTwoFrames(win).then(() => resolve(rect));
    }

    function beginDrag(clientX, clientY, pointerId) {
      if (done || dragging) return;
      dragging = true;
      activePointerId = pointerId;
      startX = clientX;
      startY = clientY;
      updateVisual(normalizeRect(startX, startY, clientX, clientY, viewport()));
    }

    const onPointerDown = (e) => {
      if (e.button !== 0 || dragging) return;
      e.preventDefault();
      e.stopPropagation();
      backdrop.setPointerCapture?.(e.pointerId);
      beginDrag(e.clientX, e.clientY, e.pointerId ?? 'pointer');
    };
    const onPointerMove = (e) => {
      if (!dragging || (activePointerId !== 'pointer' && e.pointerId !== undefined && e.pointerId !== activePointerId)) return;
      e.preventDefault();
      updateVisual(normalizeRect(startX, startY, e.clientX, e.clientY, viewport()));
    };
    const onPointerUp = (e) => {
      if (!dragging || (activePointerId !== 'pointer' && e.pointerId !== undefined && e.pointerId !== activePointerId)) return;
      e.preventDefault();
      e.stopPropagation();
      finishDrag(e.clientX, e.clientY);
    };
    const onMouseDown = (e) => {
      if (e.button !== 0 || dragging) return;
      e.preventDefault();
      e.stopPropagation();
      beginDrag(e.clientX, e.clientY, 'mouse');
    };
    const onMouseMove = (e) => {
      if (!dragging || activePointerId !== 'mouse') return;
      e.preventDefault();
      updateVisual(normalizeRect(startX, startY, e.clientX, e.clientY, viewport()));
    };
    const onMouseUp = (e) => {
      if (!dragging || activePointerId !== 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      finishDrag(e.clientX, e.clientY);
    };
    const onCancelEvent = (e) => {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    };
    const onAbort = () => cancel();

    backdrop.addEventListener('pointerdown', onPointerDown);
    backdrop.addEventListener('mousedown', onMouseDown);
    backdrop.addEventListener('contextmenu', onCancelEvent);
    win.addEventListener('pointermove', onPointerMove, true);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('pointercancel', onCancelEvent, true);
    win.addEventListener('mousemove', onMouseMove, true);
    win.addEventListener('mouseup', onMouseUp, true);
    win.addEventListener('keydown', onKeyDown, true);
    signal?.addEventListener('abort', onAbort, { once: true });

    doc.documentElement.append(host);
    try { backdrop.focus({ preventScroll: true }); } catch {}
  });
}

// --- Image locator for "Read text in image" context menu ----------------------------------------

function resolveUrl(value, baseURI) {
  if (!value) return '';
  try {
    return new URL(value, baseURI).href;
  } catch {
    return String(value);
  }
}

/**
 * Whether `img` matches `srcUrl` reported by Chrome's context menu.
 */
export function imgMatchesUrl(img, srcUrl, baseURI = img?.ownerDocument?.baseURI) {
  if (!img || !srcUrl) return false;
  const target = resolveUrl(srcUrl, baseURI);
  const candidates = [img.currentSrc, img.src, img.getAttribute?.('src')]
    .filter(Boolean)
    .map((candidate) => resolveUrl(candidate, baseURI));
  return candidates.includes(target);
}

function visibleAreaInViewport(rect, viewport) {
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(viewport.width, rect.right);
  const bottom = Math.min(viewport.height, rect.bottom);
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function isUsableImg(img) {
  if (!img || !img.isConnected || img.tagName !== 'IMG') return false;
  if (img.closest?.('[hidden], #ai-reader-host, #ai-reader-ocr-overlay')) return false;
  if (img.checkVisibility && !img.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
  const box = img.getBoundingClientRect?.();
  return !!box && box.width >= 4 && box.height >= 4;
}

/**
 * Finds the `<img>` element for a "Read text in image" action.
 * Prefers `lastImage` (from the `contextmenu` listener) when it matches `srcUrl`, then searches the
 * document by `srcUrl` (preferring images currently visible in the viewport), and falls back to
 * `lastImage` if no URL match is found (e.g. dynamic/redirected URLs).
 */
export function findTargetImage(
  doc = document,
  { srcUrl = '', lastImage = null, viewport = { width: doc.defaultView?.innerWidth || 0, height: doc.defaultView?.innerHeight || 0 } } = {},
) {
  const baseURI = doc.baseURI || doc.defaultView?.location?.href;
  if (isUsableImg(lastImage) && (!srcUrl || imgMatchesUrl(lastImage, srcUrl, baseURI))) {
    return lastImage;
  }
  if (srcUrl) {
    const matches = [...doc.querySelectorAll('img')].filter((img) => isUsableImg(img) && imgMatchesUrl(img, srcUrl, baseURI));
    if (matches.length) {
      matches.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const visDiff = visibleAreaInViewport(rb, viewport) - visibleAreaInViewport(ra, viewport);
        if (visDiff !== 0) return visDiff;
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      return matches[0];
    }
  }
  return isUsableImg(lastImage) ? lastImage : null;
}

/**
 * Scrolls `img` into view if needed and returns its clamped visible viewport bounding rectangle
 * (`{ left, top, width, height }`), or `null` if it is not visible.
 */
export async function visibleImageRect(img, win = window) {
  if (!img || !img.isConnected) return null;
  const vpWidth = win.innerWidth || 0;
  const vpHeight = win.innerHeight || 0;
  let box = img.getBoundingClientRect();
  const outside = box.top < 0 || box.left < 0 || box.bottom > vpHeight || box.right > vpWidth;
  if (outside && typeof img.scrollIntoView === 'function') {
    img.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await waitTwoFrames(win);
    box = img.getBoundingClientRect();
  }
  const left = Math.max(0, Math.round(box.left));
  const top = Math.max(0, Math.round(box.top));
  const right = Math.min(vpWidth, Math.round(box.right));
  const bottom = Math.min(vpHeight, Math.round(box.bottom));
  const width = right - left;
  const height = bottom - top;
  if (width < 4 || height < 4) return null;
  return { left, top, width, height };
}
