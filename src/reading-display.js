// How the page looks while Tellry reads it: settings.display, and the style sheet that draws it.
// The page's marks are CSS custom highlights set by the content script: 'ai-reader-sentence' (the
// sentence being read), 'ai-reader-block' (its paragraph), 'ai-reader-word' (the word being
// spoken, when settings.highlightWords is on), 'ai-reader-dim-N' (the other sentences, faded) and
// 'ai-reader-pick' (the sentence under the mouse while choosing where to start). The reading ruler
// is drawn by display-page.js. Kept free of the browser, so it can be tested on its own.
//
// A highlight can only change colours and decorations. With a contrast theme (Windows' forced
// colours) Chrome paints every custom highlight in the system's highlight colours, whatever colours
// are asked for, so there the paragraph's tint and the fading aren't set at all (see
// FORCED_COLOURS: they would mark the text like the sentence), the sentence shows in the system's
// colours, and the word is underlined.
//
// Nothing stored is put into the style sheet as it was stored: each setting picks one of the
// constant rules here (see displayOf), and the colours read from the page for fading are checked.

import { ACCENTS, DEFAULT_ACCENT, accentOf } from './accent-colours.js';

/** The sentence's mark: a colour behind it (as [r, g, b]), or a line under it (null). */
export const SENTENCE_STYLES = {
  yellow: [255, 224, 102],
  green: [185, 240, 201],
  blue: [201, 226, 255],
  pink: [255, 209, 227],
  underline: null,
};

/**
 * The paragraph's tint behind the sentence: 'match' is a faint wash of the sentence's own colour
 * (none when the sentence is underlined), 'none' leaves the paragraph as it is.
 */
export const PARAGRAPH_STYLES = {
  match: 'match',
  yellow: [255, 224, 102],
  green: [185, 240, 201],
  blue: [201, 226, 255],
  pink: [255, 209, 227],
  grey: [160, 160, 160],
  none: null,
};
const PARAGRAPH_ALPHA = 0.22;

/**
 * The word's mark: a line under it (null), or a colour behind it, stronger than the sentence
 * colours so it shows on any of them. Dark text on each (at least 7:1).
 */
export const WORD_STYLES = {
  underline: null,
  orange: [255, 176, 59],
  green: [94, 207, 128],
  blue: [122, 178, 255],
  pink: [255, 140, 186],
};

// The brand green, darkened to at least 3:1 against white and against Tellry's ink (#1a1917), so the
// line under a sentence shows on light and dark pages alike.
export const LINE_GREEN = [56, 156, 90]; // #389c5a

// The reader view's text (reader.html): typefaces, sizes, spacing, line lengths and background
// tints to choose from. A setting picks one of these; nothing stored goes into the page's style
// as it was stored.
export const READER_FONTS = {
  // Both bundled with Tellry (fonts/atkinson/, fonts/opendyslexic/). They have Latin letters only:
  // other scripts fall back to the next typeface in the list that has them.
  hyperlegible: "'Atkinson Hyperlegible', system-ui, sans-serif",
  dyslexic: "'OpenDyslexic', system-ui, sans-serif",
  serif: "Charter, 'Iowan Old Style', Georgia, Cambria, 'Times New Roman', serif",
  sans: "system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
};
export const READER_WIDTHS = { narrow: '52ch', medium: '66ch', wide: '84ch' };
// Text size as a share of the browser's own text size (so a larger default stays larger), the
// space between lines as a multiple of the text size, and extra space between letters in ems.
export const READER_SIZE = { min: 80, max: 250, step: 10 }; // percent
export const READER_SPACING = { min: 1.2, max: 2.4, step: 0.1 };
export const READER_LETTERS = { min: 0, max: 0.2, step: 0.02 }; // em
// The page behind the text: 'none' follows the system's light or dark colours; the others set
// both the background and the text colour (each pair at least 12:1).
export const READER_TINTS = {
  none: null,
  cream: { background: '#f7f0e1', text: '#1a1917' },
  grey: { background: '#ebebe8', text: '#1a1917' },
  blue: { background: '#e5eef8', text: '#1a1917' },
  green: { background: '#e4f1e6', text: '#1a1917' },
  dark: { background: '#1c1c1a', text: '#e9e7e2' },
};

