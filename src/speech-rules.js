// Pronunciation & skip rules: transforms text right before TTS synthesis without altering visible
// page DOM text or sentence highlighting. Every operation is strictly linear-time (no arbitrary
// user regexes, no catastrophic backtracking).

export const MAX_SPEECH_RULES = 200;
const MAX_RULE_TEXT = 200;
const MAX_ID_LENGTH = 64;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const SPEECH_RULES_DEFAULTS = Object.freeze({
  skipUrls: false,
  skipCitations: false,
  skipParentheses: false,
  replacements: Object.freeze([]),
});

const WORD_START = /^[\p{L}\p{N}_]/u;
const WORD_END = /[\p{L}\p{N}_]$/u;
const HAS_ALNUM = /[\p{L}\p{N}]/u;

// Linear-time URL matcher: no nested quantifiers.
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>()"'\]]+/gi;
// Linear-time bracket matcher (capped inner length, cannot backtrack across brackets).
const BRACKET_PATTERN = /\[[^[\]]{1,64}\]/g;
const NUMERIC_CITATION = /^\s*\d+(?:\s*[-–—,]\s*\d+)*\s*$/;
const NOTE_CITATION = /^\s*(?:note|fn\.?)\s*\d+\s*$/i;
const WIKI_CITATION = /^\s*(?:edit|citation needed|clarification needed|better source needed|original research\??|when\?|who\?|where\?|which\?|why\?|dubious(?:\s*[-–—]\s*discuss)?|verify source|failed verification|dead link|full citation needed)\s*$/i;

const TRAILING_URL_PUNCT = /[.,;:!?]+$/;

function escapeLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanId(value, fallbackIndex) {
  if (typeof value === 'string' && value.length >= 1 && value.length <= MAX_ID_LENGTH && !CONTROL.test(value)) {
    return value;
  }
  return `rule-${fallbackIndex + 1}`;
}

/**
 * Normalizes a single replacement rule, or returns null if invalid (e.g. empty `find` or control
 * characters).
 */
export function normalizeReplacement(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.find !== 'string' || raw.find.length === 0 || raw.find.length > MAX_RULE_TEXT || CONTROL.test(raw.find)) return null;
  const replace = raw.replace === undefined ? '' : raw.replace;
  if (typeof replace !== 'string' || replace.length > MAX_RULE_TEXT || CONTROL.test(replace)) return null;
  return {
    id: cleanId(raw.id, index),
    find: raw.find,
    replace,
    matchCase: raw.matchCase === true,
    wholeWord: raw.wholeWord !== false,
    enabled: raw.enabled !== false,
  };
}

/**
 * Normalizes a list of replacement rules, deduplicating ids and capping at MAX_SPEECH_RULES.
 */
export function normalizeReplacements(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= MAX_SPEECH_RULES) break;
    const rule = normalizeReplacement(raw, out.length);
    if (!rule) continue;
    let id = rule.id;
    while (seen.has(id)) id = `${rule.id}-${out.length + 1}`;
    seen.add(id);
    out.push(id === rule.id ? rule : { ...rule, id });
  }
  return out;
}

/**
 * Normalizes `settings.speechRules` over SPEECH_RULES_DEFAULTS.
 */
export function normalizeSpeechRules(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      skipUrls: SPEECH_RULES_DEFAULTS.skipUrls,
      skipCitations: SPEECH_RULES_DEFAULTS.skipCitations,
      skipParentheses: SPEECH_RULES_DEFAULTS.skipParentheses,
      replacements: [],
    };
  }
  return {
    skipUrls: value.skipUrls === true,
    skipCitations: value.skipCitations === true,
    skipParentheses: value.skipParentheses === true,
    replacements: normalizeReplacements(value.replacements),
  };
}

function makeMapped(text) {
  const n = text.length;
  const startMap = new Int32Array(n);
  const endMap = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    startMap[i] = i;
    endMap[i] = i + 1;
  }
  return { text, startMap, endMap };
}

