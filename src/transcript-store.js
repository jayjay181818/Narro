// Live reading transcript kept in chrome.storage.session under `readerTranscript` so Tellry's
// side panel can show a clickable follow-along transcript — including for canvas/non-DOM pages
// like Google Docs and Kindle. Pure logic: no DOM, no chrome.* APIs.

export const READER_TRANSCRIPT_KEY = 'readerTranscript';

// Stays well within chrome.storage.session's 10 MB quota alongside readerDoc and readerState.
export const MAX_TRANSCRIPT_BYTES = 250 * 1024;
export const MAX_TRANSCRIPT_SENTENCES = 2000;
export const MAX_SENTENCE_CHARS = 4000;
export const MAX_TITLE_CHARS = 300;
export const MAX_URL_CHARS = 2048;

export const TRANSCRIPT_SOURCES = Object.freeze(['page', 'google-docs', 'reader', 'kindle', 'selection', 'pdf', 'ocr']);

const SOURCE_LABELS = Object.freeze({
  page: 'Web page',
  'google-docs': 'Google Docs',
  reader: 'Reader view',
  kindle: 'Kindle',
  selection: 'Selection',
  pdf: 'PDF',
  ocr: 'OCR',
});

const MAX_TOTAL_SENTENCES = 1_000_000;
const encoder = new TextEncoder();
const utf8Bytes = (text) => encoder.encode(text).length;
const isNonNegInt = (value) => Number.isInteger(value) && value >= 0;

/** Human-readable badge label for a transcript source. */
export function sourceLabel(source) {
  return typeof source === 'string' && Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : SOURCE_LABELS.page;
}

/** Identifies the canonical source tag for the page being read. */
export function detectSource({ kindle = false, docs = false, reader = false, pdf = false, selectionOnly = false, ocr = false } = {}) {
  if (ocr) return 'ocr';
  if (kindle) return 'kindle';
  if (docs) return 'google-docs';
  if (pdf) return 'pdf';
  if (reader) return 'reader';
  if (selectionOnly) return 'selection';
  return 'page';
}

/**
 * Validates and size-bounds a transcript payload for chrome.storage.session.
 * Keeps sentence index 0..N-1 aligned 1-to-1 with the reading tab's sentence list so clicking
 * any sentence seeks to that exact index. Returns null if the payload is invalid or empty.
 */
export function normalizeTranscript(raw, {
  maxSentences = MAX_TRANSCRIPT_SENTENCES,
  maxBytes = MAX_TRANSCRIPT_BYTES,
  now = Date.now(),
} = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isNonNegInt(raw.tabId)) return null;
  if (!Array.isArray(raw.sentences) || raw.sentences.length === 0) return null;

  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, MAX_URL_CHARS) : '';
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_TITLE_CHARS) : '';
  const source = typeof raw.source === 'string' && TRANSCRIPT_SOURCES.includes(raw.source) ? raw.source : 'page';
  const totalSentences = Number.isInteger(raw.totalSentences) && raw.totalSentences >= raw.sentences.length && raw.totalSentences <= MAX_TOTAL_SENTENCES
    ? raw.totalSentences
    : Math.min(raw.sentences.length, MAX_TOTAL_SENTENCES);
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0 ? raw.updatedAt : now;
  const sentenceCap = Number.isInteger(maxSentences) && maxSentences > 0 ? maxSentences : MAX_TRANSCRIPT_SENTENCES;
  const byteCap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TRANSCRIPT_BYTES;

  // Measure wrapper overhead using `truncated: false` (1 byte longer than `true`) so the final
  // serialized size is guaranteed never to exceed `byteCap`.
  const wrapper = { tabId: raw.tabId, url, title, source, sentences: [], totalSentences, truncated: false, updatedAt };
  let bytes = utf8Bytes(JSON.stringify(wrapper));
  if (bytes > byteCap) return null;

  const sentences = [];
  let truncated = raw.truncated === true;

  for (let i = 0; i < raw.sentences.length; i++) {
    if (i >= sentenceCap) {
      truncated = true;
      break;
    }
    const item = raw.sentences[i];
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !isNonNegInt(item.paragraphIndex)) {
      return null;
    }
    let text = item.text.trim();
    if (!text) return null;
    if (text.length > MAX_SENTENCE_CHARS) {
      text = text.slice(0, MAX_SENTENCE_CHARS);
      truncated = true;
    }
    const entry = { text, paragraphIndex: item.paragraphIndex };
    const entryBytes = utf8Bytes(JSON.stringify(entry)) + (sentences.length > 0 ? 1 : 0);
    if (bytes + entryBytes > byteCap) {
      truncated = true;
      break;
    }
    sentences.push(entry);
    bytes += entryBytes;
  }

  if (sentences.length === 0) return null;
  return { tabId: raw.tabId, url, title, source, sentences, totalSentences, truncated, updatedAt };
}

