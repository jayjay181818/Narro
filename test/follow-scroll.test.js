import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { keepInView, readingBand, scrollDelta, shownBy, visibleBox } = await import('../src/follow-scroll.js');

const box = (top, bottom) => ({ top, bottom });

test('the band text is kept in: the page’s as always; a pane’s margins shrink with it and keep clear of the player', () => {
  assert.deepEqual(readingBand(box(0, 800), { page: true, viewportHeight: 800 }), box(80, 640));
  assert.deepEqual(readingBand(box(100, 500), { page: false, viewportHeight: 800 }), box(160, 440), '15% of a 400px pane');
  assert.deepEqual(readingBand(box(0, 800), { page: false, viewportHeight: 800 }), box(80, 640), 'at most 80px, and above the player');
  assert.deepEqual(readingBand(box(100, 130), { page: false, viewportHeight: 800, line: 20 }), box(100, 130), 'too small for a line: the whole pane');
});

test('how far to scroll: nothing while the text is in its band; brought in a third of the way down; a sentence taller than the band by its lines', () => {
  const view = box(0, 900);
  const band = box(80, 740);
  assert.equal(scrollDelta({ whole: box(200, 260), box: view, band }), 0, 'in the band');
  assert.equal(scrollDelta({ whole: box(1000, 1060), box: view, band }), 1000 - 300, 'below: to a third of the way down');
  assert.equal(scrollDelta({ whole: box(-400, -340), box: view, band }), -400 - 300, 'above');
  // Reading starts (or jumps) where the reader is looking: a first line that can be seen stays put.
  assert.equal(scrollDelta({ whole: box(860, 940), line: box(860, 880), box: view, band, gentle: true }), 0);
  assert.equal(scrollDelta({ whole: box(1000, 1060), box: view, band, gentle: true }), 700, 'not seen at all: brought in');
  // A sentence taller than the band: its first line is brought in, not its middle.
  const tall = box(100, 1500);
  assert.equal(scrollDelta({ whole: tall, line: box(100, 120), box: view, band }), 0, 'its first line is in the band');
  assert.equal(scrollDelta({ whole: box(1000, 2400), line: box(1000, 1020), box: view, band }), 700);
  // Its words, line by line: only when the word's line leaves the band.
  assert.equal(scrollDelta({ whole: tall, line: box(500, 520), box: view, band, word: true }), 0);
  assert.equal(scrollDelta({ whole: tall, line: box(760, 780), box: view, band, word: true }), 760 - 300);
  // A sentence that fits isn't followed word by word: it was brought in whole when it started.
  assert.equal(scrollDelta({ whole: box(760, 800), line: box(780, 800), box: view, band, word: true }), 0);
});

// A page with a chat pane of 400px at 100px from the top of an 800px viewport, scrolling 2000px.
function paneWorld() {
  const dom = new JSDOM('<!doctype html><body><div id="app"><div id="pane" style="overflow-y:auto"><p id="text">Words.</p></div></div></body>', { pretendToBeVisual: true });
  const { window } = dom;
  const pane = window.document.getElementById('pane');
  const scrolls = { pane: [], page: [] };
  let paneTop = 0;
  Object.defineProperties(pane, {
    scrollHeight: { value: 2000 },
    clientHeight: { value: 400 },
    scrollTop: { get: () => paneTop, set: (v) => { paneTop = v; } },
  });
  pane.getBoundingClientRect = () => ({ top: 100, bottom: 500, left: 0, right: 600, width: 600, height: 400 });
  pane.scrollTo = ({ top, behavior }) => { scrolls.pane.push({ top, behavior }); paneTop = top; };
  Object.defineProperty(window, 'innerHeight', { value: 800 });
  window.scrollTo = (options) => scrolls.page.push(options);
  // Text at `top` in the pane's content (viewport coordinates follow its scroll).
  const at = (top, height = 20) => {
    const rect = () => ({ top: 100 + top - paneTop, bottom: 100 + top - paneTop + height, left: 10, right: 300, width: 290, height });
    return { getBoundingClientRect: rect, getClientRects: () => [rect()] };
  };
  return { window, pane, el: window.document.getElementById('text'), scrolls, at };
}

