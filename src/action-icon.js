// The toolbar icon in Tellry's theme colour (accent-colours.js). Chrome lets an extension draw its
// own toolbar icon while it runs; the icon on the extensions page and in the store is the packaged
// one, and stays green. With the default colour nothing is drawn: the packaged PNGs show.
//
// A drawn icon lasts until the browser closes or Tellry is updated or reloaded, so the service
// worker shows it again each time it starts (background.js), and whenever the setting changes.
// Chrome starts the worker as the browser opens only for an event it listens for, so it listens for
// that one too: the icon is in the colour from the start, not from the first time Tellry is used.

import { LOGO, logoColours, accentOf, DEFAULT_ACCENT } from './accent-colours.js';

/** The sizes Chrome picks from for the toolbar, as in the manifest's default_icon. */
export const ICON_SIZES = Object.freeze([16, 32]);
const PACKAGED = Object.freeze({ 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' });
// Drawn this many times the size and scaled down, as the packaged PNGs were, so edges are smooth.
const OVERSAMPLE = 4;

/** Draws the logo in `accent` on a 2D canvas context, `size` pixels square. */
export function drawLogo(ctx, size, accent, { small = false } = {}) {
  const { tile, page: [px, py, pw, ph, pr], marks, round } = small ? LOGO.small : LOGO.full;
  const colours = logoColours(accent);
  const unit = size / 100;
  const rect = (x, y, w, h, r) => {
    ctx.beginPath();
    if (r) ctx.roundRect(x * unit, y * unit, w * unit, h * unit, r * unit);
    else ctx.rect(x * unit, y * unit, w * unit, h * unit);
    ctx.fill();
  };
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = colours.tile;
  rect(0, 0, 100, 100, tile);
  ctx.fillStyle = colours.page;
  rect(px, py, pw, ph, pr);
  ctx.fillStyle = colours.tile;
  for (const [x, y, w, h] of marks) rect(x, y, w, h, round);
}

/** The icon's pixels at `size`, in `accent`: the simpler drawing below 24 px, as the packaged icons. */
export function iconImageData(size, accent, makeCanvas) {
  const large = makeCanvas(size * OVERSAMPLE);
  drawLogo(large.getContext('2d'), size * OVERSAMPLE, accent, { small: size < 24 });
  const canvas = makeCanvas(size);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(large, 0, 0, size, size);
  return ctx.getImageData(0, 0, size, size);
}

const offscreenCanvas = () => (typeof OffscreenCanvas === 'function' ? (size) => new OffscreenCanvas(size, size) : null);

/**
 * Shows the toolbar icon in `accent`: drawn for a colour, the packaged icons again for the default.
 * Resolves to whether it was set; false where the icon can't be drawn or set (never throws).
 */
export async function showActionIcon(accent, { action = globalThis.chrome?.action, makeCanvas = offscreenCanvas() } = {}) {
  const name = accentOf(accent);
  try {
    if (typeof action?.setIcon !== 'function') return false;
    if (name === DEFAULT_ACCENT) {
      await action.setIcon({ path: { ...PACKAGED } });
      return true;
    }
    if (!makeCanvas) return false;
    await action.setIcon({ imageData: Object.fromEntries(ICON_SIZES.map((size) => [size, iconImageData(size, name, makeCanvas)])) });
    return true;
  } catch (error) {
    console.warn('Tellry: the toolbar icon could not be drawn in the theme colour.', error);
    return false;
  }
}

/**
 * Follows the theme colour with the toolbar icon, for the service worker: shown when the worker
 * starts if a colour is chosen (the default needs nothing: the packaged icon is already there),
 * and whenever the saved colour changes, back to the default included. Listening for the browser
 * opening (`runtime.onStartup`) is what has the worker started then; its start does the drawing.
 */
export function followActionIcon({ storage = globalThis.chrome?.storage, runtime = globalThis.chrome?.runtime, show = showActionIcon } = {}) {
  const accentIn = (settings) => accentOf(settings?.display?.accent);
  runtime?.onStartup?.addListener(() => {});
  storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const [before, after] = [accentIn(changes.settings.oldValue), accentIn(changes.settings.newValue)];
    if (before !== after) show(after);
  });
  return Promise.resolve(storage?.local?.get('settings')).then((items) => {
    const accent = accentIn(items?.settings);
    return accent === DEFAULT_ACCENT ? false : show(accent);
  }).catch(() => false);
}
