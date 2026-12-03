// Readable text from a PDF's text items (as PDF.js's getTextContent gives them), and which pages to
// read. Pure: PDF.js itself is loaded by pdf-extract.js.
//
// A PDF has no paragraphs, only pieces of text placed on the page. Lines are rebuilt from where the
// pieces sit, paragraphs from the gaps between lines, and words hyphenated across a line end are
// joined again. Sentences carry their page, so reading can follow the PDF page by page.
import { splitSentences } from './text.js';

/** Whether an address looks like a PDF file. */
export function isPdfUrl(url) {
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * The pages a range such as "1-3, 5, 8-" means, as page numbers from 1, in order, each once.
 * Empty or "all" means every page. With `labels` (the PDF's page labels, one per page) and
 * by: 'label', each end is a page label as printed ("iv", "12") rather than a page's place in the
 * file. Throws a RangeError naming what it couldn't read.
 */
export function parsePageRange(spec, numPages, { labels = null, by = 'index' } = {}) {
  if (!Number.isInteger(numPages) || numPages < 1) throw new RangeError('The PDF has no pages.');
  const all = () => Array.from({ length: numPages }, (_, i) => i + 1);
  const text = String(spec ?? '').trim();
  if (!text || /^all$/i.test(text)) return all();
  const byLabel = by === 'label' && Array.isArray(labels);
  const page = (token, edge) => {
    if (token === '') return edge === 'start' ? 1 : numPages;
    if (byLabel) {
      const at = labels.findIndex((label) => String(label ?? '').trim().toLowerCase() === token.toLowerCase());
      if (at >= 0) return at + 1;
      throw new RangeError(`There's no page labelled "${token}".`);
    }
    if (!/^\d+$/.test(token)) throw new RangeError(`"${token}" isn't a page number.`);
    const number = Number(token);
    if (number < 1 || number > numPages) throw new RangeError(`There's no page ${number}: the PDF has ${numPages}.`);
    return number;
  };
  const pages = new Set();
  for (const part of text.split(/[,;]+/)) {
    const token = part.trim();
    if (!token) continue;
    // A whole label wins over reading it as a range, since labels such as "A-1" hold dashes.
    const whole = byLabel && labels.findIndex((label) => String(label ?? '').trim().toLowerCase() === token.toLowerCase());
    if (byLabel && whole >= 0) {
      pages.add(whole + 1);
      continue;
    }
    const range = /^(.*?)\s*[-–]\s*(.*)$/.exec(token);
    if (!range) {
      pages.add(page(token, 'start'));
      continue;
    }
    const from = page(range[1].trim(), 'start');
    const to = page(range[2].trim(), 'end');
    if (from > to) throw new RangeError(`"${token}" runs backwards.`);
    for (let p = from; p <= to; p++) pages.add(p);
  }
  if (!pages.size) throw new RangeError('No pages were given.');
  return [...pages].sort((a, b) => a - b);
}

// The parts of a text item that matter here: its text, where it starts, how wide and tall it is.
function piece(item) {
  const [a, b, , d, x, y] = item.transform || [1, 0, 0, 1, 0, 0];
  const height = Math.abs(item.height || Math.hypot(b, d) || Math.hypot(a, b) || 1);
  return { str: item.str ?? '', x, y, width: item.width || 0, height, eol: !!item.hasEOL };
}

const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/**
 * Lines of text from one page's text items: [{ text, y, height }], top to bottom as the PDF lists
 * them. Pieces on one baseline join, with a space where there's a gap between them.
 */
export function pageLines(items) {
  const lines = [];
  let line = null;
  let last = null;
  for (const item of items || []) {
    if (typeof item?.str !== 'string') continue; // marked-content markers
    const p = piece(item);
    const sameLine = line && last && !last.eol && Math.abs(p.y - last.y) <= Math.max(p.height, last.height) * 0.5;
    if (!sameLine) {
      if (line && line.text.trim()) lines.push(line);
      line = { text: '', y: p.y, height: p.height };
    } else if (p.str && !/\s$/.test(line.text) && !/^\s/.test(p.str) && p.x - (last.x + last.width) > p.height * 0.15) {
      line.text += ' ';
    }
    line.text += p.str;
    line.height = Math.max(line.height, p.height);
    last = p;
  }
  if (line && line.text.trim()) lines.push(line);
  return lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() }));
}

// A line that is only a page number or "Page 3 of 9": running page furniture, not text to read.
const PAGE_NUMBER = /^(page\s+)?\d{1,4}(\s+(of|\/)\s+\d{1,4})?$|^[-–—]\s*\d{1,4}\s*[-–—]$/i;

/**
 * Paragraphs from a page's lines: a new one starts where the gap to the next line is well over the
 * page's usual line spacing. A word split by a hyphen at a line end is joined again. Lines that are
 * only page numbers are left out.
 */
export function pageBlocks(items) {
  const lines = pageLines(items).filter((line) => !PAGE_NUMBER.test(line.text));
  if (!lines.length) return [];
  const gaps = [];
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > 0) gaps.push(gap);
  }
  const usual = median(gaps) || lines[0].height * 1.2;
  const blocks = [];
  let text = '';
  for (let i = 0; i < lines.length; i++) {
    const { text: lineText } = lines[i];
    if (i > 0) {
      const gap = lines[i - 1].y - lines[i].y;
      // Further apart than usual, or going back up the page (a new column): a new paragraph.
      if (gap > usual * 1.5 || gap < -lines[i].height) {
        blocks.push(text);
        text = '';
      }
    }
    text = joinLine(text, lineText);
  }
  if (text) blocks.push(text);
  return blocks.filter((block) => /[\p{L}\p{N}]/u.test(block));
}

// Joins a line onto the paragraph so far: "exam-" + "ple" makes "example", otherwise a space.
function joinLine(text, line) {
  if (!text) return line;
  if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(line)) return text.slice(0, -1) + line;
  return `${text} ${line}`;
}

/**
 * The reading list for some pages ([{ page, blocks }], in order): [{ text, blockIndex, page }],
 * like the reading list of a web page (text.js), so chunks.js groups it the same way. A paragraph
 * cut off at the bottom of a page and carried on at the top of the next is read as one; each
 * sentence keeps the page it starts on.
 */
export function pdfSentences(pages, { lang = 'en' } = {}) {
  // Paragraphs across pages, each with where its pages start inside its text.
  const paragraphs = [];
  let previousPage = null;
  for (const { page, blocks } of pages) {
    blocks.forEach((block, i) => {
      const last = paragraphs.at(-1);
      const continues = i === 0 && last && previousPage === page - 1 && !/[.!?…:]["'”’)\]]*$/.test(last.text) && /^\p{Ll}/u.test(block);
      if (continues) {
        const joined = joinLine(last.text, block);
        last.starts.push({ offset: joined.length - block.length, page });
        last.text = joined;
      } else {
        paragraphs.push({ text: block, starts: [{ offset: 0, page }] });
      }
    });
    previousPage = page;
  }
  const sentences = [];
  paragraphs.forEach(({ text, starts }, blockIndex) => {
    for (let { start, end } of splitSentences(text, lang)) {
      while (start < end && /\s/.test(text[start])) start++;
      while (end > start && /\s/.test(text[end - 1])) end--;
      const sentence = text.slice(start, end).replace(/\s+/g, ' ');
      if (!/[\p{L}\p{N}]/u.test(sentence)) continue;
      const page = starts.filter((s) => s.offset <= start).at(-1).page;
      sentences.push({ text: sentence, blockIndex, page });
    }
  });
  return sentences;
}