/** settings.display as a new install has it. */
export const DISPLAY_DEFAULTS = Object.freeze({
  sentence: 'yellow', // a key of SENTENCE_STYLES
  paragraph: 'match', // a key of PARAGRAPH_STYLES
  word: 'underline', // a key of WORD_STYLES; shown while settings.highlightWords is on
  dim: false, // fade the sentences not being read
  ruler: false, // a band across the line being read
  // The reader view's text: a key of READER_FONTS, a size, spacing and letter spacing in their
  // ranges, a key of READER_WIDTHS and one of READER_TINTS.
  reader: Object.freeze({ font: 'hyperlegible', size: 120, spacing: 1.6, letters: 0, width: 'medium', tint: 'none' }),
  // Tellry's own theme colour: a key of ACCENTS (accent-colours.js). Not about the page's marks,
  // but kept with them: it's how Tellry looks, chosen in the same section.
  accent: DEFAULT_ACCENT,
});

export { ACCENTS };

// `value` to the nearest step of `range`, within it; `fallback` if it isn't a number.
function inRange(value, { min, max, step }, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const steps = Math.round((Math.min(max, Math.max(min, value)) - min) / step);
  return Math.round((min + steps * step) * 100) / 100;
}

const oneOf = (table, value, fallback) => (typeof value === 'string' && Object.hasOwn(table, value) ? value : fallback);

/** settings.display.reader as stored, checked: { font, size, spacing, letters, width, tint }. */
export function readerOf(value) {
  const stored = value && typeof value === 'object' ? value : {};
  const defaults = DISPLAY_DEFAULTS.reader;
  return {
    font: oneOf(READER_FONTS, stored.font, defaults.font),
    size: inRange(stored.size, READER_SIZE, defaults.size),
    spacing: inRange(stored.spacing, READER_SPACING, defaults.spacing),
    letters: inRange(stored.letters, READER_LETTERS, defaults.letters),
    width: oneOf(READER_WIDTHS, stored.width, defaults.width),
    tint: oneOf(READER_TINTS, stored.tint, defaults.tint),
  };
}

/** `value` (settings.display as stored) with anything missing or not understood set to its default. */
export function displayOf(value) {
  const stored = value && typeof value === 'object' ? value : {};
  const flag = (name) => (typeof stored[name] === 'boolean' ? stored[name] : DISPLAY_DEFAULTS[name]);
  return {
    sentence: oneOf(SENTENCE_STYLES, stored.sentence, DISPLAY_DEFAULTS.sentence),
    paragraph: oneOf(PARAGRAPH_STYLES, stored.paragraph, DISPLAY_DEFAULTS.paragraph),
    word: oneOf(WORD_STYLES, stored.word, DISPLAY_DEFAULTS.word),
    dim: flag('dim'),
    ruler: flag('ruler'),
    reader: readerOf(stored.reader),
    accent: accentOf(stored.accent),
  };
}

/** The reader view's text with `reader` (from readerOf), as CSS custom properties for its page. */
export function readerStyle(reader) {
  const { font, size, spacing, letters, width, tint } = readerOf(reader);
  const colours = READER_TINTS[tint];
  return {
    '--reader-font': READER_FONTS[font],
    '--reader-size': `${size / 100}rem`,
    '--reader-leading': String(spacing),
    '--reader-letters': `${letters}em`,
    '--reader-measure': READER_WIDTHS[width],
    // Empty: the page's own colours, light or dark with the system.
    '--reader-paper': colours?.background ?? '',
    '--reader-ink': colours?.text ?? '',
  };
}

