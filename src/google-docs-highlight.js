// In-editor sentence highlighting for Google Docs' canvas editor.
//
// Speech always comes from Docs' plain-text export (google-docs.js) so words are exact. To highlight
// the current sentence visually on the document canvas without extra permissions or modifying Docs'
// DOM/clipboard, this module aligns the spoken sentence's words to visible page geometry using:
//   1. Tier 1 (0 ms): Google Docs' annotated-canvas SVG <rect aria-label="..."> runs when present.
//   2. Tier 2 (local offline OCR): canvas.kix-canvas-tile-content read directly on the same origin
//      and indexed by Tellry's bundled Tesseract worker (ocr-page-image), cached per tile by a
//      lightweight canvas thumbnail signature so edits/zooms invalidate cleanly.
//
// Highlight boxes are rendered inside a pointer-events:none closed Shadow DOM overlay mounted on the
// matched .kix-page-paginated tile so highlights scroll natively with the document and never block
// typing, clicking, or selection.

import { layoutParagraphs } from './kindle-text.js';
import { LINE_GREEN, SENTENCE_STYLES, displayOf } from './reading-display.js';

const NON_WORD = /[^\p{L}\p{N}]+/gu;
const MAX_TILES_PER_SCAN = 2;
const MAX_CANVAS_PIXELS = 16_000_000;

/** Normalizes a token for resilient matching across plain-text export and OCR/SVG labels. */
export function normalizeToken(value) {
  return String(value ?? '').toLowerCase().replace(NON_WORD, '');
}

/** Splits text into non-empty normalized tokens. */
export function tokenizeForMatch(text) {
  return String(text ?? '')
    .split(/\s+/)
    .map(normalizeToken)
    .filter(Boolean);
}

// Fast edit-distance <= 1 check for words of length >= 4 (covers common OCR confusions like l/1/I).
function nearToken(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length < 4 || b.length < 4) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++diffs > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return diffs + (a.length - i) + (b.length - j) <= 1;
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

/**
 * Converts OCR paragraphs ({ words: [{ text, box: { x0, y0, x1, y1 } }] }) into normalized
 * 0..1 page-fraction word boxes in reading order.
 */
export function ocrWordsFromParagraphs(paragraphs, width, height) {
  if (!Array.isArray(paragraphs) || !paragraphs.length || !(width > 0) || !(height > 0)) return [];
  const ordered = layoutParagraphs(paragraphs);
  const words = [];
  for (const para of ordered) {
    for (const word of para.words || []) {
      const box = word.box;
      if (!box || !(box.x1 > box.x0) || !(box.y1 > box.y0)) continue;
      const parts = String(word.text || '').split(/\s+/).filter(Boolean);
      if (!parts.length) continue;
      const totalChars = parts.reduce((sum, part) => sum + Math.max(1, part.length), 0);
      let cursor = box.x0;
      const span = box.x1 - box.x0;
      for (const raw of parts) {
        const share = Math.max(1, raw.length) / totalChars;
        const next = cursor + span * share;
        const norm = normalizeToken(raw);
        if (norm) {
          words.push({
            raw,
            norm,
            left: clamp01(cursor / width),
            top: clamp01(box.y0 / height),
            right: clamp01(next / width),
            bottom: clamp01(box.y1 / height),
          });
        }
        cursor = next;
      }
    }
  }
  return words;
}

/**
 * Extracts normalized 0..1 page-fraction word boxes from Google Docs annotated-canvas SVG
 * `<rect aria-label="...">` elements inside `pageEl`, if present.
 */
