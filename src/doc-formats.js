// Unified local document format detection and text extraction for Tellry's reader view.
//
// Supports PDF (delegated to pdf-extract.js), EPUB (.epub), Word (.docx), Markdown (.md/.markdown),
// plain text (.txt), and local HTML (.html/.htm), plus pasted text. Enforces per-format file size
// limits and returns reader-doc.js-ready { format, title, lang, blocks, truncated }.
import { openZip } from './zip-reader.js';
import { extractEpub } from './epub-extract.js';
import { extractDocx } from './docx-extract.js';
import { extractMarkdown } from './markdown-extract.js';
import { cleanLang, extractHtmlBlocks, pickHtmlRoot } from './html-blocks.js';
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

const LETTER = /[\p{L}\p{N}]/u;
const UTF8_DECODER = new TextDecoder('utf-8');

export const FORMAT_LIMITS = Object.freeze({
  pdf: 100 * 1024 * 1024, // 100 MB (matches MAX_PDF_BYTES)
  epub: 50 * 1024 * 1024, // 50 MB
  docx: 50 * 1024 * 1024, // 50 MB
  markdown: 20 * 1024 * 1024, // 20 MB
  text: 20 * 1024 * 1024, // 20 MB
  html: 20 * 1024 * 1024, // 20 MB
});

export const SUPPORTED_EXTENSIONS = Object.freeze([
  '.pdf', '.epub', '.docx', '.md', '.markdown', '.txt', '.html', '.htm',
]);

export const SUPPORTED_ACCEPT = [
  '.pdf', '.epub', '.docx', '.md', '.markdown', '.txt', '.html', '.htm',
  'application/pdf',
  'application/epub+zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/markdown',
  'text/plain',
  'text/html',
].join(',');

const EXT_FORMAT = {
  pdf: 'pdf',
  epub: 'epub',
  docx: 'docx',
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  mkd: 'markdown',
  txt: 'text',
  text: 'text',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
};

const MIME_FORMAT = {
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/markdown': 'markdown',
  'text/x-markdown': 'markdown',
  'text/plain': 'text',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
};

const FORMAT_LABELS = {
  pdf: 'PDF',
  epub: 'EPUB',
  docx: 'Word',
  markdown: 'Markdown',
  text: 'text',
  html: 'HTML',
};

function formatError(code, message) {
  return Object.assign(new Error(message), { code });
}

function toBytes(data) {
  if (data == null) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function extensionOf(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function baseMime(type) {
  return String(type ?? '').split(';')[0].trim().toLowerCase();
}

function hasMagic(bytes, seq) {
  if (!bytes || bytes.byteLength < seq.length) return false;
  for (let i = 0; i < seq.length; i++) if (bytes[i] !== seq[i]) return false;
  return true;
}

function isZipMagic(bytes) {
  return hasMagic(bytes, [0x50, 0x4b, 0x03, 0x04]) || hasMagic(bytes, [0x50, 0x4b, 0x05, 0x06]);
}

function isOleMagic(bytes) {
  return hasMagic(bytes, [0xd0, 0xcf, 0x11, 0xe0]);
}

/** Decodes text bytes honoring UTF-16LE, UTF-16BE, and UTF-8 BOMs. */
export function decodeTextBytes(bytes) {
  if (!bytes || !bytes.byteLength) return '';
  if (bytes.byteLength >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return UTF8_DECODER.decode(bytes.subarray(3));
  }
  return UTF8_DECODER.decode(bytes);
}

function truncatePrefix(text, limit) {
  if (limit <= 0) return '';
  let cut = Math.min(text.length, limit);
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  let slice = text.slice(0, cut);
  if (cut < text.length && !/\s/.test(text[cut])) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > 0 && cut - lastSpace <= 80) slice = slice.slice(0, lastSpace);
  }
  return slice.trim();
}

function looksLikeHtmlBytes(bytes) {
  if (!bytes || !bytes.byteLength) return false;
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 512));
  const hasUtf16Bom = sample.byteLength >= 2
    && ((sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff));
  if (!hasUtf16Bom) {
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) return false;
  }
  const head = decodeTextBytes(sample).replace(/^\uFEFF/, '').trimStart();
  return /^<!doctype\s+html\b|^<html\b/i.test(head);
}

/** Derives a clean display title from a file name (without its path or known extension). */
export function titleFromFileName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() || '';
  return base.replace(/\.(pdf|epub|docx|md|markdown|mdown|mkd|txt|text|html|htm|xhtml)$/i, '').trim();
}

/**
 * Detects a supported document format ('pdf' | 'epub' | 'docx' | 'markdown' | 'text' | 'html')
 * using magic bytes, file extension, and MIME type, or returns null when unsupported.
 */