/** Whether `value` is a well-formed session transcript object. */
export function isValidTranscript(value) {
  if (!value || typeof value !== 'object') return false;
  if (!isNonNegInt(value.tabId)) return false;
  if (typeof value.url !== 'string' || typeof value.title !== 'string') return false;
  if (typeof value.source !== 'string' || !TRANSCRIPT_SOURCES.includes(value.source)) return false;
  if (typeof value.truncated !== 'boolean') return false;
  if (!Array.isArray(value.sentences) || value.sentences.length === 0) return false;
  if (!Number.isInteger(value.totalSentences) || value.totalSentences < value.sentences.length) return false;
  for (const item of value.sentences) {
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.text.trim() || !isNonNegInt(item.paragraphIndex)) {
      return false;
    }
  }
  return true;
}

/**
 * Converts a reading tab's sentences and paragraph spans (paragraphsOf) into compact
 * `[{ text, paragraphIndex }]` entries aligned 1-to-1 with sentence indexes.
 */
export function buildTranscriptSentences(sentences, paragraphs) {
  if (!Array.isArray(sentences) || sentences.length === 0) return [];
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  const out = [];
  let p = 0;
  for (let i = 0; i < sentences.length; i++) {
    while (p + 1 < list.length && i > list[p].end) p++;
    const paragraphIndex = list[p] && i >= list[p].start && i <= list[p].end ? p : 0;
    const text = typeof sentences[i]?.text === 'string' ? sentences[i].text.trim() : '';
    out.push({ text, paragraphIndex });
  }
  return out;
}

const sentencesOfTranscript = (input) => (Array.isArray(input) ? input : Array.isArray(input?.sentences) ? input.sentences : null);

/** Maps a 0-based sentence index to its 0-based paragraph index, or -1 if out of range. */
export function paragraphIndexForSentence(transcript, sentenceIndex) {
  const sentences = sentencesOfTranscript(transcript);
  if (!sentences || !isNonNegInt(sentenceIndex) || sentenceIndex >= sentences.length) return -1;
  const p = sentences[sentenceIndex]?.paragraphIndex;
  return isNonNegInt(p) ? p : -1;
}

/** Maps a 0-based paragraph index to its first sentence index, or -1 if not present. */
export function firstSentenceOfParagraph(transcript, paragraphIndex) {
  const sentences = sentencesOfTranscript(transcript);
  if (!sentences || !isNonNegInt(paragraphIndex)) return -1;
  for (let i = 0; i < sentences.length; i++) {
    if (sentences[i]?.paragraphIndex === paragraphIndex) return i;
  }
  return -1;
}

/** Returns the inclusive `{ start, end }` sentence index range for `paragraphIndex`, or null. */
export function sentenceRangeForParagraph(transcript, paragraphIndex) {
  const sentences = sentencesOfTranscript(transcript);
  if (!sentences || !isNonNegInt(paragraphIndex)) return null;
  let start = -1;
  let end = -1;
  for (let i = 0; i < sentences.length; i++) {
    if (sentences[i]?.paragraphIndex === paragraphIndex) {
      if (start < 0) start = i;
      end = i;
    } else if (start >= 0) {
      break;
    }
  }
  return start >= 0 ? { start, end } : null;
}

/**
 * Groups sentences into paragraph runs for rendering:
 * `[{ paragraphIndex, startIndex, endIndex, sentences: [{ index, text, paragraphIndex }] }]`.
 */
export function groupSentencesByParagraph(transcript) {
  const sentences = sentencesOfTranscript(transcript);
  if (!sentences || sentences.length === 0) return [];
  const groups = [];
  for (let i = 0; i < sentences.length; i++) {
    const item = sentences[i];
    const paragraphIndex = isNonNegInt(item?.paragraphIndex) ? item.paragraphIndex : 0;
    const text = typeof item?.text === 'string' ? item.text : '';
    const last = groups[groups.length - 1];
    if (last && last.paragraphIndex === paragraphIndex) {
      last.endIndex = i;
      last.sentences.push({ index: i, text, paragraphIndex });
    } else {
      groups.push({
        paragraphIndex,
        startIndex: i,
        endIndex: i,
        sentences: [{ index: i, text, paragraphIndex }],
      });
    }
  }
  return groups;
}
