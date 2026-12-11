// Pure-JS Markdown extractor for Tellry's reader view.
//
// Parses ATX & Setext headings, blockquotes, unordered & ordered lists, paragraphs, and GFM tables
// into structured reader-doc.js blocks (h1-h6, p, li, quote), stripping fenced code blocks,
// horizontal rules, inline Markdown syntax, links/images, and raw HTML tags so only clean spoken
// text remains.
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';

const LETTER = /[\p{L}\p{N}]/u;
const IMAGE_FILENAME_RE = /^[\w.-]+\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const GENERIC_ALT_RE = /^(image|img|photo|picture|icon|logo|banner|thumbnail|spacer|divider|dot)$/i;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
};

function decodeHtmlEntities(text) {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, name) => {
    if (hex) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return Object.hasOwn(NAMED_ENTITIES, name.toLowerCase()) ? NAMED_ENTITIES[name.toLowerCase()] : full;
  });
}

function isMeaningfulAlt(alt) {
  const cleaned = alt.replace(/\s+/g, ' ').trim();
  if (!LETTER.test(cleaned)) return false;
  if (IMAGE_FILENAME_RE.test(cleaned)) return false;
  if (GENERIC_ALT_RE.test(cleaned)) return false;
  return true;
}

// Precomputes matching `[` -> `]`, `(` -> `)`, and next-`]` positions in a single linear pass so
// pathological inputs with many unmatched delimiters never degrade to quadratic scanning.
function indexDelimiters(input) {
  const n = input.length;
  const bracketMatch = new Int32Array(n);
  const parenMatch = new Int32Array(n);
  const nextCloseBracket = new Int32Array(n);
  bracketMatch.fill(-1);
  parenMatch.fill(-1);

  const bStack = [];
  const pStack = [];
  for (let p = 0; p < n; p++) {
    const ch = input[p];
    if (ch === '\\' && p + 1 < n) {
      p++;
      continue;
    }
    if (ch === '[') bStack.push(p);
    else if (ch === ']' && bStack.length) bracketMatch[bStack.pop()] = p;
    else if (ch === '(') pStack.push(p);
    else if (ch === ')' && pStack.length) parenMatch[pStack.pop()] = p;
  }

  let lastClose = -1;
  for (let p = n - 1; p >= 0; p--) {
    if (input[p] === ']') lastClose = p;
    nextCloseBracket[p] = lastClose;
  }

  return { bracketMatch, parenMatch, nextCloseBracket };
}

// Replaces Markdown links [label](url) / [label][ref] and images ![alt](url) / ![alt][ref],
// supporting balanced parentheses inside URLs (e.g. Wikipedia links) and nested images inside links.
function replaceLinksAndImages(input, { imagesOnly = false } = {}) {
  if (!input.includes('[')) return input;
  const { bracketMatch, parenMatch, nextCloseBracket } = indexDelimiters(input);
  let out = '';
  let i = 0;
  while (i < input.length) {
    const isImage = input[i] === '!' && input[i + 1] === '[';
    const isLink = !imagesOnly && input[i] === '[';
    if (!isImage && !isLink) {
      out += input[i++];
      continue;
    }
    const openBracket = isImage ? i + 1 : i;
    const labelEnd = bracketMatch[openBracket];
    if (labelEnd < 0) {
      out += input[i++];
      continue;
    }
    const label = input.slice(openBracket + 1, labelEnd);
    const j = labelEnd + 1;
    const next = input[j];

    // Inline destination: (url "title")
    if (next === '(') {
      const closeParen = parenMatch[j];
      if (closeParen >= 0) {
        out += isImage ? (isMeaningfulAlt(label) ? label.trim() : '') : label;
        i = closeParen + 1;
        continue;
      }
    }

    // Reference destination: [ref] or []
    if (next === '[') {
      const closeRef = j + 1 < input.length ? nextCloseBracket[j + 1] : -1;
      if (closeRef >= 0) {
        out += isImage ? (isMeaningfulAlt(label) ? label.trim() : '') : label;
        i = closeRef + 1;
        continue;
      }
    }

    out += input[i++];
  }
  return out;
}

