import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  createDocsHighlighter,
  findDocsPages,
  matchSentenceWords,
  mergeWordRects,
  normalizeToken,
  ocrWordsFromParagraphs,
  svgWordsFromPage,
  tokenizeForMatch,
} from '../src/google-docs-highlight.js';

function rect(x0, y0, x1, y1) {
  return { x0, y0, x1, y1 };
}

test('Google Docs highlight: tokenizes and matches exact, OCR-fuzzy, hyphenated, and repeated sentences', () => {
  assert.equal(normalizeToken('“Hello,”'), 'hello');
  assert.deepEqual(tokenizeForMatch('The river bends twice!'), ['the', 'river', 'bends', 'twice']);

  const paragraphs = [
    {
      words: [
        { text: 'The', box: rect(100, 100, 140, 120), line: 0 },
        { text: 'river', box: rect(148, 100, 196, 120), line: 0 },
        { text: 'bends', box: rect(204, 100, 260, 120), line: 0 },
        { text: 'twice.', box: rect(268, 100, 324, 120), line: 0 },
        // Second sentence wrapped across two lines with minor OCR typo + hyphenated word.
        { text: 'Every', box: rect(336, 100, 390, 120), line: 0 },
        { text: 'inter-', box: rect(398, 100, 456, 120), line: 0 },
        { text: 'esting', box: rect(100, 130, 160, 150), line: 1 },
        { text: 'v1llage', box: rect(168, 130, 230, 150), line: 1 }, // OCR '1' for 'i'
        { text: 'keeps', box: rect(238, 130, 290, 150), line: 1 },
        { text: 'records.', box: rect(298, 130, 370, 150), line: 1 },
        // Repeated first sentence lower down.
        { text: 'The', box: rect(100, 200, 140, 220), line: 2 },
        { text: 'river', box: rect(148, 200, 196, 220), line: 2 },
        { text: 'bends', box: rect(204, 200, 260, 220), line: 2 },
        { text: 'twice.', box: rect(268, 200, 324, 220), line: 2 },
      ],
    },
  ];
  const words = ocrWordsFromParagraphs(paragraphs, 1000, 1000);
  assert.equal(words.length, 14);

  const first = matchSentenceWords('The river bends twice.', words);
  assert.ok(first);
  assert.equal(first.start, 0);
  assert.equal(first.end, 3);
  assert.equal(first.rects.length, 1, 'same-line words merge into one highlight box');

  const wrapped = matchSentenceWords('Every interesting village keeps records.', words, { startFrom: first.end + 1 });
  assert.ok(wrapped);
  assert.equal(wrapped.rects.length, 2, 'multi-line sentence produces one highlight box per visual line');

  // Monotonic startFrom finds the second occurrence rather than jumping back to the first.
  const repeated = matchSentenceWords('The river bends twice.', words, { startFrom: wrapped.end + 1 });
  assert.ok(repeated);
  assert.equal(repeated.start, 10);
  assert.ok(repeated.rects[0].top > 0.19);

  // Unrelated text returns null instead of a bogus highlight.
  assert.equal(matchSentenceWords('Completely unrelated astrophysics paragraph.', words), null);
});

test('Google Docs highlight: Tier 1 SVG annotated canvas highlights immediately without OCR', async () => {
  const dom = new JSDOM(`<!doctype html><body>
    <div class="kix-appview-editor">
      <div class="kix-page-paginated" style="position:relative;width:800px;height:1000px">
        <canvas class="kix-canvas-tile-content" width="800" height="1000"></canvas>
        <svg>
          <g role="paragraph">
            <rect aria-label="First sentence here. Second sentence follows." x="80" y="120" width="600" height="22"></rect>
          </g>
        </svg>
      </div>
    </div>
  </body>`);
  const doc = dom.window.document;
  const pageEl = doc.querySelector('.kix-page-paginated');
  pageEl.getBoundingClientRect = () => ({ left: 100, top: 80, right: 900, bottom: 1080, width: 800, height: 1000 });
  const svgRect = doc.querySelector('svg rect');
  svgRect.getBoundingClientRect = () => ({ left: 180, top: 200, right: 780, bottom: 222, width: 600, height: 22 });

  const svgWords = svgWordsFromPage(pageEl);
  assert.equal(svgWords.length, 6);
  assert.ok(svgWords[0].left < svgWords[3].left);

  let ocrCalls = 0;
  const highlighter = createDocsHighlighter({
    doc,
    send: async () => { ocrCalls++; return {}; },
    getDisplay: () => ({ sentence: 'blue' }),
    autoScroll: () => false,
  });

  const sentences = [
    { text: 'First sentence here.' },
    { text: 'Second sentence follows.' },
  ];
  const hit1 = await highlighter.highlight(0, sentences);
  assert.equal(hit1, true);
  assert.equal(ocrCalls, 0, 'Tier 1 SVG geometry never triggers OCR');
  const overlay = pageEl.querySelector('[data-narro-docs-overlay="true"]');
  assert.ok(overlay, 'overlay mounted inside .kix-page-paginated');

  const hit2 = await highlighter.highlight(1, sentences);
  assert.equal(hit2, true);
  assert.equal(ocrCalls, 0);

  highlighter.clear();
  assert.equal(pageEl.querySelector('[data-narro-docs-overlay="true"]'), null, 'clear removes overlay');
});

