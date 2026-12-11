// Pure-browser Word (.docx) text extractor for Tellry's reader view.
//
// Detects password-protected Word files (OLE CFBF header or EncryptedPackage entry), parses
// word/document.xml (plus optional docProps/core.xml and word/styles.xml), and extracts
// headings, paragraphs, list items, blockquotes, and table cells into reader-doc.js blocks.
import { openZip, resolveZipPath } from './zip-reader.js';
import { cleanLang } from './html-blocks.js';
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

const LETTER = /[\p{L}\p{N}]/u;
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W_STRICT_NS = 'http://purl.oclc.org/ooxml/wordprocessingml/main';

const SKIP_PARAGRAPH_NODES = new Set([
  'ppr', 'rpr', 'del', 'deltext', 'instrtext', 'fldchar', 'drawing', 'pict', 'fallback',
  'commentreference', 'footnotereference', 'endnotereference',
  'bookmarkstart', 'bookmarkend', 'prooferr', 'commentrangestart', 'commentrangeend',
]);

function docxError(code, message) {
  return Object.assign(new Error(message), { code });
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw docxError('invalid', "This file can't be opened as a Word document.");
}

function isOleCfbf(bytes) {
  return bytes.byteLength >= 4
    && bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0;
}

function localNameOf(node) {
  return (node?.localName || node?.tagName?.split(':').pop() || '').toLowerCase();
}

function wAttr(el, name) {
  if (!el?.getAttribute) return '';
  return el.getAttributeNS?.(W_NS, name)
    || el.getAttributeNS?.(W_STRICT_NS, name)
    || el.getAttribute(`w:${name}`)
    || el.getAttribute(name)
    || '';
}

function directChildren(el, name) {
  const out = [];
  const target = name ? name.toLowerCase() : null;
  for (let child = el?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== 1) continue;
    if (!target || localNameOf(child) === target) out.push(child);
  }
  return out;
}

function firstChild(el, name) {
  const target = name.toLowerCase();
  for (let child = el?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && localNameOf(child) === target) return child;
  }
  return null;
}

function parseXml(xml, Parser) {
  if (typeof Parser !== 'function') throw docxError('unsupported', 'DOMParser is not available in this environment.');
  const doc = new Parser().parseFromString(xml, 'application/xml');
  if (!doc || doc.getElementsByTagName('parsererror').length > 0) return null;
  return doc;
}

function findDocumentPath(relsXml, zip, Parser) {
  if (!relsXml) return 'word/document.xml';
  const doc = parseXml(relsXml, Parser);
  if (!doc) return 'word/document.xml';
  const rels = doc.getElementsByTagName('*');
  for (let i = 0; i < rels.length; i++) {
    const el = rels[i];
    if (localNameOf(el) !== 'relationship') continue;
    const type = (el.getAttribute('Type') || '').trim();
    if (!/\/officeDocument$/i.test(type)) continue;
    const target = (el.getAttribute('Target') || '').trim().replace(/^\/+/, '');
    if (!target) continue;
    try {
      const resolved = resolveZipPath('', target);
      if (zip.has(resolved)) return resolved;
    } catch {
      // Fall back to default document path.
    }
  }
  return 'word/document.xml';
}