const INK = '#111'; // text on a highlight colour, whatever the page's own text colour
const rgb = ([r, g, b], alpha = 1) => (alpha === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`);

/** The media query for a contrast theme, in which only the sentence and the word are set. */
export const FORCED_COLOURS = '(forced-colors: active)';

/** How much of the text's own colour a faded sentence keeps (the mockup's opacity). */
export const FADE_KEEPS = 0.55;
// A colour as getComputedStyle gives it (rgb(), and color(), oklch() and the like from newer
// Chrome), or the page's Canvas: nothing else goes into the style sheet.
const COMPUTED_COLOUR = /^(?:(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([\w\s.,%/+-]*\)|Canvas)$/;
export const isComputedColour = (value) => typeof value === 'string' && value.length <= 120 && COMPUTED_COLOUR.test(value);

/** The paragraph's tint with `display`, as [r, g, b], or null for none. */
export function paragraphFill(display = displayOf()) {
  const choice = Object.hasOwn(PARAGRAPH_STYLES, display.paragraph) ? PARAGRAPH_STYLES[display.paragraph] : PARAGRAPH_STYLES.match;
  if (choice !== 'match') return choice;
  return Object.hasOwn(SENTENCE_STYLES, display.sentence) ? SENTENCE_STYLES[display.sentence] : SENTENCE_STYLES.yellow;
}

/**
 * The style sheet for the page's highlights with `display` (from displayOf). `words`: the word
 * being spoken is shown (settings.highlightWords). `fade` lists the colours of each group of faded
 * sentences, [{ text, background }] as the page computes them (display-page.js fadeColours):
 * group N is drawn as 'ai-reader-dim-N'.
 */
export function pageCss(display = displayOf(), { fade = [], words = false } = {}) {
  const fill = Object.hasOwn(SENTENCE_STYLES, display.sentence) ? SENTENCE_STYLES[display.sentence] : SENTENCE_STYLES.yellow;
  const rules = [fill
    ? `::highlight(ai-reader-sentence) { background-color: ${rgb(fill)}; color: ${INK}; }`
    : `::highlight(ai-reader-sentence) { text-decoration: underline 3px ${rgb(LINE_GREEN)}; text-underline-offset: 4px; }`];
  const tint = paragraphFill(display);
  if (tint) rules.push(`::highlight(ai-reader-block) { background-color: ${rgb(tint, PARAGRAPH_ALPHA)}; }`);
  rules.push(
    '::highlight(ai-reader-pick) { background-color: rgba(96, 165, 250, 0.35); }',
    'html.ai-reader-picking, html.ai-reader-picking * { cursor: crosshair !important; }',
  );
  if (words) {
    const colour = Object.hasOwn(WORD_STYLES, display.word) ? WORD_STYLES[display.word] : null;
    // A colour behind the word; or a line under it, on the sentence's colour. With a line under
    // the whole sentence too, a tint behind the word instead (two lines in one place couldn't be
    // told apart).
    if (colour) rules.push(`::highlight(ai-reader-word) { background-color: ${rgb(colour)}; color: ${INK}; }`);
    else if (fill) rules.push(`::highlight(ai-reader-word) { text-decoration: underline 2px ${INK}; text-underline-offset: 3px; }`);
    else rules.push(`::highlight(ai-reader-word) { background-color: ${rgb(LINE_GREEN, 0.25)}; }`);
    // In the system's colours, like the sentence around it: the line is what tells it apart.
    rules.push(`@media ${FORCED_COLOURS} { ::highlight(ai-reader-word) { text-decoration: underline 3px; text-underline-offset: 4px; } }`);
  }
  if (display.dim) {
    fade.forEach(({ text, background } = {}, group) => {
      if (isComputedColour(text) && isComputedColour(background)) {
        rules.push(`::highlight(ai-reader-dim-${group}) { color: color-mix(in srgb, ${text} ${Math.round(FADE_KEEPS * 100)}%, ${background}); }`);
      }
    });
  }
  return rules.join('\n');
}

/** The reading ruler's colours with `display`: { fill, edge } as CSS colours. */
export function rulerColours(display = displayOf()) {
  const fill = SENTENCE_STYLES[display.sentence] ?? LINE_GREEN;
  return { fill: rgb(fill, 0.28), edge: rgb(fill === LINE_GREEN ? LINE_GREEN : fill.map((c) => Math.round(c * 0.62))) };
}
