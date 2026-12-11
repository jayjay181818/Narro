// Renders scanned PDF pages one-by-one onto a canvas via PDF.js and recognises them locally
// through Tellry's offscreen Tesseract.js engine ('ocr-page-image'). Built as its own module and
// loaded lazily by Reader view only when the user runs offline OCR on a PDF.
import './pdf-polyfills.js';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { configurePdf, fetchPdf, MAX_PDF_BYTES } from './pdf-extract.js';
import { parsePageRange } from './pdf-text.js';
import { ocrResultToBlocks } from './ocr-text.js';
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

export const PDF_OCR_DPI = 180;
export const MAX_PDF_OCR_EDGE = 2400;
export const MAX_PDF_OCR_PIXELS = 4_800_000;
export const MAX_OCR_PAGES = 100;

const ocrError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Computes a safe PDF.js render scale for OCR (~180 DPI), capped by both max dimension and total
 * pixel budget so large pages never exhaust memory.
 */
export function pageRenderScale(
  viewport,
  { dpi = PDF_OCR_DPI, maxEdge = MAX_PDF_OCR_EDGE, maxPixels = MAX_PDF_OCR_PIXELS } = {},
) {
  const width = Math.max(1, Number(viewport?.width) || 1);
  const height = Math.max(1, Number(viewport?.height) || 1);
  const target = dpi / 72;
  const edgeCap = maxEdge / Math.max(width, height);
  const pixelCap = Math.sqrt(maxPixels / (width * height));
  return Math.min(target, edgeCap, pixelCap);
}

function defaultCreateCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Runs offline OCR over a PDF's pages (`source`: bytes `Uint8Array`/`ArrayBuffer`, or a URL string).
 * Sends each rendered page image to the background/offscreen OCR engine via `ocr-page-image`,
 * reports progress, supports cancellation at any point, and caps pages & characters cleanly.
 * Resolves `{ blocks: [{ kind: 'p', text, page }], truncated, pagesProcessed, totalPages }`.
 */
export async function ocrPdfPages(
  source,
  {
    pages: range = '',
    by = 'index',
    signal,
    base,
    dpi = PDF_OCR_DPI,
    maxPages = MAX_OCR_PAGES,
    maxChars = MAX_READER_CHARS,
    maxBlocks = MAX_READER_BLOCKS,
    onProgress,
    send = (msg) => chrome.runtime.sendMessage(msg),
    createCanvas = defaultCreateCanvas,
    openDocument = getDocument,
    fetchBytes = fetchPdf,
  } = {},
) {
  if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
  const raw = typeof source === 'string' ? await fetchBytes(source, { signal }) : source;
  if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw ocrError('too-large', `The PDF is over ${MAX_PDF_BYTES / 1024 / 1024} MB.`);
  }

  const task = openDocument({
    data: bytes,
    ...configurePdf(base),
    ...(base ? { wasmUrl: `${base}wasm/` } : {}),
    cMapPacked: true,
    isEvalSupported: false,
    enableXfa: false,
    useWasm: false,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  const destroyTask = () => task.destroy().catch(() => {});
  signal?.addEventListener('abort', destroyTask, { once: true });

  try {
    let pdf;
    try {
      pdf = await task.promise;
    } catch (error) {
      if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
      if (error?.name === 'PasswordException') throw ocrError('password', 'This PDF is protected by a password.');
      throw ocrError('invalid', `This file couldn't be read as a PDF (${error?.message || 'unknown error'}).`);
    }

    const labels = await pdf.getPageLabels?.().catch(() => null) ?? null;
    let wanted;
    try {
      wanted = parsePageRange(range, pdf.numPages, { labels, by });
    } catch (error) {
      throw ocrError('range', error.message);
    }

    let truncated = false;
    if (wanted.length > maxPages) {
      wanted = wanted.slice(0, maxPages);
      truncated = true;
    }

    const blocks = [];
    let chars = 0;
    let pagesProcessed = 0;

    for (let index = 0; index < wanted.length; index++) {
      if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
      const pageNumber = wanted[index];
      const step = index + 1;
      onProgress?.({
        page: step,
        total: wanted.length,
        pageNumber,
        text: `Recognising page ${step} of ${wanted.length}…`,
      });

      const page = await pdf.getPage(pageNumber);
      let canvas = null;
      let renderTask = null;
      const cancelRender = () => { renderTask?.cancel?.(); };
      try {
        if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = pageRenderScale(baseViewport, { dpi });
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.min(MAX_PDF_OCR_EDGE, Math.floor(viewport.width)));
        const height = Math.max(1, Math.min(MAX_PDF_OCR_EDGE, Math.floor(viewport.height)));
        if (width > MAX_PDF_OCR_EDGE || height > MAX_PDF_OCR_EDGE || width * height > MAX_PDF_OCR_PIXELS) {
          throw ocrError('too-large', 'This PDF page is too large to render for offline OCR.');
        }
        canvas = createCanvas(width, height);
        const context = canvas.getContext('2d');
        // Paint opaque white first so transparent PDF pages never look dark and trigger inversion.
        if (context) {
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, width, height);
        }
        renderTask = page.render({ canvasContext: context, viewport });
        signal?.addEventListener('abort', cancelRender, { once: true });
        await renderTask.promise;
        signal?.removeEventListener('abort', cancelRender);
        if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');

        const dataUrl = canvas.toDataURL('image/png');
        // Release page bitmap and canvas memory before waiting on OCR.
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
        page.cleanup?.();

        const requestId = crypto.randomUUID();
        let abortReject;
        const aborted = new Promise((_, reject) => { abortReject = reject; });
        const onOcrAbort = () => {
          Promise.resolve(send({ type: 'ocr-cancel', requestId })).catch(() => {});
          abortReject(ocrError('cancelled', 'Offline OCR was cancelled.'));
        };
        signal?.addEventListener('abort', onOcrAbort, { once: true });
        let result;
        try {
          if (signal?.aborted) {
            onOcrAbort();
            await aborted;
          }
          result = await Promise.race([
            Promise.resolve(send({ type: 'ocr-page-image', dataUrl, requestId, page: pageNumber })),
            aborted,
          ]);
        } finally {
          signal?.removeEventListener('abort', onOcrAbort);
        }

        if (signal?.aborted) throw ocrError('cancelled', 'Offline OCR was cancelled.');
        if (result?.error) throw new Error(result.error);

        pagesProcessed++;
        const pageParagraphs = ocrResultToBlocks(result);
        let limitHit = false;
        for (const text of pageParagraphs) {
          if (blocks.length >= maxBlocks || chars + text.length > maxChars) {
            truncated = true;
            limitHit = true;
            break;
          }
          chars += text.length;
          blocks.push({ kind: 'p', text, page: pageNumber });
        }
        if (limitHit) break;
      } finally {
        signal?.removeEventListener('abort', cancelRender);
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        page.cleanup?.();
      }
    }

    if (!blocks.length) {
      throw ocrError('ocr-no-text', 'Offline OCR did not find any readable text in this PDF.');
    }
    return { blocks, truncated, pagesProcessed, totalPages: pdf.numPages };
  } catch (error) {
    if (signal?.aborted && error?.code !== 'cancelled') {
      throw ocrError('cancelled', 'Offline OCR was cancelled.');
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', destroyTask);
    await destroyTask();
  }
}