function applyMappedEdits(state, edits) {
  if (!edits.length) return state;
  const { text, startMap, endMap } = state;
  let outLen = 0;
  let cursor = 0;
  for (const e of edits) {
    if (e.start > cursor) outLen += e.start - cursor;
    outLen += e.replace.length;
    cursor = e.end;
  }
  if (cursor < text.length) outLen += text.length - cursor;

  const outStart = new Int32Array(outLen);
  const outEnd = new Int32Array(outLen);
  let outText = '';
  let at = 0;
  cursor = 0;

  const copyRange = (from, to) => {
    if (to <= from) return;
    outText += text.slice(from, to);
    outStart.set(startMap.subarray(from, to), at);
    outEnd.set(endMap.subarray(from, to), at);
    at += to - from;
  };

  for (const e of edits) {
    copyRange(cursor, e.start);
    if (e.replace.length > 0) {
      const origStart = e.start < text.length ? startMap[e.start] : (text.length ? endMap[text.length - 1] : 0);
      const origEnd = e.end > e.start ? endMap[e.end - 1] : origStart;
      outText += e.replace;
      for (let k = 0; k < e.replace.length; k++) {
        outStart[at] = origStart;
        outEnd[at] = origEnd;
        at++;
      }
    }
    cursor = e.end;
  }
  copyRange(cursor, text.length);
  return { text: outText, startMap: outStart, endMap: outEnd };
}

function trimMapped(state) {
  const { text, startMap, endMap } = state;
  let s = 0;
  let e = text.length;
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  if (s === 0 && e === text.length) return state;
  return {
    text: text.slice(s, e),
    startMap: startMap.slice(s, e),
    endMap: endMap.slice(s, e),
  };
}

function collectRegexEdits(text, regex, buildEdit) {
  const edits = [];
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    const edit = buildEdit(m);
    if (edit) edits.push(edit);
  }
  return edits;
}

/**
 * Strips matched `(...)` parenthetical spans in O(n) time (supports nested parentheses, leaves
 * unmatched `(` or `)` intact so a stray parenthesis never swallows the rest of a sentence).
 */
function stripParenthesesMapped(state) {
  const { text } = state;
  if (!text.includes('(')) return state;
  const openStack = [];
  const edits = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') {
      openStack.push(i);
    } else if (ch === ')' && openStack.length > 0) {
      const start = openStack.pop();
      // Only record top-level matched pairs (nested pairs are inside them).
      if (openStack.length === 0) edits.push({ start, end: i + 1, replace: '' });
    }
  }
  return applyMappedEdits(state, edits);
}

function stripUrlsMapped(state) {
  const edits = collectRegexEdits(state.text, new RegExp(URL_PATTERN.source, URL_PATTERN.flags), (m) => {
    const trailing = m[0].match(TRAILING_URL_PUNCT);
    const keepLen = trailing ? trailing[0].length : 0;
    const end = m.index + m[0].length - keepLen;
    return end > m.index ? { start: m.index, end, replace: '' } : null;
  });
  return applyMappedEdits(state, edits);
}

function stripCitationsMapped(state) {
  const edits = collectRegexEdits(state.text, new RegExp(BRACKET_PATTERN.source, BRACKET_PATTERN.flags), (m) => {
    const inner = m[0].slice(1, -1);
    if (NUMERIC_CITATION.test(inner) || NOTE_CITATION.test(inner) || WIKI_CITATION.test(inner)) {
      return { start: m.index, end: m.index + m[0].length, replace: '' };
    }
    return null;
  });
  return applyMappedEdits(state, edits);
}

