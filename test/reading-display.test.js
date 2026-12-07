import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISPLAY_DEFAULTS, PARAGRAPH_STYLES, SENTENCE_STYLES, WORD_STYLES, READER_FONTS, READER_LETTERS, READER_SIZE, READER_SPACING,
  READER_TINTS, READER_WIDTHS, displayOf, isComputedColour, pageCss, paragraphFill, readerOf, readerStyle, rulerColours,
} from '../src/reading-display.js';
import { DEFAULT_SETTINGS, bringUpToDate } from '../src/settings.js';

// WCAG's contrast ratio between two colours, as [r, g, b] or #rrggbb.
const channels = (colour) => (Array.isArray(colour) ? colour : colour.match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16)));
const luminance = (colour) => {
  const [r, g, b] = channels(colour).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('reader view text: a typeface, size, spacing, letter spacing, line length and tint from fixed choices', () => {
  assert.deepEqual(DISPLAY_DEFAULTS.reader, { font: 'hyperlegible', size: 120, spacing: 1.6, letters: 0, width: 'medium', tint: 'none' });
  assert.deepEqual(Object.keys(READER_FONTS), ['hyperlegible', 'dyslexic', 'serif', 'sans']);
  assert.deepEqual(readerOf(), DISPLAY_DEFAULTS.reader);
  assert.deepEqual(readerOf({ font: 'dyslexic', size: 147, spacing: 1.86, letters: 0.05, width: 'wide', tint: 'cream' }),
    { font: 'dyslexic', size: 150, spacing: 1.9, letters: 0.06, width: 'wide', tint: 'cream' }, 'to the nearest step');
  assert.deepEqual(readerOf({ size: 9999, spacing: -1, letters: 3 }),
    { ...DISPLAY_DEFAULTS.reader, size: READER_SIZE.max, spacing: READER_SPACING.min, letters: READER_LETTERS.max }, 'within the range');
  assert.deepEqual(readerOf({ font: 'Comic Sans; } body { display: none', size: '200', spacing: NaN, letters: '1', width: 'constructor', tint: 'red' }), DISPLAY_DEFAULTS.reader);
  assert.deepEqual(readerStyle({ font: 'serif', size: 150, spacing: 2, letters: 0.1, width: 'narrow', tint: 'dark' }), {
    '--reader-font': READER_FONTS.serif, '--reader-size': '1.5rem', '--reader-leading': '2', '--reader-letters': '0.1em',
    '--reader-measure': READER_WIDTHS.narrow, '--reader-paper': '#1c1c1a', '--reader-ink': '#e9e7e2',
  });
  assert.equal(readerStyle({})['--reader-paper'], '', "no tint: the page's own colours");
  assert.equal(readerStyle({ font: 'x' })['--reader-font'], READER_FONTS.hyperlegible);
  assert.match(READER_FONTS.dyslexic, /^'OpenDyslexic'/);
  for (const [name, colours] of Object.entries(READER_TINTS)) {
    if (colours) assert.ok(contrast(colours.text, colours.background) >= 12, `${name} tint text is easy to read`);
  }
  assert.ok(Object.isFrozen(DISPLAY_DEFAULTS) && Object.isFrozen(DISPLAY_DEFAULTS.reader), "the defaults can't be changed by mistake");
});

test('display settings: the defaults for anything missing or not understood', () => {
  assert.deepEqual(DISPLAY_DEFAULTS, {
    sentence: 'yellow', paragraph: 'match', word: 'underline', dim: false, ruler: false,
    reader: { font: 'hyperlegible', size: 120, spacing: 1.6, letters: 0, width: 'medium', tint: 'none' },
    accent: 'green',
  });
  assert.equal(displayOf({ accent: 'blue' }).accent, 'blue');
  assert.equal(displayOf({ accent: '#ff0000' }).accent, 'green', 'a theme colour is one of Tellry\'s names, never a colour as typed');
  assert.equal(displayOf({ accent: 'constructor' }).accent, 'green');
  assert.deepEqual(displayOf(), DISPLAY_DEFAULTS);
  assert.deepEqual(displayOf(null), DISPLAY_DEFAULTS);
  assert.deepEqual(displayOf('words'), DISPLAY_DEFAULTS);
  assert.deepEqual(displayOf({ sentence: 'pink', paragraph: 'grey', word: 'blue', ruler: true }),
    { ...DISPLAY_DEFAULTS, sentence: 'pink', paragraph: 'grey', word: 'blue', ruler: true });
  assert.deepEqual(displayOf({ dim: 1, ruler: 'yes', later: 1 }), DISPLAY_DEFAULTS, 'only known choices, of the right kind');
  assert.equal(displayOf({ sentence: 'toString' }).sentence, 'yellow', 'not a name from the prototype');
  assert.equal(displayOf({ sentence: 'red; } body { display: none' }).sentence, 'yellow');
  assert.equal(displayOf({ paragraph: 'hasOwnProperty', word: '__proto__' }).paragraph, 'match');
  assert.deepEqual(DEFAULT_SETTINGS.display, DISPLAY_DEFAULTS, 'a new install has the defaults');
  assert.deepEqual(bringUpToDate({ display: { dim: 1, sentence: 'red' } }).display, DISPLAY_DEFAULTS, 'settings read back are checked');
  assert.equal(DEFAULT_SETTINGS.highlightWords, false, 'the word being spoken is marked only when chosen');
});

test('the sentence in the colour chosen; its paragraph tinted to match, in a colour of its own, or not at all', () => {
  assert.deepEqual(Object.keys(SENTENCE_STYLES), ['yellow', 'green', 'blue', 'pink', 'underline']);
  assert.deepEqual(Object.keys(PARAGRAPH_STYLES), ['match', 'yellow', 'green', 'blue', 'pink', 'grey', 'none']);
  const green = pageCss(displayOf({ sentence: 'green' }));
  assert.match(green, /::highlight\(ai-reader-sentence\) \{ background-color: rgb\(185, 240, 201\); color: #111; \}/);
  assert.match(green, /::highlight\(ai-reader-block\) \{ background-color: rgba\(185, 240, 201, 0\.22\); \}/);
  const own = pageCss(displayOf({ sentence: 'green', paragraph: 'grey' }));
  assert.match(own, /::highlight\(ai-reader-block\) \{ background-color: rgba\(160, 160, 160, 0\.22\); \}/);
  assert.ok(!pageCss(displayOf({ paragraph: 'none' })).includes('ai-reader-block'), 'no paragraph tint');
  assert.equal(paragraphFill(displayOf({ paragraph: 'none' })), null);
  const line = pageCss(displayOf({ sentence: 'underline' }), { words: true });
  assert.match(line, /::highlight\(ai-reader-sentence\) \{ text-decoration: underline 3px rgb\(56, 156, 90\); text-underline-offset: 4px; \}/);
  assert.ok(!line.includes('ai-reader-block'), 'underlined: no tint behind the paragraph to match');
  assert.match(pageCss(displayOf({ sentence: 'underline', paragraph: 'blue' })), /ai-reader-block\) \{ background-color: rgba\(201, 226, 255, 0\.22\)/, 'unless a colour is chosen for it');
  assert.match(line, /::highlight\(ai-reader-word\) \{ background-color: rgba\(56, 156, 90, 0\.25\); \}/, 'the word tinted, not a second line in the same place');
  for (const [name, fill] of Object.entries(SENTENCE_STYLES)) {
    if (fill) assert.ok(contrast('#111111', fill) >= 7, `dark text on the ${name} sentence`);
  }
});

test('the word is marked only while word highlighting is on: a line under it or a colour of its own, in a contrast theme too', () => {
  const off = pageCss(displayOf());
  assert.match(off, /::highlight\(ai-reader-sentence\) \{ background-color: rgb\(255, 224, 102\); color: #111; \}/);
  assert.ok(!off.includes('ai-reader-word'), 'no word mark unless chosen');
  assert.ok(!off.includes('forced-colors'), 'nothing to add for a contrast theme without the words');
  const on = pageCss(displayOf(), { words: true });
  assert.match(on, /::highlight\(ai-reader-word\) \{ text-decoration: underline 2px #111; text-underline-offset: 3px; \}/);
  const coloured = pageCss(displayOf({ word: 'orange' }), { words: true });
  assert.match(coloured, /::highlight\(ai-reader-word\) \{ background-color: rgb\(255, 176, 59\); color: #111; \}/);
  // Chrome paints every highlight in the system's colours in a contrast theme: the word's line is
  // what tells it from the sentence there.
  const forced = coloured.slice(coloured.indexOf('@media (forced-colors: active)'));
  assert.match(forced, /ai-reader-word\) \{ text-decoration: underline 3px/);
  assert.deepEqual(Object.keys(WORD_STYLES), ['underline', 'orange', 'green', 'blue', 'pink']);
  for (const [name, fill] of Object.entries(WORD_STYLES)) {
    if (!fill) continue;
    assert.ok(contrast('#111111', fill) >= 7, `dark text on the ${name} word`);
    // Stronger than any sentence colour, so the word shows on each.
    for (const sentence of Object.values(SENTENCE_STYLES).filter(Boolean)) assert.ok(luminance(fill) < luminance(sentence), `${name} word on a sentence colour`);
  }
});

test('faded sentences keep 55% of their own colour; only colours as Chrome computes them are used', () => {
  const fade = [
    { text: 'rgb(34, 34, 34)', background: 'rgb(255, 255, 255)' },
    { text: 'oklch(0.9 0.01 90)', background: 'Canvas' },
    { text: 'red} body{display:none', background: 'rgb(0, 0, 0)' },
  ];
  const css = pageCss(displayOf({ dim: true }), { fade });
  assert.ok(css.includes('::highlight(ai-reader-dim-0) { color: color-mix(in srgb, rgb(34, 34, 34) 55%, rgb(255, 255, 255)); }'));
  assert.ok(css.includes('::highlight(ai-reader-dim-1) { color: color-mix(in srgb, oklch(0.9 0.01 90) 55%, Canvas); }'));
  assert.ok(!css.includes('ai-reader-dim-2') && !css.includes('display:none'), 'anything else is left out');
  assert.ok(!pageCss(displayOf({ dim: false }), { fade }).includes('ai-reader-dim'), 'not unless chosen');
  assert.equal(isComputedColour('rgba(0, 0, 0, 0.5)'), true);
  assert.equal(isComputedColour('url(x)'), false);
});

test('the ruler takes its colours from the sentence colour', () => {
  assert.deepEqual(rulerColours(displayOf()), { fill: 'rgba(255, 224, 102, 0.28)', edge: 'rgb(158, 139, 63)' });
  assert.deepEqual(rulerColours(displayOf({ sentence: 'underline' })), { fill: 'rgba(56, 156, 90, 0.28)', edge: 'rgb(56, 156, 90)' });
});
