// File and pasted-text opening helpers for Tellry's reader view (reader.html?open and reader.html?pdf).
//
// Reads local EPUB, DOCX, Markdown, plain text, and HTML files 100% locally in the browser,
// identifies PDFs so reader-pdf.js can route them through the offscreen PDF.js extractor,
// and handles pasted text with Markdown auto-detection or explicit format choice.
import {
  FORMAT_LIMITS,
  SUPPORTED_ACCEPT,
  detectFormat,
  extractDocument,
  formatProblem,
} from './doc-formats.js';
import { looksLikeMarkdown } from './markdown-extract.js';

export { SUPPORTED_ACCEPT, formatProblem };

const OPENER_QUERY_RE = /[?&](pdf(-file)?|open(-file)?)(=|&|$)/;

/** Whether `search` opens the Reader view file/PDF/paste opener. */
export function isOpenerSearch(search) {
  return OPENER_QUERY_RE.test(String(search ?? ''));
}

/** Parses opener query parameters from `search`. */
export function parseOpenerParams(search) {
  const params = new URLSearchParams(String(search ?? ''));
  const hasOpen = params.has('open') || params.has('open-file');
  const hasPdf = params.has('pdf') || params.has('pdf-file');
  return {
    url: params.get('pdf') ?? '',
    file: params.get('pdf-file') ?? '',
    openFile: params.get('open-file') ?? '',
    read: params.get('read') ?? '',
    mode: hasOpen && !hasPdf ? 'open' : 'pdf',
  };
}

/** Synchronous fast check for whether a File looks like a PDF by name or MIME type. */
export function isPdfFileHint(file) {
  return detectFormat({ name: file?.name || '', type: file?.type || '' }) === 'pdf';
}

async function readBlobBytes(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(reader.error || new Error("The file couldn't be read."));
      reader.readAsArrayBuffer(blob);
    });
  }
  throw Object.assign(new Error("The file couldn't be read."), { code: 'invalid' });
}

function isPdfMagicBytes(bytes) {
  return bytes.byteLength >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/**
 * Reads a user-chosen local File for Reader view.
 * Returns `{ isPdf: true, name }` when the file is a PDF (to route through offscreen PDF.js),
 * or `{ isPdf: false, format, doc, source }` with extracted reader-doc.js blocks.
 */
export async function readLocalFile(file, { signal, DOMParser } = {}) {
  if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { code: 'cancelled' });
  const name = file?.name || 'Local file';
  const type = file?.type || '';
  const hint = detectFormat({ name, type });

  if (hint === 'pdf') return { isPdf: true, format: 'pdf', name };

  // Check file size BEFORE buffering into memory.
  if (hint && Number.isFinite(file?.size) && file.size > FORMAT_LIMITS[hint]) {
    const mb = Math.max(1, Math.round(FORMAT_LIMITS[hint] / 1024 / 1024));
    throw Object.assign(new Error(`This file is over ${mb} MB and can't be opened.`), { code: 'too-large' });
  }
  if (!hint && Number.isFinite(file?.size)) {
    if (file.size > FORMAT_LIMITS.pdf) {
      throw Object.assign(new Error("This file is over 100 MB and can't be opened."), { code: 'too-large' });
    }
    // Peek magic bytes for extensionless/renamed PDFs before enforcing the 50 MB non-PDF cap.
    if (typeof file.slice === 'function') {
      const head = await readBlobBytes(file.slice(0, 8));
      if (isPdfMagicBytes(head)) return { isPdf: true, format: 'pdf', name };
    }
    if (file.size > FORMAT_LIMITS.epub) {
      throw Object.assign(new Error("This file is over 50 MB and can't be opened."), { code: 'too-large' });
    }
  }

  const bytes = await readBlobBytes(file);
  if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { code: 'cancelled' });

  const format = detectFormat({ name, type, bytes });
  if (format === 'pdf') return { isPdf: true, format: 'pdf', name };

  const extracted = await extractDocument({ bytes, name, type, format }, { signal, DOMParser });
  return {
    isPdf: false,
    format: extracted.format,
    doc: {
      title: extracted.title,
      lang: extracted.lang || '',
      blocks: extracted.blocks,
      truncated: extracted.truncated,
      url: '',
    },
    source: name,
  };
}

/**
 * Extracts reader-doc.js blocks from user-pasted text (supporting 'auto' Markdown detection,
 * explicit 'markdown', or explicit 'text').
 */
export async function readPastedText({ text = '', title = '', format = 'auto', maxChars, maxBlocks } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) {
    throw Object.assign(new Error('Paste some text first.'), { code: 'empty' });
  }
  const chosenFormat = format === 'markdown'
    ? 'markdown'
    : format === 'text'
      ? 'text'
      : (looksLikeMarkdown(raw) ? 'markdown' : 'text');

  const extracted = await extractDocument(
    { text: raw, format: chosenFormat, title: String(title ?? '').trim() },
    { maxChars, maxBlocks },
  );
  return {
    format: chosenFormat,
    doc: {
      title: extracted.title,
      lang: extracted.lang || '',
      blocks: extracted.blocks,
      truncated: extracted.truncated,
      url: '',
    },
    source: 'Pasted text',
  };
}