const HTML_BLOCK_TAGS = new Set([
  'br', 'p', 'div', 'li', 'tr', 'td', 'th',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'section', 'article', 'header', 'footer', 'hr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style']);

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code) {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isTagBoundary(ch) {
  return !ch || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function findTagEnd(s, start) {
  let quote = '';
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
    else if (ch === '<') return -1;
  }
  return -1;
}

function findRawTextClose(lower, tagName, from) {
  const needle = `</${tagName}`;
  let pos = from;
  while (pos < lower.length) {
    const hit = lower.indexOf(needle, pos);
    if (hit < 0) return lower.length;
    const afterName = hit + needle.length;
    if (isTagBoundary(lower[afterName])) {
      const gt = lower.indexOf('>', afterName);
      return gt >= 0 ? gt + 1 : lower.length;
    }
    pos = afterName;
  }
  return lower.length;
}

function stripRawHtmlOnce(s) {
  if (!s.includes('<')) return s;
  const lower = s.toLowerCase();
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '<') {
      out += s[i++];
      continue;
    }
    // HTML comment: <!-- ... --> or <!-- ... --!> (unclosed consumes to end).
    if (s.startsWith('<!--', i)) {
      const a = s.indexOf('-->', i + 4);
      const b = s.indexOf('--!>', i + 4);
      if (a >= 0 && (b < 0 || a < b)) i = a + 3;
      else if (b >= 0) i = b + 4;
      else i = s.length;
      out += ' ';
      continue;
    }
    let j = i + 1;
    const closing = s[j] === '/';
    if (closing) j++;
    if (j < s.length && isAsciiLetter(s.charCodeAt(j))) {
      const nameStart = j;
      while (j < s.length && isTagNameChar(s.charCodeAt(j))) j++;
      if (j < s.length && isTagBoundary(s[j])) {
        const tag = lower.slice(nameStart, j);
        const end = findTagEnd(s, j);
        if (end >= 0) {
          if (!closing && RAW_TEXT_TAGS.has(tag)) {
            i = findRawTextClose(lower, tag, end + 1);
            out += ' ';
            continue;
          }
          i = end + 1;
          if (HTML_BLOCK_TAGS.has(tag)) out += ' ';
          continue;
        }
      }
    }
    out += s[i++];
  }
  return out;
}

function stripRawHtml(text) {
  let s = text;
  // Repeat until stable so nested tricks like <scr<b>ipt>alert(1)</script > cannot survive.
  let prev;
  do {
    prev = s;
    s = stripRawHtmlOnce(s);
  } while (s !== prev);
  return s;
}

/**
 * Strips inline Markdown formatting (**bold**, *italic*, `code`, ~~strike~~, links, images,
 * autolinks, and raw HTML tags) returning plain readable text.
 */
export function stripInlineMarkdown(raw) {
  if (!raw) return '';
  let text = String(raw);

  // 1. Protect inline code spans (`code` or ``code``) so underscores/asterisks inside stay intact.
  const codeSpans = [];
  text = text.replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, inner) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(inner.trim());
    return token;
  });

  // 2. Protect backslash escapes (\*, \_, \[, etc.).
  const escapes = [];
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, (_, ch) => {
    const token = `\u0000ESC${escapes.length}\u0000`;
    escapes.push(ch);
    return token;
  });

  // 3. Images first (so linked images [![alt](img)](url) resolve cleanly), then links.
  text = replaceLinksAndImages(text, { imagesOnly: true });
  text = replaceLinksAndImages(text, { imagesOnly: false });

  // 4. Autolinks: drop bare <https://...> URLs; keep email addresses cleanly.
  text = text.replace(/<https?:\/\/[^>\s]+>/gi, '');
  text = text.replace(/<mailto:([^>\s]+)>/gi, '$1');
  text = text.replace(/<([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>/g, '$1');

  // 5. Strip raw HTML tags & script/style blocks safely.
  text = stripRawHtml(text);

  // 6. Strip strikethrough, bold, italic (two passes for nested emphasis like **bold *and italic***).
  for (let pass = 0; pass < 2; pass++) {
    text = text
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^\s*](?:[^*]*[^\s*])?)\*/g, '$1')
      .replace(/(?<![\p{L}\p{N}])___([^_]+)___(?![\p{L}\p{N}])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}])__([^_]+)__(?![\p{L}\p{N}])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}])_([^\s_](?:[^_]*[^\s_])?)_(?![\p{L}\p{N}])/gu, '$1');
  }

  // 7. Restore code spans and backslash escapes.
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] ?? '');
  text = text.replace(/\u0000ESC(\d+)\u0000/g, (_, idx) => escapes[Number(idx)] ?? '');

  // 8. Decode HTML entities and normalize whitespace.
  text = decodeHtmlEntities(text);
  return text.replace(/\s+/g, ' ').trim();
}

