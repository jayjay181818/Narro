import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractPdfText } from '../src/pdf-extract.js';
import { ocrPdfPages, pageRenderScale } from '../src/pdf-ocr.js';
import { setUpPdf } from '../src/reader-pdf.js';
import { makePdf } from './pdf-fixture.js';

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeRenderCanvasFactory() {
  const canvases = [];
  return {
    canvases,
    createCanvas(width, height) {
      const fills = [];
      const canvas = {
        width,
        height,
        fills,
        getContext: () => ({
          fillStyle: '',
          fillRect(x, y, w, h) {
            fills.push({ fillStyle: this.fillStyle, x, y, w, h });
          },
        }),
        toDataURL: (type) => `data:${type};base64,${Buffer.from(`${width}x${height}`).toString('base64')}`,
      };
      canvases.push(canvas);
      return canvas;
    },
  };
}

function fakePdfOpenDocument(pageCount, { onRender } = {}) {
  let destroyed = false;
  const renderedPages = [];
  const cleanedPages = [];
  const openDocument = () => ({
    promise: Promise.resolve({
      numPages: pageCount,
      getPageLabels: async () => null,
      getPage: async (pageNumber) => ({
        getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale }),
        render: ({ viewport }) => {
          renderedPages.push({ pageNumber, width: viewport.width, height: viewport.height });
          let cancelled = false;
          return {
            cancel() { cancelled = true; },
            promise: Promise.resolve().then(async () => {
              await onRender?.(pageNumber, () => cancelled);
              if (cancelled) throw new Error('Rendering cancelled');
            }),
          };
        },
        cleanup() { cleanedPages.push(pageNumber); },
      }),
    }),
    destroy: async () => { destroyed = true; },
  });
  return { openDocument, renderedPages, cleanedPages, isDestroyed: () => destroyed };
}

test('pageRenderScale targets ~180 DPI and caps large pages for memory safety', () => {
  // Standard US Letter (612 x 792 pt): 180 / 72 = 2.5 -> 1530 x 1980 (~3M px)
  assert.equal(pageRenderScale({ width: 612, height: 792 }), 2.5);
  // Giant architectural sheet (2400 x 3600 pt): capped below both maxEdge and maxPixels
  const giantScale = pageRenderScale({ width: 2400, height: 3600 });
  assert.ok(2400 * giantScale <= 2400 + 1);
  assert.ok(3600 * giantScale <= 2400 + 1);
  assert.ok((2400 * giantScale) * (3600 * giantScale) <= 4_800_000 + 100);
  // Extra-large poster (6000 x 4000 pt): must scale below 0.5 to enforce both edge and pixel budgets
  const posterScale = pageRenderScale({ width: 6000, height: 4000 });
  assert.ok(posterScale <= 0.4 + 1e-9);
  assert.ok(Math.floor(6000 * posterScale) <= 2400);
  assert.ok(Math.floor(4000 * posterScale) <= 2400);
  assert.ok(Math.floor(6000 * posterScale) * Math.floor(4000 * posterScale) <= 4_800_000);
});

test('ocrPdfPages forwards pdf/wasm/ fallback decoder path and enforces canvas bounds on oversized pages', async () => {
  const prevWorkerSrc = GlobalWorkerOptions.workerSrc;
  const { createCanvas } = fakeRenderCanvasFactory();
  const seenParams = [];
  const canvasDims = [];
  try {
    const res = await ocrPdfPages(new Uint8Array([1, 2, 3]), {
      base: 'chrome-extension://narro/pdf/',
      createCanvas: (w, h) => {
        canvasDims.push({ w, h });
        return createCanvas(w, h);
      },
      openDocument: (params) => {
        seenParams.push(params);
        return {
          promise: Promise.resolve({
            numPages: 1,
            getPageLabels: async () => null,
            getPage: async () => ({
              getViewport: ({ scale }) => ({ width: 6000 * scale, height: 4000 * scale }),
              render: () => ({ promise: Promise.resolve() }),
              cleanup() {},
            }),
          }),
          destroy: async () => {},
        };
      },
      send: async () => ({ paragraphs: [], text: 'Poster heading.' }),
    });
    assert.equal(seenParams[0].wasmUrl, 'chrome-extension://narro/pdf/wasm/');
    assert.equal(seenParams[0].useWasm, false);
    assert.ok(canvasDims[0].w <= 2400 && canvasDims[0].h <= 2400);
    assert.ok(canvasDims[0].w * canvasDims[0].h <= 4_800_000);
    assert.equal(res.blocks[0].text, 'Poster heading.');
  } finally {
    GlobalWorkerOptions.workerSrc = prevWorkerSrc;
  }
});

