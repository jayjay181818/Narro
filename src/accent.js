// Tellry's theme colour (accent-colours.js) on its own pages: the popup, the settings and the
// reader view. With the default, green, nothing is added to the page at all: its style sheet and
// its logo image are the green ones.

import { accentCss, accentOf, logoSvg, DEFAULT_ACCENT } from './accent-colours.js';

const STYLE_ID = 'tellry-accent';
const ICON_ID = 'tellry-accent-icon';
const LOGO_FILE = 'icons/tellry.svg';
// What Chrome shows on a tab of Tellry's when the page names no icon: the packaged one.
const TAB_ICON_FILE = 'icons/icon-32.png';
// The colour last shown, kept by the page's own storage so the next page opens in it at once,
// before the settings are read. Only a name: it's checked like any other (accentOf).
const CACHE_KEY = 'tellry.accent';

/** Shows `accent` on `doc`, one of Tellry's pages. `surface`: 'page' (ui.css) or 'reader' (reader.css). */
export function showAccent(doc, accent, surface = 'page') {
  const name = accentOf(accent);
  const css = accentCss(name, surface);
  let style = doc.getElementById(STYLE_ID);
  if (!css) style?.remove();
  else {
    if (!style) {
      style = doc.createElement('style');
      style.id = STYLE_ID;
      doc.head.append(style);
    }
    if (style.textContent !== css) style.textContent = css;
  }
  // The logo images: the packaged file for green, the same drawing in the colour otherwise.
  const drawn = name === DEFAULT_ACCENT ? null : `data:image/svg+xml,${encodeURIComponent(logoSvg(name))}`;
  for (const img of doc.querySelectorAll(`img[data-logo], img[src$="${LOGO_FILE}"]`)) {
    img.dataset.logo = '';
    const src = drawn ?? LOGO_FILE;
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
  }
  // The tab's icon (the settings and the reader view open in tabs). Made only for a colour; back at
  // green it names the packaged icon, since a tab keeps the last icon it was given.
  let icon = doc.getElementById(ICON_ID);
  if (drawn && !icon) {
    icon = doc.createElement('link');
    icon.id = ICON_ID;
    icon.rel = 'icon';
    doc.head.append(icon);
  }
  if (icon) {
    const href = drawn ?? TAB_ICON_FILE;
    if (icon.getAttribute('href') !== href) icon.setAttribute('href', href);
  }
  return name;
}

function pageStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Keeps `doc` in the saved theme colour: the one last shown at once, then the saved one, and any
 * change made anywhere (another page, a restore, Chrome sync). Returns { show(accent) }, for a
 * settings page to show a choice the moment it's made.
 */
export function followAccent({
  doc = globalThis.document, surface = 'page', getSettings, onChanged = globalThis.chrome?.storage?.onChanged, cache = pageStorage(),
} = {}) {
  const show = (accent) => {
    const name = showAccent(doc, accent, surface);
    try {
      if (name === DEFAULT_ACCENT) cache?.removeItem(CACHE_KEY);
      else cache?.setItem(CACHE_KEY, name);
    } catch {} // no storage (a private window): the colour comes with the settings
    return name;
  };
  let cached = null;
  try {
    cached = cache?.getItem(CACHE_KEY) ?? null;
  } catch {}
  if (cached) showAccent(doc, cached, surface);
  getSettings?.().then((settings) => show(settings?.display?.accent), () => {});
  onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) show(changes.settings.newValue.display?.accent);
  });
  return { show };
}