test('Google Docs highlight: Tier 2 canvas OCR caches per tile signature, invalidates on edit, and cancels cleanly', async () => {
  const dom = new JSDOM(`<!doctype html><body>
    <div class="kix-appview-editor">
      <div class="kix-page-paginated" style="position:relative;width:800px;height:1000px">
        <canvas class="kix-canvas-tile-content" width="800" height="1000"></canvas>
      </div>
    </div>
  </body>`);
  const doc = dom.window.document;
  const pageEl = doc.querySelector('.kix-page-paginated');
  pageEl.getBoundingClientRect = () => ({ left: 100, top: 80, right: 900, bottom: 1080, width: 800, height: 1000 });
  const canvas = doc.querySelector('canvas');

  let canvasVersion = 1;
  // Stub canvas.toDataURL and thumbnail canvas 2D context in JSDOM.
  canvas.toDataURL = () => `data:image/png;base64,DOC_V${canvasVersion}`;
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({ drawImage() {} });
      el.toDataURL = () => `data:image/png;base64,THUMB_V${canvasVersion}`;
    }
    return el;
  };

  assert.equal(findDocsPages(doc).length, 1);

  const sent = [];
  const highlighter = createDocsHighlighter({
    doc,
    send: async (msg) => {
      sent.push(msg);
      if (msg.type === 'ocr-page-image') {
        return {
          width: 800,
          height: 1000,
          paragraphs: [{
            words: [
              { text: 'Orchard', box: rect(80, 100, 160, 122), line: 0 },
              { text: 'apples', box: rect(168, 100, 230, 122), line: 0 },
              { text: 'ripen', box: rect(238, 100, 290, 122), line: 0 },
              { text: 'early.', box: rect(298, 100, 355, 122), line: 0 },
              { text: 'Autumn', box: rect(80, 140, 155, 162), line: 1 },
              { text: 'harvest', box: rect(162, 140, 235, 162), line: 1 },
              { text: 'begins.', box: rect(242, 140, 315, 162), line: 1 },
            ],
          }],
        };
      }
      return { ok: true };
    },
    getDisplay: () => ({ sentence: 'yellow' }),
    autoScroll: () => false,
  });

  const sentences = [
    { text: 'Orchard apples ripen early.' },
    { text: 'Autumn harvest begins.' },
  ];

  // First sentence triggers 1 OCR request and mounts the overlay.
  assert.equal(await highlighter.highlight(0, sentences), true);
  assert.equal(sent.filter((m) => m.type === 'ocr-page-image').length, 1);
  assert.ok(pageEl.querySelector('[data-narro-docs-overlay="true"]'));

  // Second sentence on the same unchanged canvas reuses cached OCR boxes (0 extra OCR calls!).
  assert.equal(await highlighter.highlight(1, sentences), true);
  assert.equal(sent.filter((m) => m.type === 'ocr-page-image').length, 1);

  // Canvas edit changes thumbnail signature -> triggers a fresh OCR pass.
  canvasVersion = 2;
  assert.equal(await highlighter.highlight(0, sentences), true);
  assert.equal(sent.filter((m) => m.type === 'ocr-page-image').length, 2);

  highlighter.clear();
  assert.equal(pageEl.querySelector('[data-narro-docs-overlay="true"]'), null);
});

test('Google Docs highlight: mergeWordRects handles empty input and pads cleanly within 0..1', () => {
  assert.deepEqual(mergeWordRects([]), []);
  const [box] = mergeWordRects([{ left: 0, top: 0, right: 1, bottom: 1 }]);
  assert.equal(box.left, 0);
  assert.equal(box.top, 0);
  assert.equal(box.width, 1);
  assert.equal(box.height, 1);
});