test('extractPdfText flags mostly image-only PDFs while keeping text-only PDFs unflagged', async () => {
  const mixed = makePdf([
    [[72, 700, 12, 'Cover page title.']],
    [],
    [],
  ]);
  const mixedResult = await extractPdfText(mixed);
  assert.equal(mixedResult.emptyPages, 2);
  assert.equal(mixedResult.mostlyImages, true);

  const normal = makePdf([
    [[72, 700, 12, 'Page one text.']],
    [[72, 700, 12, 'Page two text.']],
  ]);
  const normalResult = await extractPdfText(normal);
  assert.equal(normalResult.emptyPages, 0);
  assert.equal(normalResult.mostlyImages, false);
});

test('ocrPdfPages renders multi-page scanned PDF, reports live progress, and emits reader blocks', async () => {
  const { canvases, createCanvas } = fakeRenderCanvasFactory();
  const doc = fakePdfOpenDocument(3);
  const progress = [];
  const sent = [];

  const result = await ocrPdfPages(new Uint8Array([1, 2, 3]), {
    openDocument: doc.openDocument,
    createCanvas,
    onProgress: (p) => progress.push(p),
    send: async (msg) => {
      sent.push(msg);
      return {
        width: 1530,
        height: 1980,
        paragraphs: [],
        text: `Page ${msg.page} paragraph one.\n\nPage ${msg.page} paragraph two.`,
      };
    },
  });

  assert.deepEqual(progress.map((p) => p.text), [
    'Recognising page 1 of 3…',
    'Recognising page 2 of 3…',
    'Recognising page 3 of 3…',
  ]);
  assert.equal(sent.length, 3);
  assert.ok(sent.every((m) => m.type === 'ocr-page-image' && m.dataUrl.startsWith('data:image/png;base64,')));
  assert.equal(canvases.length, 3);
  assert.ok(canvases.every((c) => c.fills[0]?.fillStyle === '#ffffff'), 'white background painted before PDF render');
  assert.ok(canvases.every((c) => c.width === 0 && c.height === 0), 'canvas memory released after each page');
  assert.deepEqual(doc.cleanedPages, [1, 1, 2, 2, 3, 3]);
  assert.equal(doc.isDestroyed(), true);
  assert.equal(result.truncated, false);
  assert.equal(result.pagesProcessed, 3);
  assert.deepEqual(result.blocks, [
    { kind: 'p', text: 'Page 1 paragraph one.', page: 1 },
    { kind: 'p', text: 'Page 1 paragraph two.', page: 1 },
    { kind: 'p', text: 'Page 2 paragraph one.', page: 2 },
    { kind: 'p', text: 'Page 2 paragraph two.', page: 2 },
    { kind: 'p', text: 'Page 3 paragraph one.', page: 3 },
    { kind: 'p', text: 'Page 3 paragraph two.', page: 3 },
  ]);
});

test('ocrPdfPages supports cancellation mid-OCR, notifies background, and stops rendering further pages', async () => {
  const { createCanvas } = fakeRenderCanvasFactory();
  const doc = fakePdfOpenDocument(4);
  const controller = new AbortController();
  const sent = [];

  const run = ocrPdfPages(new Uint8Array([1, 2, 3]), {
    signal: controller.signal,
    openDocument: doc.openDocument,
    createCanvas,
    send: (msg) => {
      sent.push(msg);
      if (msg.type === 'ocr-cancel') return Promise.resolve({ ok: true });
      if (msg.page === 1) return Promise.resolve({ paragraphs: [], text: 'First page.' });
      // Hang on page 2 while caller cancels.
      setTimeout(() => controller.abort(), 15);
      return new Promise(() => {});
    },
  });

  await assert.rejects(run, (error) => error.code === 'cancelled');
  const pageMessages = sent.filter((m) => m.type === 'ocr-page-image');
  const cancelMessages = sent.filter((m) => m.type === 'ocr-cancel');
  assert.equal(pageMessages.length, 2, 'stopped after page 2 without rendering pages 3 or 4');
  assert.equal(cancelMessages.length, 1);
  assert.equal(cancelMessages[0].requestId, pageMessages[1].requestId);
  assert.equal(doc.isDestroyed(), true);
});

