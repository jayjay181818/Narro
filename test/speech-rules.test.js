import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEECH_RULES_DEFAULTS,
  MAX_SPEECH_RULES,
  normalizeSpeechRules,
  normalizeReplacements,
  applySpeechRules,
  applySpeechRulesMapped,
  applySpeechRulesToChunk,
  applySpeechRulesToChunkMapped,
  locateInSpokenChunk,
  spokenSentenceAtFraction,
  spokenSentenceEndFraction,
} from '../src/speech-rules.js';

test('normalizeSpeechRules returns clean defaults for missing or malformed inputs', () => {
  assert.deepEqual(normalizeSpeechRules(undefined), {
    skipUrls: false,
    skipCitations: false,
    skipParentheses: false,
    replacements: [],
  });
  assert.deepEqual(normalizeSpeechRules('bad'), normalizeSpeechRules(null));
  assert.deepEqual(normalizeSpeechRules([]), normalizeSpeechRules(undefined));
  assert.deepEqual(SPEECH_RULES_DEFAULTS, {
    skipUrls: false,
    skipCitations: false,
    skipParentheses: false,
    replacements: [],
  });
});

test('normalizeReplacements validates, deduplicates ids, drops invalid entries, and caps at 200', () => {
  const many = Array.from({ length: 220 }, (_, i) => ({
    id: i < 2 ? 'dup' : `r-${i}`,
    find: `word${i}`,
    replace: `spoken${i}`,
  }));
  const normalized = normalizeReplacements([
    null,
    { find: '', replace: 'empty' },
    { find: 'bad\u0000find', replace: 'x' },
    { find: 'ok', replace: 'bad\u0007replace' },
    ...many,
  ]);
  assert.equal(normalized.length, MAX_SPEECH_RULES);
  assert.equal(normalized[0].id, 'dup');
  assert.notEqual(normalized[1].id, 'dup');
  assert.equal(normalized[0].matchCase, false);
  assert.equal(normalized[0].wholeWord, true);
  assert.equal(normalized[0].enabled, true);
});

test('applySpeechRules leaves text untouched when all rules are off', () => {
  const text = 'See https://example.com [1] (note) about API.';
  assert.equal(applySpeechRules(text, SPEECH_RULES_DEFAULTS), text);
  assert.equal(applySpeechRules(text, null), text);
  assert.equal(applySpeechRules('', { skipUrls: true }), '');
});

test('skipUrls strips http(s) and www URLs while preserving sentence punctuation', () => {
  const rules = { ...SPEECH_RULES_DEFAULTS, skipUrls: true };
  assert.equal(applySpeechRules('Visit https://docs.example.com/guide?x=1 for details.', rules), 'Visit for details.');
  assert.equal(applySpeechRules('Read more at https://example.com/page.', rules), 'Read more at.');
  assert.equal(applySpeechRules('Check www.example.org/help, then continue.', rules), 'Check, then continue.');
  assert.equal(applySpeechRules('https://example.com/only-a-link', rules), '');
  assert.equal(applySpeechRules('https://example.com/only-a-link.', rules), '');
});

test('skipCitations strips numbered and Wikipedia editorial citations without touching normal brackets', () => {
  const rules = { ...SPEECH_RULES_DEFAULTS, skipCitations: true };
  assert.equal(applySpeechRules('Earth orbits the Sun[1] every year[12].', rules), 'Earth orbits the Sun every year.');
  assert.equal(applySpeechRules('See results [1, 2] and [3-5] [note 1].', rules), 'See results and.');
  assert.equal(applySpeechRules('This claim [citation needed] was added [edit].', rules), 'This claim was added.');
  assert.equal(applySpeechRules('He said [with emphasis] that it worked.', rules), 'He said [with emphasis] that it worked.');
  assert.equal(applySpeechRules('[1]', rules), '');
  assert.equal(applySpeechRules('[citation needed].', rules), '');
});

test('skipParentheses strips simple and nested parentheticals while leaving unmatched parens safe', () => {
  const rules = { ...SPEECH_RULES_DEFAULTS, skipParentheses: true };
  assert.equal(applySpeechRules('The river (which floods in spring) is wide.', rules), 'The river is wide.');
  assert.equal(applySpeechRules('Outer (nested (inner) remark) text.', rules), 'Outer text.');
  assert.equal(applySpeechRules('First (a) and second (b).', rules), 'First and second.');
  assert.equal(applySpeechRules('Unmatched (opening stays intact.', rules), 'Unmatched (opening stays intact.');
  assert.equal(applySpeechRules('(entirely parenthetical)', rules), '');
});

test('replacements support wholeWord with Unicode, matchCase, regex metacharacters, and literal $ in replace', () => {
  const rules = {
    ...SPEECH_RULES_DEFAULTS,
    replacements: [
      { id: '1', find: 'API', replace: 'A P I', matchCase: true, wholeWord: true, enabled: true },
      { id: '2', find: 'café', replace: 'coffee shop', matchCase: false, wholeWord: true, enabled: true },
      { id: '3', find: 'C++', replace: 'C plus plus', matchCase: true, wholeWord: true, enabled: true },
      { id: '4', find: 'USD', replace: '$100 $$ $&', matchCase: true, wholeWord: true, enabled: true },
      { id: '5', find: 'disabled', replace: 'NOPE', matchCase: false, wholeWord: true, enabled: false },
      { id: '6', find: 'Dr.', replace: 'Doctor', matchCase: false, wholeWord: true, enabled: true },
    ],
  };
  assert.equal(applySpeechRules('The API is rapid, not api or APIs.', rules), 'The A P I is rapid, not api or APIs.');
  assert.equal(applySpeechRules('Le Café serves cafés.', rules), 'Le coffee shop serves cafés.');
  assert.equal(applySpeechRules('Learn C++ and Dr. Smith.', rules), 'Learn C plus plus and Doctor Smith.');
  assert.equal(applySpeechRules('Price in USD.', rules), 'Price in $100 $$ $&.');
  assert.equal(applySpeechRules('Keep disabled intact.', rules), 'Keep disabled intact.');
});