function applyReplacementMapped(state, rule) {
  const escaped = escapeLiteral(rule.find);
  const prefix = rule.wholeWord && WORD_START.test(rule.find) ? '(?<![\\p{L}\\p{N}_])' : '';
  const suffix = rule.wholeWord && WORD_END.test(rule.find) ? '(?![\\p{L}\\p{N}_])' : '';
  const pattern = new RegExp(`${prefix}${escaped}${suffix}`, rule.matchCase ? 'gu' : 'giu');
  const edits = collectRegexEdits(state.text, pattern, (m) => ({
    start: m.index,
    end: m.index + m[0].length,
    replace: rule.replace,
  }));
  return applyMappedEdits(state, edits);
}

function activeRuleConfig(rules) {
  if (!rules || typeof rules !== 'object') return null;
  const skipUrls = rules.skipUrls === true;
  const skipCitations = rules.skipCitations === true;
  const skipParentheses = rules.skipParentheses === true;
  const rawList = Array.isArray(rules.replacements) ? rules.replacements : [];
  const active = rawList.length ? normalizeReplacements(rawList).filter((r) => r.enabled) : [];
  if (!skipUrls && !skipCitations && !skipParentheses && !active.length) return null;
  return { skipUrls, skipCitations, skipParentheses, active };
}

/**
 * Applies pronunciation and skip rules to `text`, returning `{ text, startMap, endMap }` where
 * `startMap[i]..endMap[i]` maps spoken char `i` back to its span in the original `text` (or
 * `startMap: null, endMap: null` for an identity pass-through when no rules are active).
 */