test('ocrPdfPages enforces maxPages, maxChars, and empty-OCR error messaging', async () => {
  const { createCanvas } = fakeRenderCanvasFactory();
  // Cap by maxPages
  const cappedPages = await ocrPdfPages(new Uint8Array([1, 2, 3]), {
    openDocument: fakePdfOpenDocument(5).openDocument,
    createCanvas,
    maxPages: 2,
    send: async (msg) => ({ paragraphs: [], text: `Content ${msg.page}.` }),
  });
  assert.equal(cappedPages.pagesProcessed, 2);
  assert.equal(cappedPages.truncated, true);
  assert.deepEqual(cappedPages.blocks.map((b) => b.page), [1, 2]);

  // Cap by maxChars
  const cappedChars = await ocrPdfPages(new Uint8Array([1, 2, 3]), {
    openDocument: fakePdfOpenDocument(3).openDocument,
    createCanvas,
    maxChars: 15,
    send: async (msg) => ({ paragraphs: [], text: `Page ${msg.page} words.` }),
  });
  assert.equal(cappedChars.truncated, true);
  assert.equal(cappedChars.blocks.length, 1);

  // Empty OCR result across all pages
  await assert.rejects(
    ocrPdfPages(new Uint8Array([1, 2, 3]), {
      openDocument: fakePdfOpenDocument(2).openDocument,
      createCanvas,
      send: async () => ({ paragraphs: [], text: '   ' }),
    }),
    (error) => error.code === 'ocr-no-text' && /did not find any readable text/.test(error.message),
  );
});

// --- Reader view panel integration (reader-pdf.js + reader.html) ---

