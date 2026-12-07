// Tellry's theme colour (settings.display.accent): the colour of what's on or active in the popup,
// the settings, the reader view and the player on the page, and of the logo, toolbar icon included.
// Green is Tellry's own, and the default; with it nothing here is used at all, so the look is the
// packaged one (the style sheets' own colours, icons/tellry.svg, the PNG toolbar icons).
//
// A setting only ever names one of these: nothing stored is put into a style sheet or an image as it
// was stored (the player's styles are inside web pages). Kept free of the browser, so it can be
// tested on its own; accent.js applies it to Tellry's pages, action-icon.js to the toolbar.
//
// Each choice: `base` fills (a switch that's on, the play button; Tellry's dark ink reads on it, at
// least 4.5:1), `text` for text and icons on light backgrounds and `textDark` on dark ones (each at
// least 4.5:1 there). No orange or red: those are how Tellry shows warnings and errors.

export const DEFAULT_ACCENT = 'green';

export const ACCENTS = Object.freeze({
  green: Object.freeze({ label: 'Green', base: '#4fb56e', text: '#2c7a44', textDark: '#7fd39a' }),
  teal: Object.freeze({ label: 'Teal', base: '#2fb8ac', text: '#0f766e', textDark: '#6fd6cc' }),
  blue: Object.freeze({ label: 'Blue', base: '#5b9ff0', text: '#1f5fb8', textDark: '#8fc0ff' }),
  purple: Object.freeze({ label: 'Purple', base: '#a18bf5', text: '#5f43c9', textDark: '#c0b2ff' }),
  pink: Object.freeze({ label: 'Pink', base: '#f07ab0', text: '#b3266f', textDark: '#ff9fc8' }),
  graphite: Object.freeze({ label: 'Graphite', base: '#9aa3ad', text: '#4b5563', textDark: '#c3cad3' }),
});

const INK = '#1a1917';
const WHITE = '#ffffff';

/** `value` if it names a theme colour, else the default. */
export const accentOf = (value) => (typeof value === 'string' && Object.hasOwn(ACCENTS, value) ? value : DEFAULT_ACCENT);

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
// `hex` laid over `over` at `share` (0 to 1) of full strength, as an opaque colour.
function mix(hex, over, share) {
  const [a, b] = [channels(hex), channels(over)];
  return `#${a.map((c, i) => Math.round(b[i] + (c - b[i]) * share).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The style rules that give `accent` to one of Tellry's surfaces, or '' for the default (the
 * surface's own style sheet is the green one). `surface`: 'page' (ui.css: the popup and settings),
 * 'reader' (reader.css) or 'player' (the player's shadow tree, player.js).
 */
export function accentCss(accent, surface = 'page') {
  const name = accentOf(accent);
  if (name === DEFAULT_ACCENT) return '';
  const { base, text, textDark } = ACCENTS[name];
  const [r, g, b] = channels(base);
  const dark = (selector, rules) => `@media (prefers-color-scheme: dark) { ${selector} { ${rules} } }`;
  if (surface === 'player') {
    const selector = '.full, .mini, .card, .menu';
    return `${selector} { --green: ${base}; --green-text: ${text}; --focus: ${text}; }\n${dark(selector, `--green-text: ${textDark}; --focus: ${textDark};`)}`;
  }
  if (surface === 'reader') {
    return `:root { --accent: ${text}; --quote: ${base}; }\n${dark(':root', `--accent: ${textDark};`)}`;
  }
  return `:root { --green: ${base}; --green-text: ${text}; --ring: rgba(${r}, ${g}, ${b}, .35); --info-bg: ${mix(base, WHITE, 0.09)}; }\n${
    dark(':root', `--green-text: ${textDark}; --info-bg: ${mix(base, INK, 0.09)};`)}`;
}

// Tellry's logo: a page on the ink tile, a short sound wave at its top left running into the first
// line of text. On a 100 × 100 grid; each mark is [x, y, width, height]. `small` is the same page
// with fewer, thicker marks, for 16 px (icons/tellry-16.svg); the other is icons/tellry.svg.
export const LOGO = Object.freeze({
  full: Object.freeze({
    tile: 24, // the tile's corner radius
    page: Object.freeze([21, 14, 58, 72, 10]), // …and the page's, last
    marks: Object.freeze([[30, 27, 5, 13], [38, 22, 5, 23], [46, 28, 5, 11], [55, 31, 15, 5], [30, 51, 40, 5], [30, 61, 40, 5], [30, 71, 25, 5]]),
    round: 2.5, // the marks' corner radius
  }),
  small: Object.freeze({
    tile: 24,
    page: Object.freeze([16, 10, 68, 80, 10]),
    marks: Object.freeze([[27, 22, 9, 20], [41, 27, 9, 10], [55, 27, 18, 10], [27, 51, 46, 10], [27, 68, 30, 10]]),
    round: 0,
  }),
});

/** The logo in `accent`, as an SVG document (for the pages' logo images). */
export function logoSvg(accent, { small = false } = {}) {
  const { tile, page: [x, y, w, h, r], marks, round } = small ? LOGO.small : LOGO.full;
  const rx = round ? ` rx="${round}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="${tile}" fill="${INK}"/>`
    + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${ACCENTS[accentOf(accent)].base}"/><g fill="${INK}">${
      marks.map(([mx, my, mw, mh]) => `<rect x="${mx}" y="${my}" width="${mw}" height="${mh}"${rx}/>`).join('')}</g></svg>`;
}

/** The colours the logo is drawn in: { tile, page } (the marks are the tile's colour). */
export const logoColours = (accent) => ({ tile: INK, page: ACCENTS[accentOf(accent)].base });