test('replacements can delete/skip words by replacing with empty string, and wholeWord false matches substrings', () => {
  const rules = {
    ...SPEECH_RULES_DEFAULTS,
    replacements: [
      { id: '1', find: 'um', replace: '', matchCase: false, wholeWord: true, enabled: true },
      { id: '2', find: '->', replace: 'to', matchCase: false, wholeWord: false, enabled: true },
    ],
  };
  assert.equal(applySpeechRules('Um, A->B.', rules), ', A to B.'.replace(' to ', 'to'));
  assert.equal(applySpeechRules('um', rules), '');
});

test('applySpeechRules preserves spaces after closing quotes and trailing apostrophes', () => {
  const rules = { ...SPEECH_RULES_DEFAULTS, skipUrls: true };
  assert.equal(
    applySpeechRules('He said "yes" and the dogs\' bowls were full.', rules),
    'He said "yes" and the dogs\' bowls were full.',
  );
  assert.equal(
    applySpeechRules('Check ( https://example.com ) and “ https://example.com ” now.', rules),
    'Check () and “” now.',
  );
});

test('applySpeechRulesToChunkMapped maps spoken words and progress back to exact original offsets', () => {
  const rules = {
    skipUrls: true,
    skipCitations: true,
    skipParentheses: false,
    replacements: [{ id: '1', find: 'API', replace: 'A P I', matchCase: true, wholeWord: true, enabled: true }],
  };
  const sentences = [
    { text: 'See https://example.com/very-long-guide here[1].' },
    { text: 'The API works.' },
  ];
  const chunk = applySpeechRulesToChunkMapped(sentences, 0, 1, rules);
  assert.equal(chunk.text, 'See here. The A P I works.');

  // "here" in spoken text maps back to original "here" (not inside the stripped URL).
  const hereIdx = chunk.text.indexOf('here');
  const hereHit = locateInSpokenChunk(chunk, hereIdx, hereIdx + 4);
  assert.equal(hereHit.sentence, 0);
  assert.equal(sentences[0].text.slice(hereHit.start, hereHit.end), 'here');

  // "A P I" (or any letter inside it) maps back to the original "API" span in sentence 1.
  const pIdx = chunk.text.indexOf('P');
  const apiHit = locateInSpokenChunk(chunk, pIdx, pIdx + 1);
  assert.equal(apiHit.sentence, 1);
  assert.equal(sentences[1].text.slice(apiHit.start, apiHit.end), 'API');

  // "works" maps back to original "works" despite the expanded "A P I" before it.
  const worksIdx = chunk.text.indexOf('works');
  const worksHit = locateInSpokenChunk(chunk, worksIdx, worksIdx + 5);
  assert.equal(worksHit.sentence, 1);
  assert.equal(sentences[1].text.slice(worksHit.start, worksHit.end), 'works');

  // Spoken progress fraction reflects the shorter spoken sentence 0 ("See here.", 9 chars) vs sentence 1 ("The A P I works.", 16 chars).
  assert.equal(spokenSentenceAtFraction(chunk, 0.2), 0);
  assert.equal(spokenSentenceAtFraction(chunk, 0.5), 1);
  const endFrac0 = spokenSentenceEndFraction(chunk, 0);
  assert.ok(endFrac0 > 0.35 && endFrac0 < 0.45, `expected ~10/26 (~0.385), got ${endFrac0}`);
});

test('ReDoS safety: pathological inputs and metacharacters run in linear time', () => {
  const rules = {
    skipUrls: true,
    skipCitations: true,
    skipParentheses: true,
    replacements: [
      { id: '1', find: '(a+)+$', replace: 'literal', matchCase: false, wholeWord: false, enabled: true },
    ],
  };
  const evil = `${'('.repeat(10_000)} ${'['.repeat(10_000)} ${'a'.repeat(20_000)}!`;
  const start = performance.now();
  const out = applySpeechRules(evil, rules);
  const elapsed = performance.now() - start;
  assert.ok(out.length > 0);
  assert.ok(elapsed < 500, `Expected linear-time execution, took ${elapsed}ms`);
});

test('applySpeechRulesToChunk transforms per sentence and omits sentences that become empty', () => {
  const sentences = [
    { text: 'First sentence [1].' },
    { text: '[citation needed]' },
    { text: 'https://example.com/only' },
    { text: 'Second (ignored) sentence.' },
  ];
  const rules = { skipUrls: true, skipCitations: true, skipParentheses: true, replacements: [] };
  assert.equal(applySpeechRulesToChunk(sentences, 0, 3, rules), 'First sentence. Second sentence.');
  assert.equal(applySpeechRulesToChunk(sentences, 1, 2, rules), '');
});