export function detectFormat({ name = '', type = '', bytes = null } = {}) {
  const raw = toBytes(bytes);
  const ext = extensionOf(name);
  const mime = baseMime(type);

  // Magic-byte checks take priority when unambiguous.
  if (hasMagic(raw, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'; // %PDF-
  if (isOleMagic(raw) && (ext === 'docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')) {
    return 'docx';
  }
  if (isZipMagic(raw)) {
    if (ext === 'epub' || mime === 'application/epub+zip') return 'epub';
    if (ext === 'docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    // Extensionless / generic-MIME ZIP: peek inside safely to distinguish EPUB vs DOCX.
    try {
      const zip = openZip(raw);
      if (zip.has('META-INF/container.xml')) return 'epub';
      if (zip.has('word/document.xml') || zip.list().some((p) => /^(encryptedpackage|encryptioninfo)$/i.test(p))) return 'docx';
    } catch {
      // Malformed or oversized ZIP without known extension/MIME.
    }
  }

  if (ext && Object.hasOwn(EXT_FORMAT, ext)) return EXT_FORMAT[ext];
  if (mime && Object.hasOwn(MIME_FORMAT, mime)) return MIME_FORMAT[mime];
  if (looksLikeHtmlBytes(raw)) return 'html';
  return null;
}

/**
 * Extracts paragraphs from plain text, splitting on blank lines and handling single-line-break
 * documents gracefully (joining hard-wrapped prose lines while preserving distinct line paragraphs).
 */
export function extractPlainText(raw, {
  title = '',
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
} = {}) {
  const normalized = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let rawParagraphs;

  if (/\n[ \t]*\n/.test(normalized)) {
    rawParagraphs = normalized.split(/\n[ \t]*\n+/).map((chunk) => chunk.replace(/\s+/g, ' ').trim());
  } else {
    const lines = normalized.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
    rawParagraphs = [];
    for (const line of lines) {
      const prev = rawParagraphs.at(-1);
      const continues = !!prev
        && prev.length >= 45
        && !/[.!?…:]["'”’)\]]*$/.test(prev)
        && /^\p{Ll}/u.test(line);
      if (continues) {
        if (/\p{L}-$/u.test(prev)) rawParagraphs[rawParagraphs.length - 1] = prev.slice(0, -1) + line;
        else rawParagraphs[rawParagraphs.length - 1] = `${prev} ${line}`;
      } else {
        rawParagraphs.push(line);
      }
    }
  }

  const blocks = [];
  let chars = 0;
  let truncated = false;
  for (const text of rawParagraphs) {
    if (!LETTER.test(text)) continue;
    if (blocks.length >= maxBlocks || chars + text.length > maxChars) {
      if (blocks.length === 0 && maxBlocks > 0 && maxChars > 0) {
        const prefix = truncatePrefix(text, maxChars);
        if (LETTER.test(prefix)) {
          chars += prefix.length;
          blocks.push({ kind: 'p', text: prefix });
        }
      }
      truncated = true;
      break;
    }
    chars += text.length;
    blocks.push({ kind: 'p', text });
  }

  return { title, lang: '', blocks, truncated };
}

/**
 * Parses a local HTML document inertly via DOMParser (scripts never execute, external resources
 * never load) and extracts title, language, and main-content reader blocks.
 */
export function extractHtmlDocument(html, {
  title = '',
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
  DOMParser: Parser = globalThis.DOMParser,
} = {}) {
  if (typeof Parser !== 'function') {
    throw formatError('unsupported', 'DOMParser is not available in this environment.');
  }
  const source = String(html ?? '').replace(/^\uFEFF/, '');
  const doc = new Parser().parseFromString(source, 'text/html');
  const docTitle = (doc.title || '').replace(/\s+/g, ' ').trim() || title;
  const lang = cleanLang(doc.documentElement?.getAttribute?.('lang') || '');
  const root = pickHtmlRoot(doc);
  const { blocks, truncated } = extractHtmlBlocks(root, { maxChars, maxBlocks, epub: false });
  if (!blocks.length) {
    throw formatError('no-text', 'This HTML file has no readable text.');
  }
  return { title: docTitle, lang, blocks, truncated };
}

function pdfResultToBlocks(result, { maxChars = MAX_READER_CHARS, maxBlocks = MAX_READER_BLOCKS } = {}) {
  const paragraphs = [];
  for (const sentence of result?.sentences ?? []) {
    const text = String(sentence?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const last = paragraphs.at(-1);
    if (last && last.index === sentence.blockIndex) last.parts.push(text);
    else paragraphs.push({ index: sentence.blockIndex, page: sentence.page, parts: [text] });
  }
  const blocks = [];
  let chars = 0;
  let truncated = false;
  for (const { page, parts } of paragraphs) {
    const text = parts.join(' ');
    if (blocks.length >= maxBlocks || chars + text.length > maxChars) {
      truncated = true;
      break;
    }
    chars += text.length;
    blocks.push({ kind: 'p', text, ...(Number.isInteger(page) && page > 0 ? { page } : {}) });
  }
  return { blocks, truncated };
}

// Runtime URL import so esbuild does not bundle pdfjs-dist into reader.js while Node and extension
// pages both resolve the standalone pdf-extract.js module cleanly.
async function defaultExtractPdf(bytes, options) {
  const url = new URL('./pdf-extract.js', import.meta.url).href;
  const mod = await import(/* @vite-ignore */ url);
  return mod.extractPdfText(bytes, options);
}

/**
 * Extracts structured reader blocks from any supported format (`pdf`, `epub`, `docx`, `markdown`,
 * `text`, `html`). Enforces per-format size limits and returns `{ format, title, lang, blocks, truncated }`.
 */
export async function extractDocument(input, options = {}) {
  const isDescriptor = input && typeof input === 'object' && !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input);
  const bytes = isDescriptor ? toBytes(input.bytes) : toBytes(input);
  const textInput = isDescriptor && typeof input.text === 'string' ? input.text : (typeof input === 'string' ? input : null);
  const name = (isDescriptor ? input.name : '') || options.name || '';
  const type = (isDescriptor ? input.type : '') || options.type || '';
  const title = (isDescriptor ? input.title : '') || options.title || titleFromFileName(name);
  const format = (isDescriptor ? input.format : '') || options.format || detectFormat({ name, type, bytes });

  if (!format || !Object.hasOwn(FORMAT_LIMITS, format)) {
    throw formatError('unsupported', "Tellry can't open this file type. Supported formats: PDF, EPUB, Word (.docx), Markdown, plain text, and HTML.");
  }

  const maxFileBytes = options.maxFileBytes ?? FORMAT_LIMITS[format];
  const byteLength = bytes ? bytes.byteLength : (textInput !== null ? new TextEncoder().encode(textInput).byteLength : 0);
  if (byteLength > maxFileBytes) {
    const mb = Math.max(1, Math.round(maxFileBytes / 1024 / 1024));
    throw formatError('too-large', `This ${FORMAT_LABELS[format]} file is over ${mb} MB and can't be opened.`);
  }

  const maxChars = options.maxChars ?? MAX_READER_CHARS;
  const maxBlocks = options.maxBlocks ?? MAX_READER_BLOCKS;
  const signal = options.signal;

  if (format === 'pdf') {
    if (!bytes) throw formatError('invalid', 'Expected binary data for PDF.');
    const extractPdf = options.pdfExtractor || defaultExtractPdf;
    const result = await extractPdf(bytes, { signal, base: options.pdfBase });
    const { blocks, truncated } = pdfResultToBlocks(result, { maxChars, maxBlocks });
    if (!blocks.length) {
      throw formatError('no-text', "This PDF has no text Tellry can read: its pages are probably scanned pictures of text, which Tellry can't read.");
    }
    return { format: 'pdf', title, lang: '', blocks, truncated };
  }

  if (format === 'epub') {
    if (!bytes) throw formatError('invalid', 'Expected binary data for EPUB.');
    const doc = await extractEpub(bytes, { title, maxChars, maxBlocks, signal, DOMParser: options.DOMParser, zipLimits: options.zipLimits });
    return { format: 'epub', ...doc };
  }

  if (format === 'docx') {
    if (!bytes) throw formatError('invalid', 'Expected binary data for Word document.');
    const doc = await extractDocx(bytes, { title, maxChars, maxBlocks, signal, DOMParser: options.DOMParser, zipLimits: options.zipLimits });
    return { format: 'docx', ...doc };
  }

  const text = textInput !== null ? textInput : (bytes ? decodeTextBytes(bytes) : '');

  if (format === 'markdown') {
    const doc = extractMarkdown(text, { title, maxChars, maxBlocks });
    if (!doc.blocks.length) throw formatError('no-text', 'This Markdown file has no readable text.');
    return { format: 'markdown', ...doc };
  }

  if (format === 'text') {
    const doc = extractPlainText(text, { title, maxChars, maxBlocks });
    if (!doc.blocks.length) throw formatError('no-text', 'This text file has no readable text.');
    return { format: 'text', ...doc };
  }

  if (format === 'html') {
    const doc = extractHtmlDocument(text, { title, maxChars, maxBlocks, DOMParser: options.DOMParser });
    return { format: 'html', ...doc };
  }

  throw formatError('unsupported', "Tellry can't open this file type.");
}

/** Plain-English error text for non-PDF document extraction problems. */
export function formatProblem(error) {
  if (!error) return "This file couldn't be opened.";
  switch (error.code) {
    case 'drm': return error.message || "This EPUB is DRM-protected and can't be opened.";
    case 'password': return error.message || "This Word document is password-protected and can't be opened.";
    case 'encrypted': return "This file is encrypted and can't be opened.";
    case 'unsupported': return error.message || "Tellry can't open this file type. Supported formats: PDF, EPUB, Word (.docx), Markdown, plain text, and HTML.";
    case 'too-large': return error.message || "This file is too large to open safely.";
    case 'zip-bomb': return "This file couldn't be opened safely: its archive exceeds decompression limits.";
    case 'path-traversal': return "This file couldn't be opened safely: its archive contains invalid paths.";
    case 'no-text': return error.message || "Tellry didn't find any readable text in this file.";
    case 'empty': return error.message || 'Paste some text first.';
    case 'cancelled': return 'Stopped.';
    case 'invalid': return error.message || "This file is damaged or can't be opened.";
    default: return error.message || "This file couldn't be opened.";
  }
}
