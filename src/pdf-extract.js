// Reads the text of a PDF with PDF.js, packaged with Tellry (dist/pdf/): no page is drawn, no font
// is loaded into the page and no script in the PDF runs. Built as its own module and loaded only
// when a PDF is read (see offscreen.js).
//
// PDF.js's legacy build, since Tellry supports Chrome 116 and the current build needs newer
// features; even the legacy build needs one polyfill there, loaded first.
import './pdf-polyfills.js';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pageBlocks, parsePageRange, pdfSentences } from './pdf-text.js';

export const MAX_PDF_BYTES = 100 * 1024 * 1024;

const pdfError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Where PDF.js finds its worker and data, inside the extension. `base` is the folder they were
 * copied to (chrome.runtime.getURL('pdf/')). Without it (Node, in the tests) PDF.js finds its own.
 */
export function configurePdf(base) {
  if (!base) return {};
  GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;
  return { cMapUrl: `${base}cmaps/`, standardFontDataUrl: `${base}standard_fonts/` };
}

/**
 * The text of a PDF (`data`: its bytes) as a reading list.
 * `pages`: a range such as "2-5" (parsePageRange), by page place or, with by: 'label', page label.
 * Resolves { numPages, labels, pages: [{ page, label, blocks }], sentences: [{ text, blockIndex, page }] }.
 * Fails with an error whose `code` is 'password' (the PDF needs one), 'invalid' (not a readable
 * PDF), 'range' (no such pages), 'no-text' (the pages are images, such as a scan, with no text to
 * read), 'too-large' or 'cancelled'.
 */
export async function extractPdfText(data, { pages: range = '', by = 'index', lang = 'en', signal, base } = {}) {
  if (signal?.aborted) throw pdfError('cancelled', 'Reading the PDF was cancelled.');
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength > MAX_PDF_BYTES) throw pdfError('too-large', `The PDF is over ${MAX_PDF_BYTES / 1024 / 1024} MB.`);
  const task = getDocument({
    data: bytes,
    ...configurePdf(base),
    cMapPacked: true,
    isEvalSupported: false, // older PDF.js compiled fonts with eval; the extension's CSP forbids it anyway
    disableFontFace: true, // text only: no fonts are added to the document
    enableXfa: false,
    useWasm: false, // the wasm decoders are for images, which aren't read
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  const onAbort = () => task.destroy();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let pdf;
    try {
      pdf = await task.promise;
    } catch (error) {
      if (signal?.aborted) throw pdfError('cancelled', 'Reading the PDF was cancelled.');
      if (error?.name === 'PasswordException') throw pdfError('password', 'This PDF is protected by a password.');
      throw pdfError('invalid', `This file couldn't be read as a PDF (${error?.message || 'unknown error'}).`);
    }
    const labels = await pdf.getPageLabels().catch(() => null);
    let wanted;
    try {
      wanted = parsePageRange(range, pdf.numPages, { labels, by });
    } catch (error) {
      throw pdfError('range', error.message);
    }
    const pages = [];
    for (const number of wanted) {
      if (signal?.aborted) throw pdfError('cancelled', 'Reading the PDF was cancelled.');
      const page = await pdf.getPage(number);
      const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
      pages.push({ page: number, label: labels?.[number - 1] ?? String(number), blocks: pageBlocks(content.items) });
      page.cleanup();
    }
    const sentences = pdfSentences(pages, { lang });
    if (!sentences.length) {
      throw pdfError('no-text', wanted.length === pdf.numPages
        ? 'This PDF has no text to read: its pages are probably scanned images.'
        : 'These pages have no text to read: they are probably scanned images.');
    }
    const emptyPages = pages.filter((p) => !p.blocks.length).length;
    const mostlyImages = pages.length >= 2 && emptyPages > pages.length / 2;
    return { numPages: pdf.numPages, labels, pages, sentences, emptyPages, mostlyImages };
  } catch (error) {
    if (signal?.aborted && error.code !== 'cancelled') throw pdfError('cancelled', 'Reading the PDF was cancelled.');
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await task.destroy().catch(() => {});
  }
}

/**
 * Fetches a PDF's bytes: an http(s) address Tellry has access to, a file:// one when Chrome allows
 * Tellry file access, or a blob: address made by one of Tellry's own pages (a file someone chose).
 * At most `maxBytes` are taken in: the body is read as it arrives and the download stopped as soon
 * as it passes that, whatever Content-Length said or whether it said anything (a compressed or
 * chunked answer has none, or one that counts the compressed bytes).
 */
export async function fetchPdf(url, { signal, maxBytes = MAX_PDF_BYTES } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw pdfError('invalid', 'That PDF address isn\'t valid.');
  }
  if (!['http:', 'https:', 'file:', 'blob:'].includes(parsed.protocol)) throw pdfError('invalid', 'PDFs can be read from web, file and blob addresses only.');
  // With cookies first, so a PDF behind a sign-in downloads as it does in the tab. A site that
  // allows any origin (Access-Control-Allow-Origin: *) refuses a request with cookies, so it's
  // asked again without them.
  let response;
  for (const credentials of parsed.protocol === 'blob:' ? ['same-origin'] : ['include', 'omit']) {
    try {
      response = await fetch(parsed.href, { signal, credentials });
      break;
    } catch (error) {
      if (signal?.aborted) throw pdfError('cancelled', 'Reading the PDF was cancelled.');
      if (credentials !== 'include') throw pdfError('fetch', `The PDF couldn't be downloaded (${error.message}). Tellry may need access to its site.`);
    }
  }
  const tooLarge = () => pdfError('too-large', `The PDF is over ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  const stop = () => response.body?.cancel().catch(() => {});
  if (!response.ok && parsed.protocol !== 'file:') {
    stop();
    throw pdfError('fetch', `The PDF couldn't be downloaded (${response.status}).`);
  }
  // A length over the limit is refused before anything is read. A smaller one decides nothing.
  if (Number(response.headers.get('content-length')) > maxBytes) {
    stop();
    throw tooLarge();
  }
  return readAtMost(response, maxBytes, signal, tooLarge);
}

// The body of `response`, read piece by piece and given up as soon as it passes `maxBytes`, so no
// more than that (and the piece that went over) is ever held.
async function readAtMost(response, maxBytes, signal, tooLarge) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const pieces = [];
  let total = 0;
  for (;;) {
    let step;
    try {
      step = await reader.read();
    } catch (error) {
      if (signal?.aborted) throw pdfError('cancelled', 'Reading the PDF was cancelled.');
      throw pdfError('fetch', `The PDF download stopped part-way (${error.message}).`);
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw tooLarge();
    }
    pieces.push(step.value);
  }
  if (pieces.length === 1) return pieces[0];
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.byteLength;
  }
  return bytes;
}

/** Fetches and reads a PDF in one go; see fetchPdf and extractPdfText. */
export async function readPdf(url, options = {}) {
  return extractPdfText(await fetchPdf(url, options), options);
}