test('text in a chat pane: the pane scrolls it into its band, and the page stays still', () => {
  const { pane, el, scrolls, at, window } = paneWorld();
  assert.deepEqual(visibleBox(el), box(100, 500), 'the part of the viewport the pane shows');
  assert.deepEqual(shownBy([pane], window.innerHeight), box(100, 500));
  keepInView(at(900), el);
  assert.equal(scrolls.pane.length, 1);
  // Brought a third of the way down the pane: its top at 100 + 400/3 in the viewport.
  assert.equal(scrolls.pane[0].top, Math.round(900 - 400 / 3));
  assert.equal(scrolls.pane[0].behavior, 'smooth');
  assert.equal(scrolls.page.length, 0, 'the page itself is not scrolled');
  // Asked again while the text is in the band: nothing moves.
  keepInView(at(900), el);
  assert.equal(scrolls.pane.length, 1);
});

test('with less motion asked for, it jumps; the same place isn’t asked for twice while a smooth scroll gets there', () => {
  const reduced = paneWorld();
  keepInView(reduced.at(1200), reduced.el, { reduced: true });
  assert.equal(reduced.scrolls.pane[0].behavior, 'auto');

  const smooth = paneWorld();
  smooth.pane.scrollTo = ({ top, behavior }) => smooth.scrolls.pane.push({ top, behavior }); // still on its way
  keepInView(smooth.at(1200), smooth.el);
  keepInView(smooth.at(1200), smooth.el);
  assert.equal(smooth.scrolls.pane.length, 1, 'one scroll asked for');
});

test('reading starting in a pane where its first line can be seen moves nothing; a tall sentence is followed by its words', () => {
  const { el, scrolls, at } = paneWorld();
  keepInView(at(380), el, { gentle: true }); // near the pane's foot, but in view
  assert.equal(scrolls.pane.length, 0);
  // A sentence of 1000px from 0 in the pane: its words are followed when their line leaves the band.
  const sentence = at(0, 1000);
  keepInView(at(200), el, { sentence }); // in the band
  assert.equal(scrolls.pane.length, 0);
  keepInView(at(390), el, { sentence }); // below the band
  assert.equal(scrolls.pane.length, 1);
  assert.equal(scrolls.pane[0].top, Math.round(390 - 400 / 3));
});

test('text not laid out (in a closed part of the page) is not followed', () => {
  const { el, scrolls } = paneWorld();
  const nowhere = { getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }), getClientRects: () => [] };
  keepInView(nowhere, el);
  assert.equal(scrolls.pane.length + scrolls.page.length, 0);
});

test('a reversed message pane can scroll above zero', () => {
  const { pane, el, scrolls, at } = paneWorld();
  pane.style.display = 'flex';
  pane.style.flexDirection = 'column-reverse';
  keepInView(at(-320), el);
  assert.equal(scrolls.pane.length, 1);
  assert.equal(scrolls.pane[0].top, Math.round(-320 - 400 / 3));
  assert.equal(scrolls.page.length, 0);
});

test('a background tab follows the sentence without waiting for a scroll animation', () => {
  const { window, el, scrolls, at } = paneWorld();
  Object.defineProperty(window.document, 'hidden', { value: true });
  keepInView(at(900), el);
  assert.equal(scrolls.pane[0].behavior, 'instant');
});

test('a jump to a clipped message is immediate even when ordinary reading scrolls smoothly', () => {
  const { el, scrolls, at } = paneWorld();
  keepInView(at(900), el, { gentle: true });
  assert.equal(scrolls.pane[0].behavior, 'instant');
  keepInView(at(1500), el);
  assert.equal(scrolls.pane[1].behavior, 'smooth');
});

test('a chat snapping back after a jump is corrected once, unless the reader moved or stopped', () => {
  for (const action of ['snap', 'wheel', 'stop']) {
    const { window, el, pane, at, scrolls } = paneWorld();
    const timers = [];
    window.setTimeout = (fn) => timers.push(fn);
    keepInView(at(900), el, { gentle: true, stillReading: () => action !== 'stop' });
    assert.equal(scrolls.pane.length, 1);
    pane.scrollTop = 0;
    if (action === 'wheel') window.dispatchEvent(new window.Event('wheel'));
    timers.shift()();
    assert.equal(scrolls.pane.length, action === 'snap' ? 2 : 1, action);
    assert.equal(timers.length, 0, 'the reader never repeatedly fights the site');
    window.close();
  }
});
