// Pure-browser EPUB (2 & 3) text extractor for Tellry's reader view.
//
// Reads EPUB archives via zip-reader.js, detects DRM encryption in META-INF/encryption.xml,
// resolves OPF metadata, manifest and spine reading order safely, and parses each chapter
// inertly via DOMParser into structured reader-doc.js blocks (h1-h6, p, li, quote).
import { openZip, resolveZipPath } from './zip-reader.js';
import { cleanLang, extractHtmlBlocks } from './html-blocks.js';
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

const FONT_EXT_RE = /\.(otf|ttf|woff2?|eot|pfb|pfa|cff)$/i;
const FONT_MIME_RE = /^font\/|font|opentype|truetype/i;
const DOC_MIME_SET = new Set(['application/xhtml+xml', 'text/html', 'application/xml', 'text/xml']);
const DOC_EXT_RE = /\.(xhtml|html|htm)$/i;
const COVER_NAME_RE = /(?:^|\/|[-_])cover(?:\.[^/]+)?$/i;
const COVER_LABEL_RE = /^(?:book\s+)?cover(?:\s+image)?$/i;

function epubError(code, message) {
  return Object.assign(new Error(message), { code });
}

function getParser(Parser) {
  if (typeof Parser === 'function') return new Parser();
  throw epubError('unsupported', 'DOMParser is not available in this environment.');
}

function parseXml(xml, Parser) {
  const doc = getParser(Parser).parseFromString(xml, 'application/xml');
  if (!doc || doc.getElementsByTagName('parsererror').length > 0) return null;
  return doc;
}

function parseChapterDoc(markup, mediaType, Parser) {
  const parser = getParser(Parser);
  const preferXml = mediaType === 'application/xhtml+xml' || mediaType === 'application/xml' || mediaType === 'text/xml';
  if (preferXml) {
    try {
      const xmlDoc = parser.parseFromString(markup, 'application/xhtml+xml');
      if (xmlDoc && xmlDoc.getElementsByTagName('parsererror').length === 0 && (xmlDoc.body || xmlDoc.documentElement)) {
        return xmlDoc;
      }
    } catch {
      // Fall back to forgiving HTML parsing for malformed XHTML entities/markup.
    }
  }
  return parser.parseFromString(markup, 'text/html');
}

function elementsByLocalName(root, name) {
  const target = name.toLowerCase();
  const out = [];
  if (!root) return out;
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if ((el.localName || el.tagName || '').toLowerCase() === target) out.push(el);
  }
  return out;
}

function dirOf(path) {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(0, idx) : '';
}

function checkDrm(encryptionXml, manifestByPath, Parser) {
  const doc = parseXml(encryptionXml, Parser);
  if (!doc) {
    throw epubError('drm', "This EPUB is DRM-protected and can't be opened.");
  }
  const encrypted = elementsByLocalName(doc, 'EncryptedData');
  if (!encrypted.length) return;

  for (const item of encrypted) {
    const refs = elementsByLocalName(item, 'CipherReference');
    if (!refs.length) {
      throw epubError('drm', "This EPUB is DRM-protected and can't be opened.");
    }
    for (const ref of refs) {
      const rawUri = (ref.getAttribute('URI') || ref.getAttribute('uri') || '').trim();
      if (!rawUri) {
        throw epubError('drm', "This EPUB is DRM-protected and can't be opened.");
      }
      let resolved = '';
      try {
        resolved = resolveZipPath('', rawUri.replace(/^\/+/, ''));
      } catch {
        throw epubError('drm', "This EPUB is DRM-protected and can't be opened.");
      }
      const manifestItem = manifestByPath.get(resolved);
      const isFont = FONT_EXT_RE.test(resolved) || (manifestItem && FONT_MIME_RE.test(manifestItem.mediaType));
      if (!isFont) {
        throw epubError('drm', "This EPUB is DRM-protected and can't be opened.");
      }
    }
  }
}

function isCoverBoilerplate(chapterBlocks, { id, path, guideCover }) {
  if (!chapterBlocks.length) return true;
  const looksLikeCover = guideCover || COVER_NAME_RE.test(id) || COVER_NAME_RE.test(path);
  if (!looksLikeCover) return false;
  if (chapterBlocks.length === 1 && COVER_LABEL_RE.test(chapterBlocks[0].text)) return true;
  return false;
}

/**
 * Extracts title, language, and structured reader blocks from an EPUB file (`ArrayBuffer` or
 * `Uint8Array`). Resolves `{ title, lang, blocks, truncated }`.
 */