export function svgWordsFromPage(pageEl) {
  if (!pageEl?.querySelectorAll) return [];
  const rects = [...pageEl.querySelectorAll('svg rect[aria-label]')];
  if (!rects.length) return [];
  const pageBox = pageEl.getBoundingClientRect?.();
  const pageW = pageBox?.width || parseFloat(pageEl.style?.width) || 0;
  const pageH = pageBox?.height || parseFloat(pageEl.style?.height) || 0;
  if (!(pageW > 0) || !(pageH > 0)) return [];

  const words = [];
  for (const rect of rects) {
    const label = rect.getAttribute('aria-label');
    if (!label || !label.trim()) continue;
    const rb = rect.getBoundingClientRect?.();
    let x0;
    let y0;
    let w;
    let h;
    if (rb && rb.width > 0 && rb.height > 0) {
      x0 = rb.left - pageBox.left;
      y0 = rb.top - pageBox.top;
      w = rb.width;
      h = rb.height;
    } else {
      x0 = parseFloat(rect.getAttribute('x') || '0');
      y0 = parseFloat(rect.getAttribute('y') || '0');
      w = parseFloat(rect.getAttribute('width') || '0');
      h = parseFloat(rect.getAttribute('height') || '0');
    }
    if (!(w > 0) || !(h > 0)) continue;
    const tokens = label.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const totalWeight = tokens.reduce((sum, token) => sum + token.length, 0) + Math.max(0, tokens.length - 1) * 0.45;
    let pos = 0;
    for (let i = 0; i < tokens.length; i++) {
      const raw = tokens[i];
      const norm = normalizeToken(raw);
      const startFrac = pos / totalWeight;
      const endFrac = (pos + raw.length) / totalWeight;
      if (norm) {
        words.push({
          raw,
          norm,
          left: clamp01((x0 + w * startFrac) / pageW),
          top: clamp01(y0 / pageH),
          right: clamp01((x0 + w * endFrac) / pageW),
          bottom: clamp01((y0 + h) / pageH),
        });
      }
      pos += raw.length + 0.45;
    }
  }
  return words;
}

/**
 * Merges consecutive matched word boxes on the same visual line into padded highlight rectangles
 * `{ left, top, width, height }` in 0..1 page fractions.
 */
export function mergeWordRects(words) {
  if (!words?.length) return [];
  const lines = [];
  for (const w of words) {
    const prev = lines.at(-1);
    const h = w.bottom - w.top;
    if (prev) {
      const ph = prev.bottom - prev.top;
      const overlap = Math.min(prev.bottom, w.bottom) - Math.max(prev.top, w.top);
      const sameRow = overlap >= Math.min(ph, h) * 0.35 && w.left >= prev.left - 0.04;
      if (sameRow) {
        prev.left = Math.min(prev.left, w.left);
        prev.top = Math.min(prev.top, w.top);
        prev.right = Math.max(prev.right, w.right);
        prev.bottom = Math.max(prev.bottom, w.bottom);
        continue;
      }
    }
    lines.push({ left: w.left, top: w.top, right: w.right, bottom: w.bottom });
  }
  const padX = 0.0025;
  const padY = 0.0018;
  return lines.map((line) => {
    const left = clamp01(line.left - padX);
    const top = clamp01(line.top - padY);
    const right = clamp01(line.right + padX);
    const bottom = clamp01(line.bottom + padY);
    return { left, top, width: Math.max(0.004, right - left), height: Math.max(0.006, bottom - top) };
  });
}

function scoreAlignment(needle, haystack, startIndex) {
  let hi = startIndex;
  let score = 0;
  let matchedCount = 0;
  const matchedIndexes = [];
  const maxGap = 3;

  for (let ni = 0; ni < needle.length; ni++) {
    const target = needle[ni];
    let foundAt = -1;
    let foundWeight = 0;
    let consumed = 1;

    const limit = Math.min(haystack.length, hi + 1 + (matchedCount ? maxGap : 0));
    for (let k = hi; k < limit; k++) {
      const cand = haystack[k].norm;
      if (cand === target) {
        foundAt = k;
        foundWeight = 1;
        consumed = 1;
        break;
      }
      // Line-break hyphenated word split across two OCR tokens: "inter-" + "esting" -> "interesting".
      if (k + 1 < haystack.length && `${cand}${haystack[k + 1].norm}` === target) {
        foundAt = k;
        foundWeight = 0.95;
        consumed = 2;
        break;
      }
      if (nearToken(cand, target) && foundWeight < 0.75) {
        foundAt = k;
        foundWeight = 0.75;
        consumed = 1;
      }
    }

    if (foundAt >= 0) {
      for (let c = 0; c < consumed; c++) matchedIndexes.push(foundAt + c);
      score += foundWeight;
      matchedCount++;
      hi = foundAt + consumed;
    } else if (!matchedCount) {
      return null;
    }
  }

  if (!matchedIndexes.length) return null;
  const ratio = score / needle.length;
  const minRatio = needle.length <= 2 ? 0.95 : needle.length <= 4 ? 0.72 : 0.62;
  if (ratio < minRatio) return null;
  const start = matchedIndexes[0];
  const end = matchedIndexes.at(-1);
  // Reject wildly stretched spans that accidentally hop across unrelated paragraphs.
  if (end - start + 1 > Math.max(needle.length * 2 + 4, 8)) return null;
  return { start, end, ratio, score, matchedIndexes };
}