function parseCoreTitle(coreXml, Parser) {
  const doc = parseXml(coreXml, Parser);
  if (!doc) return '';
  const all = doc.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    if (localNameOf(all[i]) === 'title') {
      const text = (all[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
  }
  return '';
}

function readOnOff(rPr, name) {
  const el = firstChild(rPr, name);
  if (!el) return null;
  const val = wAttr(el, 'val').trim().toLowerCase();
  if (val === '0' || val === 'false' || val === 'off') return false;
  return true;
}

function parseStyles(stylesXml, Parser) {
  const styles = new Map();
  const charStyles = new Map();
  let defaultLang = '';
  let defaultVanish = false;
  const doc = parseXml(stylesXml, Parser);
  if (!doc) return { styles, charStyles, defaultLang, defaultVanish };

  const root = doc.documentElement;
  const defaults = firstChild(root, 'docDefaults');
  const rPrDefault = firstChild(defaults, 'rPrDefault');
  const defaultRPr = firstChild(rPrDefault, 'rPr');
  const langEl = firstChild(defaultRPr, 'lang');
  if (langEl) defaultLang = cleanLang(wAttr(langEl, 'val'));
  defaultVanish = readOnOff(defaultRPr, 'vanish') === true;

  for (const styleEl of directChildren(root, 'style')) {
    const type = wAttr(styleEl, 'type').toLowerCase();
    const id = wAttr(styleEl, 'styleId').trim();
    if (!id) continue;
    const basedOn = wAttr(firstChild(styleEl, 'basedOn'), 'val').trim();
    const vanish = readOnOff(firstChild(styleEl, 'rPr'), 'vanish');
    if (type === 'character') {
      charStyles.set(id, { id, basedOn, vanish });
      continue;
    }
    if (type && type !== 'paragraph') continue;
    const name = wAttr(firstChild(styleEl, 'name'), 'val').trim();
    const pPr = firstChild(styleEl, 'pPr');
    const outlineEl = firstChild(pPr, 'outlineLvl');
    const rawLvl = outlineEl ? Number(wAttr(outlineEl, 'val')) : NaN;
    const outlineLvl = Number.isInteger(rawLvl) && rawLvl >= 0 && rawLvl <= 5 ? rawLvl : null;
    const numPr = firstChild(pPr, 'numPr');
    const numId = wAttr(firstChild(numPr, 'numId'), 'val');
    const hasNumPr = !!numPr && numId !== '0';
    styles.set(id, { id, name, basedOn, outlineLvl, hasNumPr, vanish });
  }
  return { styles, charStyles, defaultLang, defaultVanish };
}

function resolveStyleVanish(styleId, styleMap, visited = new Set()) {
  if (!styleId || visited.has(styleId)) return null;
  visited.add(styleId);
  const style = styleMap.get(styleId);
  if (!style) return null;
  if (style.vanish !== null && style.vanish !== undefined) return style.vanish;
  return style.basedOn ? resolveStyleVanish(style.basedOn, styleMap, visited) : null;
}

function kindFromStyleName(raw) {
  if (!raw) return null;
  const compact = raw.toLowerCase().replace(/[\s_-]+/g, '');
  const heading = /^(?:heading|h)([1-6])$/.exec(compact);
  if (heading) return `h${heading[1]}`;
  if (compact === 'title') return 'h1';
  if (compact === 'subtitle') return 'h2';
  if (compact === 'quote' || compact === 'intensequote' || compact === 'blockquote' || compact === 'blocktext') {
    return 'quote';
  }
  return null;
}

function classifyStyle(styleId, styles, visited = new Set()) {
  if (!styleId || visited.has(styleId)) return null;
  visited.add(styleId);

  const direct = kindFromStyleName(styleId);
  if (direct) return direct;

  const style = styles.get(styleId);
  if (!style) return null;

  const byName = kindFromStyleName(style.name);
  if (byName) return byName;
  if (style.outlineLvl !== null) return `h${style.outlineLvl + 1}`;
  if (style.basedOn) return classifyStyle(style.basedOn, styles, visited);
  return null;
}

function styleHasList(styleId, styles, visited = new Set()) {
  if (!styleId || visited.has(styleId)) return false;
  visited.add(styleId);
  const style = styles.get(styleId);
  if (!style) return false;
  if (style.hasNumPr) return true;
  return style.basedOn ? styleHasList(style.basedOn, styles, visited) : false;
}

function paragraphKind(pEl, styles) {
  const pPr = firstChild(pEl, 'pPr');
  if (!pPr) return 'p';

  const styleId = wAttr(firstChild(pPr, 'pStyle'), 'val').trim();
  const styleKind = classifyStyle(styleId, styles);
  if (styleKind && styleKind.startsWith('h')) return styleKind;

  const outlineEl = firstChild(pPr, 'outlineLvl');
  if (outlineEl) {
    const lvl = Number(wAttr(outlineEl, 'val'));
    if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) return `h${lvl + 1}`;
  }

  if (styleKind === 'quote') return 'quote';

  const numPr = firstChild(pPr, 'numPr');
  if (numPr) {
    const numId = wAttr(firstChild(numPr, 'numId'), 'val');
    if (numId !== '0') return 'li';
    return 'p';
  }

  if (styleHasList(styleId, styles)) return 'li';
  return 'p';
}

function isRunHidden(runEl, paraVanish, charStyles) {
  const rPr = firstChild(runEl, 'rPr');
  const direct = readOnOff(rPr, 'vanish');
  if (direct !== null) return direct;
  const rStyleId = wAttr(firstChild(rPr, 'rStyle'), 'val').trim();
  const charVanish = resolveStyleVanish(rStyleId, charStyles);
  if (charVanish !== null) return charVanish;
  return paraVanish;
}

function extractParagraph(pEl, langHolder, { styles, charStyles, defaultVanish }) {
  const pStyleId = wAttr(firstChild(firstChild(pEl, 'pPr'), 'pStyle'), 'val').trim();
  const styleVanish = resolveStyleVanish(pStyleId, styles);
  const paraVanish = styleVanish !== null ? styleVanish : defaultVanish;
  let out = '';

  function walk(node) {
    if (!node || node.nodeType !== 1) return;
    const tag = localNameOf(node);
    if (tag === 'r' && isRunHidden(node, paraVanish, charStyles)) return;
    if (SKIP_PARAGRAPH_NODES.has(tag)) {
      if (tag === 'rpr' && !langHolder.lang) {
        const langEl = firstChild(node, 'lang');
        if (langEl) langHolder.lang = cleanLang(wAttr(langEl, 'val'));
      }
      return;
    }
    if (tag === 't') {
      out += node.textContent || '';
      return;
    }
    if (tag === 'tab' || tag === 'br' || tag === 'cr') {
      out += ' ';
      return;
    }
    if (tag === 'nobreakhyphen') {
      out += '-';
      return;
    }
    if (tag === 'softhyphen') return;

    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) walk(child);
    }
  }

  for (let child = pEl.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) walk(child);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Extracts title, language, and structured reader blocks from a Word `.docx` file (`ArrayBuffer`
 * or `Uint8Array`). Resolves `{ title, lang, blocks, truncated }`.
 */
