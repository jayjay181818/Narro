// Tellry's theme colour: the choices (accent-colours.js), how a page shows one (accent.js) and the
// toolbar icon drawn in it (action-icon.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { ACCENTS, DEFAULT_ACCENT, LOGO, accentCss, accentOf, logoColours, logoSvg } from '../src/accent-colours.js';
import { followAccent, showAccent } from '../src/accent.js';
import { ICON_SIZES, drawLogo, followActionIcon, iconImageData, showActionIcon } from '../src/action-icon.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const INK = '#1a1917';
const OTHERS = Object.keys(ACCENTS).filter((name) => name !== DEFAULT_ACCENT);

// WCAG's contrast ratio between two #rrggbb colours.
const luminance = (hex) => {
  const [r, g, b] = hex.match(/[0-9a-f]{2}/gi).map((h) => {
    const v = parseInt(h, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// --- The choices ---

test('the theme colours are a fixed list, green first and the default, each readable where it is used', () => {
  assert.deepEqual(Object.keys(ACCENTS), ['green', 'teal', 'blue', 'purple', 'pink', 'graphite']);
  assert.equal(DEFAULT_ACCENT, 'green');
  for (const [name, { label, base, text, textDark }] of Object.entries(ACCENTS)) {
    assert.match(label, /^[A-Z][a-z]+$/, name);
    for (const colour of [base, text, textDark]) assert.match(colour, /^#[0-9a-f]{6}$/, `${name}: a plain colour`);
    assert.ok(contrast(INK, base) >= 4.5, `${name}: Tellry's ink on the fill (the play button's icon)`);
    assert.ok(contrast(text, '#ffffff') >= 4.5, `${name}: text on white`);
    assert.ok(contrast(text, '#fbfaf7') >= 4.5, `${name}: text on the light page`);
    assert.ok(contrast(textDark, INK) >= 4.5, `${name}: text on the dark page`);
    assert.ok(contrast(textDark, '#24221f') >= 4.5, `${name}: text on a dark field`);
  }
});

test('green is exactly the colours of the packaged style sheets and logo', () => {
  const { base, text, textDark } = ACCENTS.green;
  const ui = read('src/ui.css');
  assert.ok(ui.includes(`--green: ${base};`) && ui.includes(`--green-text: ${text};`) && ui.includes(`--green-text: ${textDark};`));
  assert.ok(read('icons/tellry.svg').includes(`fill="${base}"`));
});

test('a stored value only ever names a choice: anything else is the default', () => {
  for (const name of Object.keys(ACCENTS)) assert.equal(accentOf(name), name);
  for (const value of [undefined, null, '', 'orange', '#ff0000', 'Green', 'constructor', '__proto__', 'toString', 7, {}, ['blue'], 'blue; } body { display: none']) {
    assert.equal(accentOf(value), 'green', JSON.stringify(value));
  }
});

// --- The style rules ---

test('with green nothing is added to any surface', () => {
  for (const surface of ['page', 'reader', 'player']) {
    assert.equal(accentCss('green', surface), '');
    assert.equal(accentCss('not a colour', surface), '', 'an unknown name is green');
  }
});

test('a colour sets the tokens each surface draws with, in light and dark, from the table alone', () => {
  for (const name of OTHERS) {
    const { base, text, textDark } = ACCENTS[name];
    const page = accentCss(name);
    assert.ok(page.startsWith(`:root { --green: ${base}; --green-text: ${text}; --ring: rgba(`), page);
    assert.match(page, /--info-bg: #[0-9a-f]{6}; \}\n@media \(prefers-color-scheme: dark\) \{ :root \{ --green-text: #[0-9a-f]{6}; --info-bg: #[0-9a-f]{6}; \} \}$/);
    assert.ok(page.includes(`--green-text: ${textDark};`));
    // The focus ring is the fill at about a third strength; the info panel a wash of it over the page.
    const [r, g, b] = base.match(/[0-9a-f]{2}/g).map((h) => parseInt(h, 16));
    assert.ok(page.includes(`--ring: rgba(${r}, ${g}, ${b}, .35);`));
    const [light, dark] = [...page.matchAll(/--info-bg: (#[0-9a-f]{6})/g)].map((m) => m[1]);
    assert.ok(contrast(INK, light) >= 12 && contrast('#ebe9e3', dark) >= 10, `${name}: text still reads on the info panel`);

    assert.equal(accentCss(name, 'reader'), `:root { --accent: ${text}; --quote: ${base}; }\n@media (prefers-color-scheme: dark) { :root { --accent: ${textDark}; } }`);
    assert.equal(accentCss(name, 'player'),
      `.full, .mini, .card, .menu { --green: ${base}; --green-text: ${text}; --focus: ${text}; }\n`
      + `@media (prefers-color-scheme: dark) { .full, .mini, .card, .menu { --green-text: ${textDark}; --focus: ${textDark}; } }`);
    // Nothing but the table's own colours and what is worked out from them.
    for (const css of [page, accentCss(name, 'reader'), accentCss(name, 'player')]) {
      assert.doesNotMatch(css.replace(/#[0-9a-f]{6}|rgba\(\d+, \d+, \d+, \.35\)/g, ''), /[#<>"'\\]|url|import|expression/i);
    }
  }
});

test("the surfaces' own style sheets define the tokens a colour replaces", () => {
  const player = read('src/player.js');
  assert.match(player, /^ {2}\.full, \.mini, \.card, \.menu \{$/m, "the player's variables are on these four");
  assert.ok(player.includes('--green: #4fb56e; --green-text: #2c7a44;') && player.includes('--focus: #2c7a44;') && player.includes('--focus: #7fd39a;'));
  const reader = read('src/reader.css');
  assert.ok(reader.includes('--accent: ') && reader.includes('--quote: #4fb56e;'));
  const ui = read('src/ui.css');
  assert.ok(ui.includes('--ring: rgba(79, 181, 110, .35);') && ui.includes('--info-bg: '));
});

// --- The logo ---

const rects = (svg) => [...new JSDOM(svg, { contentType: 'image/svg+xml' }).window.document.querySelectorAll('rect')].map((rect) => {
  const fill = rect.getAttribute('fill') ?? rect.parentNode.getAttribute('fill');
  return ['x', 'y', 'width', 'height', 'rx'].map((name) => Number(rect.getAttribute(name) ?? 0)).concat(fill);
});

test('the logo drawn for a colour is the packaged logo, with only the page recoloured', () => {
  assert.deepEqual(rects(logoSvg('green')), rects(read('icons/tellry.svg')));
  assert.deepEqual(rects(logoSvg('green', { small: true })), rects(read('icons/tellry-16.svg')));
  for (const name of OTHERS) {
    const [green, coloured] = [rects(logoSvg('green')), rects(logoSvg(name))];
    assert.deepEqual(coloured.map((rect) => rect.slice(0, 5)), green.map((rect) => rect.slice(0, 5)), 'the same shapes');
    assert.deepEqual(coloured.map((rect) => rect[5]), [INK, ACCENTS[name].base, ...Array(LOGO.full.marks.length).fill(INK)]);
    assert.deepEqual(logoColours(name), { tile: INK, page: ACCENTS[name].base });
  }
  assert.equal(logoSvg('"><script>'), logoSvg('green'), 'an unknown name draws green');
});

// --- A page ---

function page({ logo = 'icons/tellry.svg' } = {}) {
  const { window } = new JSDOM(`<!doctype html><html><head><link rel="stylesheet" href="ui.css"></head>
    <body><h1><img class="logo" src="${logo}" width="26" height="26" alt=""> Tellry</h1><img src="icons/other.svg" alt=""></body></html>`);
  return window.document;
}
// A stand-in for the page's localStorage.
function cache(initial = {}) {
  const items = new Map(Object.entries(initial));
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, String(value)), removeItem: (key) => items.delete(key) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a page shows a colour with one style of its own and the logo redrawn; green takes both away again', () => {
  const doc = page();
  const logo = doc.querySelector('img.logo');
  const tabIcon = () => doc.querySelector('link[rel="icon"]')?.getAttribute('href') ?? null;
  assert.equal(showAccent(doc, 'green'), 'green');
  assert.equal(doc.getElementById('tellry-accent'), null, 'green: nothing added');
  assert.equal(logo.getAttribute('src'), 'icons/tellry.svg');
  assert.equal(tabIcon(), null, "green: the tab's icon is Chrome's choice, the packaged one");

  assert.equal(showAccent(doc, 'purple'), 'purple');
  const style = doc.getElementById('tellry-accent');
  assert.equal(style.textContent, accentCss('purple'));
  const inHead = [...doc.head.children];
  assert.ok(inHead.indexOf(style) > inHead.indexOf(doc.querySelector('link[rel="stylesheet"]')), "after the page's style sheets, so it wins");
  assert.equal(logo.getAttribute('src'), `data:image/svg+xml,${encodeURIComponent(logoSvg('purple'))}`);
  assert.equal(doc.querySelector('img[src="icons/other.svg"]').getAttribute('src'), 'icons/other.svg', 'other images are left alone');
  assert.equal(tabIcon(), logo.getAttribute('src'), "the tab's icon is the logo in the colour");

  showAccent(doc, 'teal'); // from one colour to another: the same style, the logo found again
  assert.equal(doc.querySelectorAll('#tellry-accent').length, 1);
  assert.equal(style.textContent, accentCss('teal'));
  assert.ok(logo.getAttribute('src').includes(encodeURIComponent(ACCENTS.teal.base)));
  assert.equal(doc.querySelectorAll('link[rel="icon"]').length, 1);
  assert.equal(tabIcon(), logo.getAttribute('src'));

  assert.equal(showAccent(doc, 'nonsense'), 'green');
  assert.equal(doc.getElementById('tellry-accent'), null);
  assert.equal(logo.getAttribute('src'), 'icons/tellry.svg');
  assert.equal(tabIcon(), 'icons/icon-32.png', 'a tab that was coloured is given the packaged icon back');

  const reader = page();
  showAccent(reader, 'blue', 'reader');
  assert.equal(reader.getElementById('tellry-accent').textContent, accentCss('blue', 'reader'));
});

test('a page opens in the colour last shown, then follows the saved one and any change to it', async () => {
  const doc = page();
  const listeners = [];
  const store = cache({ 'tellry.accent': 'pink' });
  let answer;
  const theme = followAccent({
    doc, cache: store, onChanged: { addListener: (listener) => listeners.push(listener) },
    getSettings: () => new Promise((resolve) => { answer = resolve; }),
  });
  assert.equal(doc.getElementById('tellry-accent').textContent, accentCss('pink'), 'at once, before the settings are read');
  answer({ display: { accent: 'blue' } });
  await settle();
  assert.equal(doc.getElementById('tellry-accent').textContent, accentCss('blue'));
  assert.equal(store.items.get('tellry.accent'), 'blue');

  // Changed in another of Tellry's pages, by a restored backup or by Chrome sync.
  listeners[0]({ settings: { newValue: { display: { accent: 'graphite' } } } }, 'local');
  assert.equal(doc.getElementById('tellry-accent').textContent, accentCss('graphite'));
  listeners[0]({ settings: { newValue: { display: { accent: 'teal' } } } }, 'sync');
  listeners[0]({ usage: { newValue: {} } }, 'local');
  assert.equal(doc.getElementById('tellry-accent').textContent, accentCss('graphite'), 'only the saved settings count');

  assert.equal(theme.show('purple'), 'purple'); // the settings page, the moment a colour is chosen
  assert.equal(store.items.get('tellry.accent'), 'purple');
  listeners[0]({ settings: { newValue: { display: {} } } }, 'local');
  assert.equal(doc.getElementById('tellry-accent'), null);
  assert.equal(store.items.has('tellry.accent'), false, 'green is remembered as nothing at all');
});

test('what the page remembered is checked like any other name, and a page without storage still follows the settings', async () => {
  const tampered = page();
  followAccent({ doc: tampered, cache: cache({ 'tellry.accent': '} body { display: none' }), getSettings: async () => ({}) });
  assert.equal(tampered.getElementById('tellry-accent'), null);

  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  for (const store of [broken, null]) {
    const doc = page();
    followAccent({ doc, cache: store, getSettings: async () => ({ display: { accent: 'teal' } }) });
    await settle();
    assert.equal(doc.getElementById('tellry-accent').textContent, accentCss('teal'));
  }
  const unread = page();
  followAccent({ doc: unread, cache: null, getSettings: () => Promise.reject(new Error('no settings')) });
  await settle();
  assert.equal(unread.getElementById('tellry-accent'), null, 'settings that can\'t be read leave the page green');
});

// --- The toolbar icon ---

// A canvas that records what is drawn on it.
function canvases() {
  const made = [];
  const makeCanvas = (size) => {
    const drawn = [];
    let fill = null;
    let path = null;
    const ctx = {
      set fillStyle(value) { fill = value; },
      get fillStyle() { return fill; },
      clearRect: (...box) => drawn.push(['clear', ...box]),
      beginPath() { path = null; },
      rect: (...box) => { path = ['rect', ...box]; },
      roundRect: (...box) => { path = ['round', ...box]; },
      fill: () => drawn.push([fill, ...path]),
      drawImage: (source, ...box) => drawn.push(['image', source.size, ...box]),
      getImageData: (x, y, width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4), from: size }),
    };
    const canvas = { size, drawn, getContext: (kind) => (kind === '2d' ? ctx : null) };
    made.push(canvas);
    return canvas;
  };
  return { made, makeCanvas };
}

test('the icon is the logo drawn to scale: the tile, the page in the colour, then the marks in ink', () => {
  for (const [small, logo] of [[false, LOGO.full], [true, LOGO.small]]) {
    const { made, makeCanvas } = canvases();
    drawLogo(makeCanvas(200).getContext('2d'), 200, 'blue', { small });
    const [clear, tile, sheet, ...marks] = made[0].drawn;
    assert.deepEqual(clear, ['clear', 0, 0, 200, 200]);
    assert.deepEqual(tile, [INK, 'round', 0, 0, 200, 200, 48]);
    assert.deepEqual(sheet, [ACCENTS.blue.base, 'round', ...logo.page.map((n) => n * 2)]);
    assert.deepEqual(marks, logo.marks.map((mark) => (logo.round
      ? [INK, 'round', ...mark.map((n) => n * 2), logo.round * 2]
      : [INK, 'rect', ...mark.map((n) => n * 2)])));
  }
});

test('each size is drawn four times as large and scaled down; 16 px gets the simpler drawing', () => {
  for (const [size, logo] of [[16, LOGO.small], [32, LOGO.full]]) {
    const { made, makeCanvas } = canvases();
    const image = iconImageData(size, 'pink', makeCanvas);
    assert.deepEqual(made.map((canvas) => canvas.size), [size * 4, size]);
    assert.equal(made[0].drawn.length, 3 + logo.marks.length);
    assert.deepEqual(made[1].drawn, [['image', size * 4, 0, 0, size, size]]);
    assert.deepEqual([image.width, image.height, image.data.length, image.from], [size, size, size * size * 4, size]);
  }
});

function toolbar({ fails = false } = {}) {
  const icons = [];
  return { icons, action: { async setIcon(details) { if (fails) throw new Error('Icon invalid.'); icons.push(details); } } };
}

test('a colour draws the toolbar icon at both sizes; green puts the packaged icons back', async () => {
  const { icons, action } = toolbar();
  const { makeCanvas } = canvases();
  assert.deepEqual(ICON_SIZES, [16, 32]);
  assert.equal(await showActionIcon('purple', { action, makeCanvas }), true);
  assert.deepEqual(Object.keys(icons[0]), ['imageData']);
  assert.deepEqual(Object.entries(icons[0].imageData).map(([size, image]) => [size, image.width, image.height]), [['16', 16, 16], ['32', 32, 32]]);

  assert.equal(await showActionIcon('green', { action, makeCanvas }), true);
  assert.deepEqual(icons[1], { path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
  assert.equal(await showActionIcon('#ff0000', { action, makeCanvas }), true);
  assert.deepEqual(icons[2], icons[1], 'an unknown name is green');
  const manifest = JSON.parse(read('manifest.json'));
  assert.deepEqual({ 16: manifest.action.default_icon['16'], 32: manifest.action.default_icon['32'] }, icons[1].path, "the manifest's own toolbar icons");
});

test('where the icon can\'t be drawn or set, nothing is thrown and the packaged icon stays', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { makeCanvas } = canvases();
  assert.equal(await showActionIcon('blue', { action: undefined, makeCanvas }), false);
  assert.equal(await showActionIcon('blue', { action: {}, makeCanvas }), false, 'no setIcon');
  const { icons, action } = toolbar();
  assert.equal(await showActionIcon('blue', { action, makeCanvas: null }), false, 'no canvas in this worker');
  assert.equal(icons.length, 0);
  assert.equal(await showActionIcon('blue', { action: toolbar({ fails: true }).action, makeCanvas }), false, 'Chrome refuses the icon');
  assert.equal(await showActionIcon('blue', { action, makeCanvas: () => { throw new Error('no canvas'); } }), false);
  assert.equal(await showActionIcon('green', { action: toolbar({ fails: true }).action, makeCanvas }), false);
  assert.equal(console.warn.mock.callCount(), 3, 'said in the console, for anyone looking');
});

test('the service worker shows the icon when it starts, if a colour is chosen, and whenever the colour changes', async () => {
  const start = async (settings) => {
    const shown = [];
    const listeners = [];
    const startups = [];
    const storage = { local: { get: async (key) => (settings === undefined ? {} : { [key]: settings }) }, onChanged: { addListener: (listener) => listeners.push(listener) } };
    const runtime = { onStartup: { addListener: (listener) => startups.push(listener) } };
    const result = await followActionIcon({ storage, runtime, show: (accent) => { shown.push(accent); return true; } });
    return { shown, result, startups, change: (...args) => listeners[0](...args) };
  };
  for (const settings of [undefined, {}, { display: {} }, { display: { accent: 'green' } }, { display: { accent: 'orange' } }]) {
    const { shown, result } = await start(settings);
    assert.deepEqual([shown, result], [[], false], `${JSON.stringify(settings)}: the packaged icon is already there`);
  }
  // Chrome forgets a drawn icon when the browser restarts or Tellry is updated: drawn again each start.
  const { shown, result, startups, change } = await start({ display: { accent: 'teal' } });
  assert.deepEqual([shown, result], [['teal'], true]);
  // …and the worker listens for the browser opening, so Chrome starts it then (the start draws).
  assert.equal(startups.length, 1);
  startups[0]();
  assert.deepEqual(shown, ['teal'], 'the listener itself draws nothing more');

  const settings = (accent, more = {}) => ({ display: { accent }, ...more });
  change({ settings: { oldValue: settings('teal'), newValue: settings('teal', { rate: 2 }) } }, 'local');
  change({ usage: { newValue: {} } }, 'local');
  change({ settings: { oldValue: settings('teal'), newValue: settings('pink') } }, 'sync');
  assert.deepEqual(shown, ['teal'], 'only a change of colour, in the saved settings');
  change({ settings: { oldValue: settings('teal'), newValue: settings('pink') } }, 'local');
  change({ settings: { oldValue: settings('pink'), newValue: settings('green') } }, 'local');
  change({ settings: { oldValue: settings('green'), newValue: undefined } }, 'local'); // settings cleared
  change({ settings: { oldValue: undefined, newValue: settings('blue') } }, 'local');
  assert.deepEqual(shown, ['teal', 'pink', 'green', 'blue'], 'back to green included');

  const unreadable = { local: { get: async () => { throw new Error('storage is unavailable'); } }, onChanged: { addListener() {} } };
  assert.equal(await followActionIcon({ storage: unreadable, show: () => assert.fail('nothing to show') }), false);
  assert.equal(await followActionIcon({ storage: undefined, runtime: undefined }), false);
});