test('Google Docs highlight: cached pages do not spend the scan budget and repeated 1-word sentences advance', async () => {
  const dom = new JSDOM(`<!doctype html><body>
    <div class="kix-appview-editor">
      <div class="kix-page-paginated" data-page="1" style="position:relative;width:800px;height:1000px">
        <canvas class="kix-canvas-tile-content" width="800" height="1000"></canvas>
      </div>
      <div class="kix-page-paginated" data-page="2" style="position:relative;width:800px;height:1000px">
        <canvas class="kix-canvas-tile-content" width="800" height="1000"></canvas>
      </div>
      <div class="kix-page-paginated" data-page="3" style="position:relative;width:800px;height:1000px">
        <canvas class="kix-canvas-tile-content" width="800" height="1000"></canvas>
      </div>
    </div>
  </body>`);
  const doc = dom.window.document;
  const pages = [...doc.querySelectorAll('.kix-page-paginated')];
  pages.forEach((p, idx) => {
    p.getBoundingClientRect = () => ({ left: 100, top: idx * 1020, right: 900, bottom: idx * 1020 + 1000, width: 800, height: 1000 });
    const canvas = p.querySelector('canvas');
    canvas.toDataURL = () => `data:image/png;base64,PAGE_${idx + 1}`;
  });
  let thumbIdx = 0;
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      let drawnCanvas = null;
      el.getContext = () => ({ drawImage(src) { drawnCanvas = src; } });
      el.toDataURL = () => `data:image/png;base64,THUMB_${drawnCanvas?.toDataURL?.() ?? (++thumbIdx)}`;
    }
    return el;
  };

  const ocrPages = [];
  const highlighter = createDocsHighlighter({
    doc,
    send: async (msg) => {
      if (msg.type !== 'ocr-page-image') return { ok: true };
      ocrPages.push(msg.dataUrl);
      if (msg.dataUrl.endsWith('PAGE_1')) {
        return {
          width: 800,
          height: 1000,
          paragraphs: [{
            words: [
              { text: 'Yes.', box: rect(80, 100, 120, 122), line: 0 },
              { text: 'Yes.', box: rect(140, 100, 180, 122), line: 0 },
            ],
          }],
        };
      }
      if (msg.dataUrl.endsWith('PAGE_2')) {
        return {
          width: 800,
          height: 1000,
          paragraphs: [{ words: [{ text: 'Middle', box: rect(80, 100, 160, 122), line: 0 }] }],
        };
      }
      return {
        width: 800,
        height: 1000,
        paragraphs: [{ words: [{ text: 'Finale', box: rect(80, 100, 160, 122), line: 0 }] }],
      };
    },
    getDisplay: () => ({ sentence: 'yellow' }),
    autoScroll: () => false,
  });

  // Repeated one-word sentences on page 1 must highlight occurrence 0 then occurrence 1.
  const sentences = [{ text: 'Yes.' }, { text: 'Yes.' }, { text: 'Middle' }, { text: 'Finale' }];
  // Override attachShadow so test can inspect the rendered rect left position.
  const origAttach = dom.window.HTMLElement.prototype.attachShadow;
  const roots = new WeakMap();
  dom.window.HTMLElement.prototype.attachShadow = function (init) {
    const root = origAttach.call(this, init);
    roots.set(this, root);
    return root;
  };

  assert.equal(await highlighter.highlight(0, sentences), true);
  const hl0 = roots.get(pages[0].querySelector('[data-narro-docs-overlay]')).querySelector('.hl');
  const left0 = parseFloat(hl0.style.left);

  assert.equal(await highlighter.highlight(1, sentences), true);
  const hl1 = roots.get(pages[0].querySelector('[data-narro-docs-overlay]')).querySelector('.hl');
  const left1 = parseFloat(hl1.style.left);
  assert.ok(left1 > left0 + 5, `second "Yes." (${left1}%) should advance past first (${left0}%)`);

  // Highlighting page 2 caches page 2; jumping to page 3 must still OCR page 3 despite pages 1 & 2 being cached.
  assert.equal(await highlighter.highlight(2, sentences), true);
  assert.equal(await highlighter.highlight(3, sentences), true);
  assert.ok(pages[2].querySelector('[data-narro-docs-overlay]'), 'page 3 was OCRd and highlighted');
  assert.deepEqual(ocrPages, ['data:image/png;base64,PAGE_1', 'data:image/png;base64,PAGE_2', 'data:image/png;base64,PAGE_3']);
});
