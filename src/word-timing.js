// When each word of a clip is spoken, for following the voice word by word.
//
// A clip's word timings are { source, words }: `words` is [{ start, end, time, endTime }] in the
// clip's text order, start..end the word's characters in the clip text and time..endTime its
// seconds into the clip's audio (media time, so the playback speed doesn't change them).
// `source` says how far to trust them:
//   'provider'  the voice service said when each character was spoken (ElevenLabs)
//   'estimate'  spread over the clip by word length and punctuation, inside the clip's speech
// System voices (chrome.tts) report words live instead, as character positions: see ttsWordSpan.

/**
 * The language to find words in, from what a page says its text is in (a BCP 47 tag such as en-GB,
 * or pt_BR as some pages write it): its canonical form, or English when it isn't a language tag.
 */
export function textLang(lang) {
  if (typeof lang !== 'string' || !lang.trim() || lang.length > 35) return 'en';
  try {
    return Intl.getCanonicalLocales(lang.trim().replace(/_/g, '-'))[0] || 'en';
  } catch {
    return 'en';
  }
}

/** The words in `text`, as [{ start, end }] character offsets. Punctuation and spaces are not words. */
export function wordSpans(text, lang = 'en') {
  let segmenter;
  try {
    segmenter = new Intl.Segmenter(lang, { granularity: 'word' });
  } catch {
    segmenter = new Intl.Segmenter('en', { granularity: 'word' });
  }
  const spans = [];
  for (const { segment, index, isWordLike } of segmenter.segment(text)) {
    if (isWordLike) spans.push({ start: index, end: index + segment.length });
  }
  return spans;
}

// How long a reader pauses after a word, in characters' worth of time, by what follows it.
function pauseAfter(between) {
  if (/[.!?…。！？]/.test(between)) return 6;
  if (/[,;:—–()]/.test(between)) return 3;
  return 1;
}

/**
 * Word timings estimated for `text` spoken in `duration` seconds: each word gets time in proportion
 * to its length plus the pause its punctuation suggests, inside the stretch of the clip that holds
 * speech (`speech`, from speechSpan; the whole clip if not given).
 */
export function estimateWordTimings(text, duration, { lang = 'en', speech = null } = {}) {
  const spans = wordSpans(text, lang);
  if (!spans.length || !(duration > 0)) return { source: 'estimate', words: [] };
  const from = Math.max(0, Math.min(speech?.start ?? 0, duration));
  const to = Math.max(from, Math.min(speech?.end ?? duration, duration));
  const weights = spans.map((span, i) => {
    const next = spans[i + 1]?.start ?? text.length;
    return { word: span.end - span.start, pause: pauseAfter(text.slice(span.end, next)) };
  });
  const total = weights.reduce((sum, w) => sum + w.word + w.pause, 0);
  const scale = (to - from) / total;
  let at = 0;
  const words = spans.map((span, i) => {
    const time = from + at * scale;
    at += weights[i].word;
    const endTime = from + at * scale;
    at += weights[i].pause;
    return { ...span, time: round(time), endTime: round(endTime) };
  });
  return { source: 'estimate', words };
}

const round = (seconds) => Math.round(seconds * 1000) / 1000;

/**
 * Word timings from a character alignment such as ElevenLabs sends ({ characters,
 * character_start_times_seconds, character_end_times_seconds }), or null when it doesn't fit the
 * text: missing, malformed, or matching less than 90% of the text's characters.
 */
export function alignWordTimings(text, alignment, { lang = 'en' } = {}) {
  const chars = alignment?.characters;
  const starts = alignment?.character_start_times_seconds;
  const ends = alignment?.character_end_times_seconds;
  if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends)) return null;
  if (chars.length !== starts.length || chars.length !== ends.length || !chars.length) return null;
  const times = characterTimes(text, chars, starts, ends);
  if (!times) return null;
  const spans = wordSpans(text, lang);
  const words = [];
  for (const span of spans) {
    let time = Infinity;
    let endTime = -Infinity;
    for (let i = span.start; i < span.end; i++) {
      if (!times[i]) continue;
      time = Math.min(time, times[i][0]);
      endTime = Math.max(endTime, times[i][1]);
    }
    words.push(Number.isFinite(time) ? { ...span, time: round(time), endTime: round(Math.max(time, endTime)) } : { ...span, time: null, endTime: null });
  }
  fillGaps(words);
  // Times only go forward: a word can't start before the one ahead of it.
  for (let i = 1; i < words.length; i++) {
    if (words[i].time < words[i - 1].time) words[i].time = words[i - 1].time;
    if (words[i].endTime < words[i].time) words[i].endTime = words[i].time;
  }
  return { source: 'provider', words };
}

