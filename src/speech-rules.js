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

/**
 * Strips matched `(...)` parenthetical spans in O(n) time (supports nested parentheses, leaves
 * unmatched `(` or `)` intact so a stray parenthesis never swallows the rest of a sentence).
 */
function stripParentheses(text) {
  if (!text.includes('(')) return text;
  const openStack = [];
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') {
      openStack.push(i);
    } else if (ch === ')' && openStack.length > 0) {
      const start = openStack.pop();
      // Only record top-level matched pairs (nested pairs are inside them).
      if (openStack.length === 0) spans.push([start, i + 1]);
    }
  }
  if (!spans.length) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) out += text.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function stripUrls(text) {
  return text.replace(URL_PATTERN, (match) => {
    const trailing = match.match(TRAILING_URL_PUNCT);
    return trailing ? trailing[0] : '';
  });
}

function stripCitations(text) {
  return text.replace(BRACKET_PATTERN, (match) => {
    const inner = match.slice(1, -1);
    if (NUMERIC_CITATION.test(inner) || NOTE_CITATION.test(inner) || WIKI_CITATION.test(inner)) return '';
    return match;
  });
}

function applyReplacement(text, rule) {
  const escaped = escapeLiteral(rule.find);
  const prefix = rule.wholeWord && WORD_START.test(rule.find) ? '(?<![\\p{L}\\p{N}_])' : '';
  const suffix = rule.wholeWord && WORD_END.test(rule.find) ? '(?![\\p{L}\\p{N}_])' : '';
  const pattern = new RegExp(`${prefix}${escaped}${suffix}`, rule.matchCase ? 'gu' : 'giu');
  // Function replacer keeps $, $&, $1 etc. literal in rule.replace.
  return text.replace(pattern, () => rule.replace);
}

/**
 * Applies pronunciation and skip rules to `text`, returning the string to send to TTS.
 * Returns `''` when rules leave nothing pronounceable so callers never send empty TTS requests.
 */
export function applySpeechRules(text, rules) {
  if (typeof text !== 'string' || !text) return '';
  if (!rules || typeof rules !== 'object') return text;

  const skipUrls = rules.skipUrls === true;
  const skipCitations = rules.skipCitations === true;
  const skipParentheses = rules.skipParentheses === true;
  const rawList = Array.isArray(rules.replacements) ? rules.replacements : [];
  const active = rawList.length ? normalizeReplacements(rawList).filter((r) => r.enabled) : [];

  if (!skipUrls && !skipCitations && !skipParentheses && !active.length) return text;

  const hadWords = HAS_ALNUM.test(text);
  let out = text;

  if (skipUrls) out = stripUrls(out);
  if (skipCitations) out = stripCitations(out);
  if (skipParentheses) out = stripParentheses(out);
  for (const rule of active) out = applyReplacement(out, rule);

  // Clean up whitespace & gaps before closing punctuation introduced by removals.
  out = out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([.,;:!?])/g, '$1')
    .replace(/([(\[“"'])\s+/g, '$1')
    .trim();

  if (!out) return '';
  if (hadWords && !HAS_ALNUM.test(out)) return '';
  return out;
}

/**
 * Applies `rules` to each sentence in `[start..end]` and joins non-empty results with spaces.
 * Keeps per-sentence boundaries so skip rules never bleed across sentences.
 */
export function applySpeechRulesToChunk(sentences, start, end, rules) {
  if (!Array.isArray(sentences) || start < 0 || end < start) return '';
  const parts = [];
  for (let i = start; i <= end && i < sentences.length; i++) {
    const raw = sentences[i]?.text;
    if (typeof raw !== 'string') continue;
    const spoken = applySpeechRules(raw, rules);
    if (spoken) parts.push(spoken);
  }
  return parts.join(' ');
}

/** Generates a short unique id for a new pronunciation rule. */
export function newRuleId() {
  if (globalThis.crypto?.randomUUID) return `r-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