export async function extractDocx(input, {
  title = '',
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
  signal,
  DOMParser: Parser = globalThis.DOMParser,
  zipLimits,
} = {}) {
  if (signal?.aborted) throw docxError('cancelled', 'Reading the Word document was cancelled.');

  const bytes = toBytes(input);
  if (isOleCfbf(bytes)) {
    throw docxError('password', "This Word document is password-protected and can't be opened.");
  }

  const zip = openZip(bytes, zipLimits);
  if (zip.list().some((name) => /^(encryptedpackage|encryptioninfo)$/i.test(name))) {
    throw docxError('password', "This Word document is password-protected and can't be opened.");
  }

  const relsXml = zip.has('_rels/.rels') ? await zip.readText('_rels/.rels', { signal }) : '';
  const docPath = findDocumentPath(relsXml, zip, Parser);
  if (!zip.has(docPath)) {
    throw docxError('invalid', "This file can't be opened as a Word document.");
  }

  const coreTitle = zip.has('docProps/core.xml')
    ? parseCoreTitle(await zip.readText('docProps/core.xml', { signal }), Parser)
    : '';

  const styleInfo = zip.has('word/styles.xml')
    ? parseStyles(await zip.readText('word/styles.xml', { signal }), Parser)
    : { styles: new Map(), charStyles: new Map(), defaultLang: '', defaultVanish: false };
  const { styles, defaultLang } = styleInfo;

  if (signal?.aborted) throw docxError('cancelled', 'Reading the Word document was cancelled.');

  const docXml = await zip.readText(docPath, { signal });
  const doc = parseXml(docXml, Parser);
  if (!doc) {
    throw docxError('invalid', "This Word document's text is damaged and can't be opened.");
  }

  const body = firstChild(doc.documentElement, 'body') || doc.documentElement;
  const blocks = [];
  let chars = 0;
  let truncated = false;
  const langHolder = { lang: defaultLang };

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

  function pushBlock(kind, text) {
    if (!LETTER.test(text)) return;
    if (blocks.length >= maxBlocks || chars + text.length > maxChars) {
      if (blocks.length === 0 && maxBlocks > 0 && maxChars > 0) {
        const prefix = truncatePrefix(text, maxChars);
        if (LETTER.test(prefix)) {
          chars += prefix.length;
          blocks.push({ kind, text: prefix });
        }
      }
      truncated = true;
      return;
    }
    chars += text.length;
    blocks.push({ kind, text });
  }

  function walkContainer(container) {
    for (let child = container?.firstChild; child && !truncated; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const tag = localNameOf(child);
      if (tag === 'p') {
        const text = extractParagraph(child, langHolder, styleInfo);
        if (text) pushBlock(paragraphKind(child, styles), text);
      } else if (tag === 'tbl') {
        for (const row of directChildren(child, 'tr')) {
          for (const cell of directChildren(row, 'tc')) {
            walkContainer(cell);
            if (truncated) return;
          }
        }
      } else if (tag === 'sdt') {
        const content = firstChild(child, 'sdtContent');
        if (content) walkContainer(content);
      }
    }
  }

  walkContainer(body);

  if (!blocks.length) {
    throw docxError('no-text', 'This Word document has no readable text.');
  }

  return {
    title: coreTitle || title,
    lang: langHolder.lang,
    blocks,
    truncated,
  };
}