export async function extractEpub(input, {
  title = '',
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
  signal,
  DOMParser: Parser = globalThis.DOMParser,
  zipLimits,
} = {}) {
  if (signal?.aborted) throw epubError('cancelled', 'Reading the EPUB was cancelled.');

  const zip = openZip(input, zipLimits);

  if (zip.has('mimetype')) {
    const mime = (await zip.readText('mimetype', { signal })).trim().toLowerCase();
    if (mime && mime !== 'application/epub+zip') {
      throw epubError('invalid', "This file can't be opened as an EPUB.");
    }
  }

  if (!zip.has('META-INF/container.xml')) {
    throw epubError('invalid', "This file can't be opened as an EPUB.");
  }

  const containerXml = await zip.readText('META-INF/container.xml', { signal });
  const containerDoc = parseXml(containerXml, Parser);
  if (!containerDoc) {
    throw epubError('invalid', "This EPUB's container file is damaged.");
  }

  const rootfiles = elementsByLocalName(containerDoc, 'rootfile');
  const rootfile = rootfiles.find((el) => (el.getAttribute('media-type') || '').toLowerCase() === 'application/oebps-package+xml')
    || rootfiles.find((el) => el.getAttribute('full-path'));
  const rawOpfPath = (rootfile?.getAttribute('full-path') || '').trim();
  if (!rawOpfPath) {
    throw epubError('invalid', "This EPUB is missing its package document.");
  }

  const opfPath = resolveZipPath('', rawOpfPath);
  if (!zip.has(opfPath)) {
    throw epubError('invalid', "This EPUB is missing its package document.");
  }

  const opfXml = await zip.readText(opfPath, { signal });
  const opfDoc = parseXml(opfXml, Parser);
  if (!opfDoc) {
    throw epubError('invalid', "This EPUB's package document is damaged.");
  }

  const opfDir = dirOf(opfPath);

  // Metadata: title & language.
  const metadataEl = elementsByLocalName(opfDoc, 'metadata')[0] || opfDoc;
  const metaTitle = elementsByLocalName(metadataEl, 'title')
    .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
    .find(Boolean) || '';
  const metaLang = elementsByLocalName(metadataEl, 'language')
    .map((el) => cleanLang(el.textContent))
    .find(Boolean) || '';

  // Manifest items.
  const manifestEl = elementsByLocalName(opfDoc, 'manifest')[0];
  const manifestById = new Map();
  const manifestByPath = new Map();
  for (const itemEl of elementsByLocalName(manifestEl, 'item')) {
    const id = (itemEl.getAttribute('id') || '').trim();
    const href = (itemEl.getAttribute('href') || '').trim();
    const mediaType = (itemEl.getAttribute('media-type') || '').trim().toLowerCase();
    const properties = new Set((itemEl.getAttribute('properties') || '').trim().toLowerCase().split(/\s+/).filter(Boolean));
    if (!id || !href) continue;
    let resolved = null;
    try {
      resolved = resolveZipPath(opfDir, href);
    } catch {
      resolved = null;
    }
    const item = { id, href, resolved, mediaType, properties };
    manifestById.set(id, item);
    if (resolved) manifestByPath.set(resolved, item);
  }

  // DRM detection (after manifest so encrypted font media-types can be recognized accurately).
  if (zip.has('META-INF/encryption.xml')) {
    const encryptionXml = await zip.readText('META-INF/encryption.xml', { signal });
    checkDrm(encryptionXml, manifestByPath, Parser);
  }

  // Optional EPUB 2 <guide> hints for cover / TOC boilerplate.
  const guideCovers = new Set();
  const guideTocs = new Set();
  const guideEl = elementsByLocalName(opfDoc, 'guide')[0];
  for (const ref of elementsByLocalName(guideEl, 'reference')) {
    const type = (ref.getAttribute('type') || '').trim().toLowerCase();
    const href = (ref.getAttribute('href') || '').trim();
    if (!href) continue;
    try {
      const resolved = resolveZipPath(opfDir, href);
      if (type === 'cover') guideCovers.add(resolved);
      if (type === 'toc') guideTocs.add(resolved);
    } catch {
      // Ignore malformed guide references.
    }
  }

  // Spine reading order.
  const spineEl = elementsByLocalName(opfDoc, 'spine')[0];
  const allRefs = elementsByLocalName(spineEl, 'itemref')
    .map((el) => ({
      idref: (el.getAttribute('idref') || '').trim(),
      linear: (el.getAttribute('linear') || '').trim().toLowerCase() !== 'no',
    }))
    .filter((ref) => ref.idref);

  const linearRefs = allRefs.filter((ref) => ref.linear);
  const spineRefs = linearRefs.length ? linearRefs : allRefs;

  const spineItems = [];
  const seenPaths = new Set();
  for (const ref of spineRefs) {
    const item = manifestById.get(ref.idref);
    if (!item) continue;
    const isDoc = DOC_MIME_SET.has(item.mediaType) || (!item.mediaType && DOC_EXT_RE.test(item.href));
    if (!isDoc) continue;
    // Validate relative path traversal strictly for every readable spine item.
    const path = resolveZipPath(opfDir, item.href);
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    spineItems.push({ ...item, path });
  }

  if (!spineItems.length) {
    throw epubError('no-text', 'This EPUB has no readable chapters.');
  }

  // Skip EPUB 3 nav documents and EPUB 2 TOC guide pages when real chapters exist alongside them.
  const nonNavItems = spineItems.filter((item) => !item.properties.has('nav') && !guideTocs.has(item.path));
  const chapters = nonNavItems.length ? nonNavItems : spineItems;

  const blocks = [];
  let chars = 0;
  let truncated = false;

  for (const chapter of chapters) {
    if (signal?.aborted) throw epubError('cancelled', 'Reading the EPUB was cancelled.');
    if (truncated) break;
    if (!zip.has(chapter.path)) continue;

    const markup = await zip.readText(chapter.path, { signal });
    const chapterDoc = parseChapterDoc(markup, chapter.mediaType, Parser);
    const body = chapterDoc?.body || chapterDoc?.documentElement;
    if (!body) continue;

    const extracted = extractHtmlBlocks(body, {
      maxChars: maxChars - chars,
      maxBlocks: maxBlocks - blocks.length,
      epub: true,
    });

    if (!extracted.blocks.length) {
      if (extracted.truncated) {
        truncated = true;
        break;
      }
      continue;
    }

    if (!extracted.truncated && isCoverBoilerplate(extracted.blocks, { id: chapter.id, path: chapter.path, guideCover: guideCovers.has(chapter.path) })) {
      continue;
    }

    for (const block of extracted.blocks) blocks.push(block);
    chars += extracted.chars;
    if (extracted.truncated) {
      truncated = true;
      break;
    }
  }

  if (!blocks.length) {
    throw epubError('no-text', 'This EPUB has no readable text.');
  }

  return {
    title: metaTitle || title,
    lang: metaLang,
    blocks,
    truncated,
  };
}
