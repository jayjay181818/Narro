// Pure text extraction helpers for OCR output (Tesseract.js paragraphs -> clean reading blocks
// and sentences). Kept free of tesseract.js so content scripts and reader pages stay lightweight.
import { layoutParagraphs } from './kindle-text.js';
import { splitSentences } from './text.js';

const READABLE = /[\p{L}\p{N}]/u;

/**
 * Joins a single OCR paragraph's words into clean text, mending words hyphenated across line breaks.
 */
function joinParagraphWords(words) {
  let text = '';
  let previous = null;
  for (const word of words) {
    const piece = String(word?.text ?? '').trim();
    if (!piece) continue;
    if (text) {
      if (previous && previous.line !== word.line && /[\p{L}][-\u00ad]$/u.test(text) && /^\p{Ll}/u.test(piece)) {
        text = text.slice(0, -1) + piece;
      } else {
        text += ` ${piece}`;
      }
    } else {
      text = piece;
    }
    previous = word;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Converts structured OCR paragraphs (from `ocrParagraphs`) into reading-order paragraph strings,
 * resolving multi-column gutters and hyphenated line breaks.
 */
export function paragraphsToBlocks(paragraphs) {
  if (!Array.isArray(paragraphs) || !paragraphs.length) return [];
  const blocks = [];
  for (const paragraph of layoutParagraphs(paragraphs)) {
    const text = joinParagraphWords(paragraph.words);
    if (READABLE.test(text)) blocks.push(text);
  }
  return blocks;
}

/**
 * Converts structured OCR paragraphs into plain multi-paragraph text.
 */
export function paragraphsToText(paragraphs) {
  return paragraphsToBlocks(paragraphs).join('\n\n');
}

/**
 * Extracts clean paragraph strings from an OCR result (`{ paragraphs?, text? }`).
 */
export function ocrResultToBlocks(result) {
  if (!result || typeof result !== 'object') return [];
  const fromParagraphs = paragraphsToBlocks(result.paragraphs);
  if (fromParagraphs.length) return fromParagraphs;
  if (typeof result.text !== 'string') return [];
  return result.text
    .split(/\r?\n\s*\r?\n/)
    .map((block) => block.replace(/\s+/g, ' ').trim())
    .filter((block) => READABLE.test(block));
}

/**
 * Converts an OCR result into Tellry's sentence reading list (`[{ text, blockIndex }]`) and
 * paragraph blocks (`string[]`). Keeps incomplete trailing sentences (captions, headings, labels).
 */
export function ocrResultToSentences(result, { lang = 'en' } = {}) {
  const blocks = ocrResultToBlocks(result);
  const sentences = [];
  blocks.forEach((block, blockIndex) => {
    for (let { start, end } of splitSentences(block, lang)) {
      while (start < end && /\s/.test(block[start])) start++;
      while (end > start && /\s/.test(block[end - 1])) end--;
      const text = block.slice(start, end).replace(/\s+/g, ' ').trim();
      if (!READABLE.test(text)) continue;
      sentences.push({ text, blockIndex });
    }
  });
  return { blocks, sentences };
}