function readerPanel({ search = '?pdf', answer, loadPdfOcr }) {
  const html = readFileSync(new URL('../src/reader.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: `https://narro.test/reader.html${search}` });
  const { window } = dom;
  const record = { sent: [], said: [], shown: [], loading: [], started: [], revoked: [] };
  window.chrome = {
    runtime: { id: 'narro', getURL: (path) => `chrome-extension://narro/${path}` },
    extension: { isAllowedFileSchemeAccess: (cb) => cb(true) },
    tabs: { create: async () => {} },
    permissions: { contains: async () => true, request: async () => true },
  };
  Object.assign(globalThis, {
    document: window.document,
    history: window.history,
    chrome: window.chrome,
    addEventListener: window.addEventListener.bind(window),
  });
  URL.createObjectURL = () => 'blob:chrome-extension://narro/scan';
  URL.revokeObjectURL = (url) => record.revoked.push(url);
  const send = async (msg) => {
    record.sent.push(msg);
    return answer(msg);
  };
  const params = new URLSearchParams(search);
  const ready = setUpPdf(
    { url: params.get('pdf') ?? '', file: params.get('pdf-file') ?? '', read: params.get('read') ?? '' },
    {
      send,
      loadPdfOcr,
      say: (text) => record.said.push(text),
      loading: (on) => record.loading.push(on),
      startReading: (mode) => record.started.push(mode),
      show: async (doc, how) => record.shown.push({ doc, how }),
    },
  );
  return { window, $: (s) => window.document.querySelector(s), record, ready };
}

test('Reader view offers "Run offline OCR" for a scanned local PDF, shows progress, and opens blocks in Reader view', async () => {
  const progressSeen = [];
  let capturedSource;
  const page = readerPanel({
    answer: () => ({ error: 'No text layer', code: 'no-text' }),
    loadPdfOcr: async () => ({
      ocrPdfPages: async (source, { onProgress }) => {
        capturedSource = source;
        onProgress({ page: 1, total: 2, pageNumber: 1, text: 'Recognising page 1 of 2…' });
        progressSeen.push(page.$('#pdf-progress-text').textContent);
        onProgress({ page: 2, total: 2, pageNumber: 2, text: 'Recognising page 2 of 2…' });
        progressSeen.push(page.$('#pdf-progress-text').textContent);
        return {
          blocks: [
            { kind: 'p', text: 'Scanned page one.', page: 1 },
            { kind: 'p', text: 'Scanned page two.', page: 2 },
          ],
          truncated: false,
          pagesProcessed: 2,
          totalPages: 2,
        };
      },
    }),
  });
  await page.ready;

  const input = page.$('#pdf-file');
  const file = new page.window.File([new Uint8Array([37, 80, 68, 70])], 'Scan.pdf', { type: 'application/pdf' });
  // JSDOM File.prototype.arrayBuffer may be missing in older versions; ensure it works.
  file.arrayBuffer ??= async () => new Uint8Array([37, 80, 68, 70]).buffer;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new page.window.Event('change'));
  await wait(25);

  assert.equal(page.record.revoked.length, 1, 'initial blob URL was cleanly revoked');
  assert.match(page.record.said.at(-1), /scanned pictures of text/);
  assert.equal(page.$('#pdf-ocr').hidden, false, 'Run offline OCR panel is offered');
  assert.equal(page.$('#pdf-run-ocr').textContent, 'Run offline OCR');

  page.$('#pdf-run-ocr').click();
  await wait(25);

  assert.ok(capturedSource instanceof Uint8Array, 'OCR reads directly from chosen File bytes');
  assert.deepEqual(progressSeen, ['Recognising page 1 of 2…', 'Recognising page 2 of 2…']);
  assert.equal(page.$('#reader-pdf').hidden, true);
  assert.equal(page.record.shown.length, 1);
  assert.deepEqual(page.record.shown[0].doc.blocks, [
    { kind: 'p', text: 'Scanned page one.', page: 1 },
    { kind: 'p', text: 'Scanned page two.', page: 2 },
  ]);
  assert.equal(page.record.shown[0].doc.title, 'Scan');
  assert.equal(page.record.shown[0].how.source, 'Scan.pdf');
});

test('Reader view Cancel aborts in-flight PDF OCR and keeps Run offline OCR available to retry', async () => {
  let receivedSignal;
  const page = readerPanel({
    search: `?pdf=${encodeURIComponent('https://example.com/scan.pdf')}`,
    answer: () => ({ error: 'No text layer', code: 'no-text' }),
    loadPdfOcr: async () => ({
      ocrPdfPages: (_source, { signal, onProgress }) => {
        receivedSignal = signal;
        onProgress({ page: 1, total: 5, pageNumber: 1, text: 'Recognising page 1 of 5…' });
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled'), { code: 'cancelled' })), { once: true });
        });
      },
    }),
  });
  await page.ready;
  assert.equal(page.$('#pdf-ocr').hidden, false);

  page.$('#pdf-run-ocr').click();
  await wait(15);
  assert.equal(page.$('#pdf-progress').hidden, false);
  assert.equal(page.$('#pdf-progress-text').textContent, 'Recognising page 1 of 5…');

  page.$('#pdf-cancel').click();
  await wait(15);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(page.record.said.at(-1), 'Stopped.');
  assert.equal(page.$('#pdf-progress').hidden, true);
  assert.equal(page.$('#pdf-ocr').hidden, false, 'user can retry offline OCR after cancelling');
  assert.equal(page.record.shown.length, 0);
});

test('Reader view reveals toolbar Run offline OCR button for mostly image-only PDFs', async () => {
  const page = readerPanel({
    search: `?pdf=${encodeURIComponent('https://example.com/mixed.pdf')}`,
    answer: () => ({
      sentences: [{ text: 'Cover page only.', blockIndex: 0, page: 1 }],
      emptyPages: 4,
      mostlyImages: true,
    }),
    loadPdfOcr: async () => ({
      ocrPdfPages: async () => ({
        blocks: [
          { kind: 'p', text: 'Cover page only.', page: 1 },
          { kind: 'p', text: 'Recognised page two.', page: 2 },
        ],
        truncated: false,
        pagesProcessed: 2,
        totalPages: 2,
      }),
    }),
  });
  assert.equal(await page.ready, 'shown');
  assert.equal(page.$('#reader-ocr').hidden, false);
  assert.match(page.record.said.at(-1), /Run offline OCR/);

  page.$('#reader-ocr').click();
  await wait(25);
  assert.equal(page.record.shown.length, 2);
  assert.equal(page.record.shown[1].doc.blocks[1].text, 'Recognised page two.');
  assert.equal(page.$('#reader-ocr').hidden, true);
});