/**
 * Aligns `sentenceText` to `pageWords` (from `svgWordsFromPage` or `ocrWordsFromParagraphs`).
 * Prefers matches at or after `startFrom` so repeated sentences follow document order, falling
 * back to earlier positions if the reader jumped backwards. Returns `{ start, end, words, rects }`
 * or `null`.
 */
export function matchSentenceWords(sentenceText, pageWords, { startFrom = 0 } = {}) {
  const needle = tokenizeForMatch(sentenceText);
  if (!needle.length || !Array.isArray(pageWords) || !pageWords.length) return null;

  const searchRange = (from, to) => {
    let best = null;
    for (let i = from; i < to; i++) {
      const first = pageWords[i].norm;
      if (first !== needle[0] && !nearToken(first, needle[0])
        && !(i + 1 < pageWords.length && `${first}${pageWords[i + 1].norm}` === needle[0])) {
        continue;
      }
      const attempt = scoreAlignment(needle, pageWords, i);
      if (!attempt) continue;
      if (!best || attempt.ratio > best.ratio + 0.05) {
        best = attempt;
        if (best.ratio >= 0.99) break;
      }
    }
    return best;
  };

  const clampedStart = Math.max(0, Math.min(startFrom, pageWords.length));
  const best = searchRange(clampedStart, pageWords.length) || (clampedStart > 0 ? searchRange(0, clampedStart) : null);
  if (!best) return null;
  const words = pageWords.slice(best.start, best.end + 1);
  return { start: best.start, end: best.end, words, rects: mergeWordRects(words) };
}

function canvasThumbnail(canvas) {
  try {
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h || w * h > MAX_CANVAS_PIXELS) return null;
    const thumb = canvas.ownerDocument.createElement('canvas');
    thumb.width = 32;
    thumb.height = 32;
    const ctx = thumb.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, 32, 32);
    return `${w}x${h}:${thumb.toDataURL('image/png')}`;
  } catch {
    return null;
  }
}