export function applySpeechRulesMapped(text, rules) {
  if (typeof text !== 'string' || !text) return { text: '', startMap: null, endMap: null };
  const cfg = activeRuleConfig(rules);
  if (!cfg) return { text, startMap: null, endMap: null };

  const hadWords = HAS_ALNUM.test(text);
  let state = makeMapped(text);

  if (cfg.skipUrls) state = stripUrlsMapped(state);
  if (cfg.skipCitations) state = stripCitationsMapped(state);
  if (cfg.skipParentheses) state = stripParenthesesMapped(state);
  for (const rule of cfg.active) state = applyReplacementMapped(state, rule);

  // Clean up whitespace & gaps before closing punctuation introduced by removals.
  // Only trim space after unambiguous opening delimiters (never closing `"` or `'`).
  state = applyMappedEdits(state, collectRegexEdits(state.text, /[ \t]{2,}/g, (m) => ({
    start: m.index, end: m.index + m[0].length, replace: ' ',
  })));
  state = applyMappedEdits(state, collectRegexEdits(state.text, / +(?=[.,;:!?])/g, (m) => ({
    start: m.index, end: m.index + m[0].length, replace: '',
  })));
  state = applyMappedEdits(state, collectRegexEdits(state.text, /(?<=[(\[“])\s+/g, (m) => ({
    start: m.index, end: m.index + m[0].length, replace: '',
  })));
  state = trimMapped(state);

  if (!state.text) return { text: '', startMap: null, endMap: null };
  if (hadWords && !HAS_ALNUM.test(state.text)) return { text: '', startMap: null, endMap: null };
  return state;
}

/**
 * Applies pronunciation and skip rules to `text`, returning the string to send to TTS.
 * Returns `''` when rules leave nothing pronounceable so callers never send empty TTS requests.
 */
export function applySpeechRules(text, rules) {
  return applySpeechRulesMapped(text, rules).text;
}

/**
 * Applies `rules` to each sentence in `[start..end]`, returning `{ text, parts }` where each part
 * records `{ sentence, spokenStart, spokenEnd, origLength, startMap, endMap }` so word timings and
 * playback progress on the spoken clip map cleanly back to the original page DOM offsets.
 */
export function applySpeechRulesToChunkMapped(sentences, start, end, rules) {
  if (!Array.isArray(sentences) || start < 0 || end < start) return { text: '', parts: [] };
  const texts = [];
  const parts = [];
  let cursor = 0;
  for (let i = start; i <= end && i < sentences.length; i++) {
    const raw = sentences[i]?.text;
    if (typeof raw !== 'string') continue;
    const mapped = applySpeechRulesMapped(raw, rules);
    if (!mapped.text) continue;
    if (texts.length > 0) cursor += 1; // joining space
    const spokenStart = cursor;
    const spokenEnd = cursor + mapped.text.length;
    texts.push(mapped.text);
    parts.push({
      sentence: i,
      spokenStart,
      spokenEnd,
      origLength: raw.length,
      startMap: mapped.startMap,
      endMap: mapped.endMap,
    });
    cursor = spokenEnd;
  }
  return { text: texts.join(' '), parts };
}

/**
 * Maps a character span `[start, end)` in a spoken chunk (from `applySpeechRulesToChunkMapped`)
 * back to `{ sentence, start, end }` in the original sentence text, or null if empty.
 */
export function locateInSpokenChunk(chunkMap, start, end) {
  const parts = chunkMap?.parts;
  if (!Array.isArray(parts) || !parts.length) return null;
  let part = parts[parts.length - 1];
  for (const candidate of parts) {
    if (start < candidate.spokenEnd) {
      part = candidate;
      break;
    }
  }
  const spokenLen = part.spokenEnd - part.spokenStart;
  if (spokenLen <= 0) return { sentence: part.sentence, start: 0, end: 0 };
  const localStart = Math.max(0, Math.min(start - part.spokenStart, spokenLen - 1));
  const localEnd = Math.max(localStart + 1, Math.min(end - part.spokenStart, spokenLen));
  if (!part.startMap || !part.endMap) {
    return {
      sentence: part.sentence,
      start: Math.min(localStart, part.origLength),
      end: Math.min(localEnd, part.origLength),
    };
  }
  const origStart = part.startMap[localStart];
  const origEnd = Math.max(origStart, part.endMap[localEnd - 1]);
  return {
    sentence: part.sentence,
    start: Math.max(0, Math.min(origStart, part.origLength)),
    end: Math.max(0, Math.min(origEnd, part.origLength)),
  };
}

/**
 * Sentence index being spoken `fraction` (0–1) through `chunkMap`, measured by spoken character
 * lengths so speech-rule removals/replacements never drift sentence progress.
 */
export function spokenSentenceAtFraction(chunkMap, fraction) {
  const parts = chunkMap?.parts;
  if (!Array.isArray(parts) || !parts.length) return -1;
  const total = chunkMap.text.length;
  if (!(total > 0)) return parts[0].sentence;
  const position = Math.min(Math.max(fraction, 0), 1) * total;
  for (let idx = 0; idx < parts.length - 1; idx++) {
    if (position < parts[idx].spokenEnd + 1) return parts[idx].sentence;
  }
  return parts[parts.length - 1].sentence;
}

/**
 * Fraction (0–1) through `chunkMap` at which sentences up to `sentenceIndex` end, measured by
 * spoken character lengths.
 */
export function spokenSentenceEndFraction(chunkMap, sentenceIndex) {
  const parts = chunkMap?.parts;
  const total = chunkMap?.text?.length ?? 0;
  if (!Array.isArray(parts) || !parts.length || !(total > 0)) return 0;
  let last = null;
  for (const part of parts) {
    if (part.sentence <= sentenceIndex) last = part;
    else break;
  }
  if (!last) return 0;
  return Math.min(1, (last.spokenEnd + 1) / total);
}

/**
 * Applies `rules` to each sentence in `[start..end]` and joins non-empty results with spaces.
 * Keeps per-sentence boundaries so skip rules never bleed across sentences.
 */
export function applySpeechRulesToChunk(sentences, start, end, rules) {
  return applySpeechRulesToChunkMapped(sentences, start, end, rules).text;
}

/** Generates a short unique id for a new pronunciation rule. */
export function newRuleId() {
  if (globalThis.crypto?.randomUUID) return `r-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