// [start, end] seconds for each character of `text` (undefined where the alignment has none), by
// walking the text and the aligned characters together. Spaces may differ between them, and the
// service may drop or add a character here and there; anything worse returns null.
function characterTimes(text, chars, starts, ends) {
  const times = new Array(text.length);
  const valid = (j) => Number.isFinite(starts[j]) && Number.isFinite(ends[j]);
  let i = 0;
  let j = 0;
  let matched = 0;
  const needed = (text.match(/\S/g) || []).length;
  while (i < text.length && j < chars.length) {
    const c = String(chars[j]);
    if (text.startsWith(c, i) && c.length) {
      if (valid(j)) for (let k = 0; k < c.length; k++) times[i + k] = [starts[j], ends[j]];
      if (/\S/.test(c)) matched += (c.match(/\S/g) || []).length;
      i += c.length;
      j++;
    } else if (/\s/.test(text[i])) i++;
    else if (!c.trim()) j++;
    else {
      // Resynchronise: the service skipped a character of the text, or added one of its own.
      const ahead = chars.slice(j + 1, j + 4).findIndex((d) => text.startsWith(String(d), i));
      if (ahead >= 0) j += ahead + 1;
      else i++;
    }
  }
  return needed && matched / needed >= 0.9 ? times : null;
}

// Words the alignment gave no time get one between their neighbours'.
function fillGaps(words) {
  for (let i = 0; i < words.length; i++) {
    if (words[i].time !== null) continue;
    let j = i;
    while (j < words.length && words[j].time === null) j++;
    const before = words[i - 1]?.endTime ?? words[j]?.time ?? 0;
    const after = words[j]?.time ?? before;
    const step = (after - before) / (j - i);
    for (let k = i; k < j; k++) {
      words[k].time = round(before + step * (k - i));
      words[k].endTime = round(before + step * (k - i + 1));
    }
    i = j;
  }
}

/**
 * The stretch of a clip that holds speech, from its visualizer levels (levels.js): from the first
 * frame louder than `threshold` (0–1 of the clip's loudest, on its 45 dB scale) to the last.
 * Null when no frame is that loud.
 */
export function speechSpan(levels, threshold = 0.2) {
  const { fps, bands, data } = levels || {};
  if (!fps || !bands || !data?.length) return null;
  const frames = Math.floor(data.length / bands);
  const loud = (frame) => {
    let peak = 0;
    for (let band = 0; band < bands; band++) peak = Math.max(peak, data[frame * bands + band]);
    return peak / 255 > threshold;
  };
  let first = 0;
  while (first < frames && !loud(first)) first++;
  if (first === frames) return null;
  let last = frames - 1;
  while (last > first && !loud(last)) last--;
  return { start: first / fps, end: (last + 1) / fps };
}

/** Index of the word being spoken `time` seconds into the clip, or -1 before the first. */
export function wordAt(words, time) {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (words[mid].time <= time) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * The word a chrome.tts 'word' event points at in `text`, as { start, end }: Chrome gives the
 * character index where the word starts and, from most voices, its length. Without a length (or
 * with one that runs past the text), the word runs to the end of the word at that index.
 */
export function ttsWordSpan(text, charIndex, length, lang = 'en') {
  if (!Number.isInteger(charIndex) || charIndex < 0 || charIndex >= text.length) return null;
  if (Number.isInteger(length) && length > 0 && charIndex + length <= text.length) return { start: charIndex, end: charIndex + length };
  const span = wordSpans(text, lang).find((w) => w.end > charIndex);
  return span ? { start: Math.min(charIndex, span.start), end: span.end } : null;
}

/**
 * Whether a system voice (from chrome.tts.getVoices) reports where each word starts: true, false,
 * or null when no voice is chosen, since Chrome then picks one itself and doesn't say which.
 */
export function voiceReportsWords(voices, voiceName) {
  if (!voiceName) return null;
  const voice = voices?.find((v) => v.voiceName === voiceName);
  return voice ? !!voice.eventTypes?.includes('word') : false;
}

/**
 * Where character `offset` of the clip text for sentences start..end falls: the sentence and the
 * offset inside its text. A clip's text is its sentences joined by single spaces (chunks.js).
 */
export function locateInChunk(sentences, start, end, offset) {
  let at = 0;
  for (let index = start; index <= end; index++) {
    const length = sentences[index].text.length;
    if (offset < at + length || index === end) return { sentence: index, offset: Math.max(0, Math.min(offset - at, length)) };
    at += length + 1;
  }
  return null;
}

/**
 * The word being spoken `time` seconds into the clip for sentences chunk.start..chunk.end, as
 * { sentence, start, end } with start..end inside that sentence's text, or null (no timings, or
 * before the first word).
 */
export function wordInChunk(sentences, chunk, timings, time) {
  const words = timings?.words;
  if (!chunk || !words?.length) return null;
  const word = words[wordAt(words, time)];
  if (!word) return null;
  const from = locateInChunk(sentences, chunk.start, chunk.end, word.start);
  if (!from) return null;
  const length = sentences[from.sentence].text.length;
  return { sentence: from.sentence, start: from.offset, end: Math.min(length, from.offset + (word.end - word.start)) };
}