function canvasPng(canvas) {
  try {
    if (!canvas.width || !canvas.height || canvas.width * canvas.height > MAX_CANVAS_PIXELS) return null;
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

function overlayCss(display) {
  const style = displayOf(display);
  const rgb = SENTENCE_STYLES[style.sentence];
  const rule = rgb
    ? `background: rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.38); mix-blend-mode: multiply; border-radius: 3px;`
    : `background: transparent; border-bottom: 2.5px solid rgb(${LINE_GREEN[0]}, ${LINE_GREEN[1]}, ${LINE_GREEN[2]});`;
  return `
    :host { all: initial; position: absolute; inset: 0; pointer-events: none; z-index: 5; contain: layout style; }
    .layer { position: absolute; inset: 0; pointer-events: none; }
    .hl { position: absolute; box-sizing: border-box; pointer-events: none; ${rule} }
    @media (forced-colors: active) {
      .hl { background: transparent; mix-blend-mode: normal; border: 2px solid Highlight; border-radius: 2px; }
    }
  `;
}

/**
 * Finds Google Docs page containers (`.kix-page-paginated`, or parent containers of
 * `canvas.kix-canvas-tile-content`), sorted by vertical distance from the viewport centre.
 */
export function findDocsPages(doc = document) {
  let pages = [...doc.querySelectorAll('.kix-page-paginated')];
  if (!pages.length) {
    const canvases = [...doc.querySelectorAll('canvas.kix-canvas-tile-content')];
    pages = [...new Set(canvases.map((c) => c.parentElement).filter(Boolean))];
  }
  const win = doc.defaultView;
  const viewH = win?.innerHeight || 900;
  const mid = viewH / 2;
  return pages
    .map((pageEl) => {
      const box = pageEl.getBoundingClientRect?.() ?? { top: 0, bottom: 0, width: 0, height: 0 };
      const visible = box.bottom > -viewH * 0.5 && box.top < viewH * 1.5;
      const dist = Math.abs((box.top + box.bottom) / 2 - mid);
      return { pageEl, box, visible, dist };
    })
    .filter(({ box }) => box.width > 50 && box.height > 50)
    .sort((a, b) => Number(b.visible) - Number(a.visible) || a.dist - b.dist)
    .map(({ pageEl }) => pageEl);
}

/**
 * Creates a Google Docs in-editor canvas highlighter.
 * `send(msg)` sends messages to Tellry's background script (`ocr-page-image`, `ocr-cancel`).
 */
export function createDocsHighlighter({
  send,
  getDisplay = () => displayOf(),
  autoScroll = () => true,
  reducedMotion = () => false,
  doc = document,
} = {}) {
  const ocrCache = new WeakMap(); // canvas -> { signature, words }
  const inflight = new WeakMap(); // canvas -> Promise<words>
  let activeOverlay = null; // { host, pageEl, styleEl, layerEl }
  let activeRequestId = '';
  let highlightSeq = 0;
  let lastMatch = null; // { pageEl, sentenceIndex, startWord, endWord }

  function matchStartFor(pageEl, sentenceIndex) {
    if (!lastMatch || lastMatch.pageEl !== pageEl) return 0;
    if (sentenceIndex > lastMatch.sentenceIndex) return lastMatch.endWord + 1;
    if (sentenceIndex === lastMatch.sentenceIndex) return lastMatch.startWord;
    return 0;
  }

  function ensureOverlay(pageEl) {
    if (activeOverlay && activeOverlay.pageEl === pageEl && activeOverlay.host.isConnected) {
      activeOverlay.styleEl.textContent = overlayCss(getDisplay());
      return activeOverlay;
    }
    removeOverlay();
    const host = doc.createElement('div');
    host.dataset.narroDocsOverlay = 'true';
    host.setAttribute('aria-hidden', 'true');
    const root = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const styleEl = doc.createElement('style');
    styleEl.textContent = overlayCss(getDisplay());
    const layerEl = doc.createElement('div');
    layerEl.className = 'layer';
    root.append(styleEl, layerEl);
    pageEl.append(host);
    activeOverlay = { host, pageEl, styleEl, layerEl };
    return activeOverlay;
  }

  function removeOverlay() {
    if (!activeOverlay) return;
    activeOverlay.host.remove();
    activeOverlay = null;
  }

  function scrollMatchIntoView(pageEl, rects) {
    if (!rects.length || !autoScroll()) return;
    const scroller = doc.querySelector('.kix-appview-editor');
    const pageBox = pageEl.getBoundingClientRect?.();
    if (!pageBox || !(pageBox.height > 0)) return;
    const first = rects[0];
    const targetTop = pageBox.top + first.top * pageBox.height;
    const targetBottom = pageBox.top + (first.top + first.height) * pageBox.height;
    if (scroller && typeof scroller.scrollBy === 'function') {
      const view = scroller.getBoundingClientRect?.();
      if (!view || !(view.height > 0)) return;
      const topLimit = view.top + view.height * 0.14;
      const bottomLimit = view.top + view.height * 0.82;
      if (targetTop >= topLimit && targetBottom <= bottomLimit) return;
      const delta = targetTop - (view.top + view.height * 0.35);
      scroller.scrollBy({ top: delta, behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
  }

  function paint(pageEl, rects, { scroll = true } = {}) {
    if (!rects.length) {
      removeOverlay();
      return;
    }
    const { layerEl } = ensureOverlay(pageEl);
    const nodes = rects.map((r) => {
      const div = doc.createElement('div');
      div.className = 'hl';
      div.style.left = `${(r.left * 100).toFixed(3)}%`;
      div.style.top = `${(r.top * 100).toFixed(3)}%`;
      div.style.width = `${(r.width * 100).toFixed(3)}%`;
      div.style.height = `${(r.height * 100).toFixed(3)}%`;
      return div;
    });
    layerEl.replaceChildren(...nodes);
    if (scroll) scrollMatchIntoView(pageEl, rects);
  }

  function cancelPendingOcr() {
    if (!activeRequestId) return;
    const id = activeRequestId;
    activeRequestId = '';
    send?.({ type: 'ocr-cancel', requestId: id })?.catch?.(() => {});
  }

  async function indexCanvasPage(pageEl, precomputed = null) {
    const canvas = precomputed?.canvas ?? (pageEl.querySelector('canvas.kix-canvas-tile-content') || pageEl.querySelector('canvas'));
    if (!canvas || !send) return [];
    const sig = precomputed?.sig ?? canvasThumbnail(canvas);
    if (!sig) return [];
    const cached = ocrCache.get(canvas);
    if (cached && cached.signature === sig) return cached.words;
    if (inflight.has(canvas)) return inflight.get(canvas);

    const dataUrl = canvasPng(canvas);
    if (!dataUrl) return [];
    const requestId = globalThis.crypto?.randomUUID?.() ?? `gdoc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activeRequestId = requestId;
    const job = Promise.resolve(send({ type: 'ocr-page-image', requestId, dataUrl }))
      .then((res) => {
        if (activeRequestId === requestId) activeRequestId = '';
        if (!res || res.error || !Array.isArray(res.paragraphs)) return [];
        const words = ocrWordsFromParagraphs(res.paragraphs, res.width || canvas.width, res.height || canvas.height);
        ocrCache.set(canvas, { signature: sig, words });
        return words;
      }, () => {
        if (activeRequestId === requestId) activeRequestId = '';
        return [];
      })
      .finally(() => {
        if (inflight.get(canvas) === job) inflight.delete(canvas);
      });
    inflight.set(canvas, job);
    return job;
  }

  function tryCachedOrSvg(pages, sentenceText, sentenceIndex) {
    for (const pageEl of pages) {
      const startFrom = matchStartFor(pageEl, sentenceIndex);
      // Tier 1: instant SVG annotated canvas rects when present.
      const svgWords = svgWordsFromPage(pageEl);
      if (svgWords.length) {
        const hit = matchSentenceWords(sentenceText, svgWords, { startFrom });
        if (hit) return { pageEl, hit };
        continue;
      }
      // Tier 2: cached local OCR boxes for this canvas tile (verified by thumbnail signature).
      const canvas = pageEl.querySelector('canvas.kix-canvas-tile-content') || pageEl.querySelector('canvas');
      if (!canvas) continue;
      const cached = ocrCache.get(canvas);
      if (!cached) continue;
      const sig = canvasThumbnail(canvas);
      if (sig && cached.signature === sig) {
        const hit = matchSentenceWords(sentenceText, cached.words, { startFrom });
        if (hit) return { pageEl, hit };
      }
    }
    return null;
  }

  async function highlight(sentenceIndex, sentences, { scroll = true } = {}) {
    const seq = ++highlightSeq;
    const sentence = sentences?.[sentenceIndex];
    if (!sentence?.text) {
      removeOverlay();
      return false;
    }
    const pages = findDocsPages(doc);
    if (!pages.length) {
      removeOverlay();
      return false;
    }

    // Fast path: SVG annotated canvas or already-cached OCR tile (0 ms).
    const immediate = tryCachedOrSvg(pages, sentence.text, sentenceIndex);
    if (immediate) {
      lastMatch = {
        pageEl: immediate.pageEl,
        sentenceIndex,
        startWord: immediate.hit.start,
        endWord: immediate.hit.end,
      };
      paint(immediate.pageEl, immediate.hit.rects, { scroll });
      return true;
    }

    // Background path: yield a turn so speech starts before canvas.toDataURL/OCR work begins.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (seq !== highlightSeq) return false;
    let scanned = 0;
    for (const pageEl of pages) {
      if (seq !== highlightSeq) return false;
      if (svgWordsFromPage(pageEl).length) continue;
      const canvas = pageEl.querySelector('canvas.kix-canvas-tile-content') || pageEl.querySelector('canvas');
      if (!canvas) continue;
      const sig = canvasThumbnail(canvas);
      if (!sig) continue;
      // Already-cached tiles were checked in tryCachedOrSvg above; never spend the new-OCR budget on them.
      const cached = ocrCache.get(canvas);
      if (cached && cached.signature === sig) continue;
      if (scanned >= MAX_TILES_PER_SCAN) break;
      scanned++;
      const words = await indexCanvasPage(pageEl, { canvas, sig });
      if (seq !== highlightSeq) return false;
      if (!words.length) continue;
      const startFrom = matchStartFor(pageEl, sentenceIndex);
      const hit = matchSentenceWords(sentence.text, words, { startFrom });
      if (hit) {
        lastMatch = { pageEl, sentenceIndex, startWord: hit.start, endWord: hit.end };
        paint(pageEl, hit.rects, { scroll });
        return true;
      }
    }

    if (seq === highlightSeq) removeOverlay();
    return false;
  }

  function refreshStyle() {
    if (activeOverlay) activeOverlay.styleEl.textContent = overlayCss(getDisplay());
  }

  function clear() {
    highlightSeq++;
    cancelPendingOcr();
    lastMatch = null;
    removeOverlay();
  }

  return { highlight, refreshStyle, clear };
}