const ATX_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_H1_RE = /^[ ]{0,3}=+[ \t]*$/;
const SETEXT_H2_RE = /^[ ]{0,3}-+[ \t]*$/;
const HR_RE = /^[ ]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const QUOTE_RE = /^[ ]{0,3}>/;
const UL_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const OL_RE = /^([ \t]*)\d{1,9}[.)][ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[[ xX]\][ \t]+/;
const REF_DEF_RE = /^[ ]{0,3}\[[^\]]+\]:[ \t]*\S/;
const TABLE_SEP_RE = /^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/;

function parseFrontmatter(lines) {
  if (lines[0]?.trim() !== '---') return { start: 0, title: '' };
  let title = '';
  const limit = Math.min(lines.length, 60);
  let sawField = false;
  for (let i = 1; i < limit; i++) {
    const line = lines[i].trim();
    if (line === '---' || line === '...') {
      return sawField ? { start: i + 1, title } : { start: 0, title: '' };
    }
    if (!line) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      sawField = true;
      if (kv[1].toLowerCase() === 'title' && !title) {
        title = kv[2].trim().replace(/^['"]|['"]$/g, '').trim();
      }
    } else if (!/^[ \t]+/.test(lines[i]) && !line.startsWith('- ')) {
      return { start: 0, title: '' };
    }
  }
  return { start: 0, title: '' };
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(stripInlineMarkdown(cur));
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(stripInlineMarkdown(cur));
  return cells.filter(Boolean);
}

function isBlockStart(line) {
  return ATX_RE.test(line)
    || FENCE_RE.test(line)
    || HR_RE.test(line)
    || QUOTE_RE.test(line)
    || UL_RE.test(line)
    || OL_RE.test(line);
}

/**
 * Extracts structured reader blocks (`h1`–`h6`, `p`, `li`, `quote`) from Markdown text.
 * Returns `{ title, lang, blocks, truncated }`.
 */
export function extractMarkdown(raw, {
  title = '',
  maxChars = MAX_READER_CHARS,
  maxBlocks = MAX_READER_BLOCKS,
} = {}) {
  const source = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const fm = parseFrontmatter(lines);

  const blocks = [];
  let chars = 0;
  let truncated = false;
  let paragraph = [];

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

  function emit(kind, text) {
    if (truncated) return;
    const cleaned = stripInlineMarkdown(text);
    if (!LETTER.test(cleaned)) return;
    if (blocks.length >= maxBlocks || chars + cleaned.length > maxChars) {
      if (blocks.length === 0 && maxBlocks > 0 && maxChars > 0) {
        const prefix = truncatePrefix(cleaned, maxChars);
        if (LETTER.test(prefix)) {
          chars += prefix.length;
          blocks.push({ kind, text: prefix });
        }
      }
      truncated = true;
      return;
    }
    chars += cleaned.length;
    blocks.push({ kind, text: cleaned });
  }

  function flushParagraph(kind = 'p') {
    if (!paragraph.length) return;
    const joined = paragraph.join(' ');
    paragraph = [];
    emit(kind, joined);
  }

  let i = fm.start;
  while (i < lines.length && !truncated) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      i++;
      continue;
    }

    // Multi-line raw HTML comments / script / style blocks.
    if (/^<!--/.test(trimmed)) {
      flushParagraph();
      while (i < lines.length && !lines[i].includes('-->')) i++;
      i++;
      continue;
    }
    if (/^<(script|style)\b/i.test(trimmed)) {
      flushParagraph();
      const tag = /^<(script|style)\b/i.exec(trimmed)[1].toLowerCase();
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      while (i < lines.length && !closeRe.test(lines[i])) i++;
      i++;
      continue;
    }

    // Fenced code blocks: skip entirely so raw code syntax isn't spoken aloud.
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      flushParagraph();
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const closeFence = new RegExp(`^[ ]{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);
      i++;
      while (i < lines.length && !closeFence.test(lines[i])) i++;
      if (i < lines.length) i++;
      continue;
    }

    // Setext headings (only when immediately following paragraph lines).
    if (paragraph.length > 0 && SETEXT_H1_RE.test(line)) {
      flushParagraph('h1');
      i++;
      continue;
    }
    if (paragraph.length > 0 && SETEXT_H2_RE.test(line)) {
      flushParagraph('h2');
      i++;
      continue;
    }

    // Horizontal rules / thematic breaks.
    if (HR_RE.test(line)) {
      flushParagraph();
      i++;
      continue;
    }

    // ATX headings (# to ######).
    const atx = ATX_RE.exec(line);
    if (atx) {
      flushParagraph();
      const level = atx[1].length;
      const headingText = (atx[2] || '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      emit(`h${level}`, headingText);
      i++;
      continue;
    }

    // Reference-style link definitions: [id]: https://...
    if (paragraph.length === 0 && REF_DEF_RE.test(line)) {
      i++;
      continue;
    }

    // Blockquotes (> ...).
    if (QUOTE_RE.test(line)) {
      flushParagraph();
      const quoteLines = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^[ ]{0,3}(?:>[ \t]?)+/, ''));
        i++;
      }
      // Split blockquote into clean quote paragraphs, skipping fenced code blocks inside quotes.
      let qBuf = [];
      let qFence = null;
      const flushQuote = () => {
        if (!qBuf.length) return;
        emit('quote', qBuf.join(' '));
        qBuf = [];
      };
      for (const qLine of quoteLines) {
        if (qFence) {
          if (qFence.test(qLine)) qFence = null;
          continue;
        }
        const qf = FENCE_RE.exec(qLine);
        if (qf) {
          flushQuote();
          qFence = new RegExp(`^[ ]{0,3}${qf[1][0] === '`' ? '`' : '~'}{${qf[1].length},}[ \\t]*$`);
          continue;
        }
        if (!qLine.trim()) flushQuote();
        else qBuf.push(qLine.trim());
      }
      flushQuote();
      continue;
    }

    // Unordered and ordered lists.
    const listMatch = UL_RE.exec(line) || OL_RE.exec(line);
    if (listMatch) {
      flushParagraph();
      const itemParts = [listMatch[2].replace(TASK_PREFIX_RE, '').trim()];
      i++;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) break;
        if (isBlockStart(nextLine)) break;
        itemParts.push(nextLine.trim());
        i++;
      }
      emit('li', itemParts.join(' '));
      continue;
    }

    // GFM pipe tables: header row + separator row + body rows.
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      flushParagraph();
      const headerCells = splitTableRow(line);
      if (headerCells.length) emit('p', headerCells.join(' — '));
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !isBlockStart(lines[i])) {
        const rowCells = splitTableRow(lines[i]);
        if (rowCells.length) emit('p', rowCells.join(' — '));
        i++;
      }
      continue;
    }

    paragraph.push(trimmed);
    i++;
  }

  flushParagraph();

  const inferredTitle = title || fm.title || (blocks[0]?.kind === 'h1' ? blocks[0].text : '');
  return {
    title: inferredTitle,
    lang: '',
    blocks,
    truncated,
  };
}

/**
 * Heuristic check for whether pasted text looks like Markdown (for Reader view's Paste text
 * auto-detection). Conservative enough that ordinary plain prose returns false.
 */
export function looksLikeMarkdown(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) return false;
  if (/^[ ]{0,3}#{1,6}[ \t]+\S/m.test(text)) return true;
  if (/^[ ]{0,3}(`{3,}|~{3,})/m.test(text)) return true;
  if (/\[[^\]\n]+\]\((?:https?:\/\/|mailto:|\/|\.\.?\/)[^)\s]+[^)]*\)/.test(text)) return true;
  if (/\*\*[^*\n]+\*\*/.test(text) || /~~[^~\n]+~~/.test(text)) return true;
  if (/^[ ]{0,3}>[ \t]+\S/m.test(text)) return true;
  if (/^[ \t]*[-*+][ \t]+\S.*\n[ \t]*[-*+][ \t]+\S/m.test(text)) return true;
  if (/^[ \t]*1[.)][ \t]+\S.*\n[ \t]*2[.)][ \t]+\S/m.test(text)) return true;
  if (/^\S.+\n[ ]{0,3}(?:={3,}|-{3,})[ \t]*$/m.test(text)) return true;
  return false;
}
