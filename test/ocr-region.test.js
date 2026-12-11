import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  MIN_REGION_SIZE,
  findTargetImage,
  normalizeRect,
  selectScreenRegion,
  visibleImageRect,
} from '../src/ocr-overlay.js';
import { captureOcrRegion } from '../src/ocr-capture.js';
import { openPage, wait } from './page-fixture.js';
import { fakeChrome } from './helpers/fake-chrome.js';
import { fakeArea } from './helpers/fake-storage.js';
import { readFileSync } from 'node:fs';

const contentBundle = (await build({
  entryPoints: ['src/content.js'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome116',
})).outputFiles[0].text;

async function until(check, what, timeout = 5000) {
  for (const end = Date.now() + timeout; !check();) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await wait(10);
  }
}

function patchOpenShadow(win) {
  const attachShadow = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function (options) {
    return attachShadow.call(this, { ...options, mode: 'open' });
  };
}

// --- Overlay unit tests ---

test('normalizeRect handles reverse drags and clamps coordinates to viewport bounds', () => {
  assert.deepEqual(normalizeRect(320, 240, 120, 100, { width: 1000, height: 800 }), {
    left: 120,
    top: 100,
    width: 200,
    height: 140,
  });
  assert.deepEqual(normalizeRect(-50, -20, 1200, 900, { width: 1000, height: 800 }), {
    left: 0,
    top: 0,
    width: 1000,
    height: 800,
  });
});

test('selectScreenRegion drags a rectangle, shows live dimensions, removes overlay before resolving', async () => {
  const dom = new JSDOM('<!doctype html><html><body><p>Page</p></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  patchOpenShadow(window);
  Object.defineProperties(window, { innerWidth: { value: 1200 }, innerHeight: { value: 800 } });
  let rafCalls = 0;
  window.requestAnimationFrame = (cb) => {
    rafCalls++;
    return setTimeout(() => cb(Date.now()), 0);
  };

  try {
    const selectionPromise = selectScreenRegion({ doc: window.document, win: window });
    const host = window.document.getElementById('ai-reader-ocr-overlay');
    assert.ok(host, 'overlay host mounted');
    const backdrop = host.shadowRoot.querySelector('.backdrop');
    assert.equal(backdrop.getAttribute('role'), 'dialog');
    assert.equal(backdrop.getAttribute('aria-modal'), 'true');

    backdrop.dispatchEvent(new window.MouseEvent('mousedown', { clientX: 100, clientY: 80, button: 0, bubbles: true }));
    window.dispatchEvent(new window.MouseEvent('mousemove', { clientX: 350, clientY: 220, bubbles: true }));
    assert.equal(host.shadowRoot.querySelector('.dims').textContent, '250 × 140');
    assert.equal(host.shadowRoot.querySelector('.selection').style.width, '250px');
    assert.equal(host.shadowRoot.querySelector('.selection').style.height, '140px');

    window.dispatchEvent(new window.MouseEvent('mouseup', { clientX: 350, clientY: 220, button: 0, bubbles: true }));
    assert.equal(window.document.getElementById('ai-reader-ocr-overlay'), null, 'overlay removed immediately on mouseup');

    const rect = await selectionPromise;
    assert.deepEqual(rect, { left: 100, top: 80, width: 250, height: 140 });
    assert.equal(rafCalls, 2, 'waited 2 animation frames after removing overlay');
  } finally {
    dom.window.close();
  }
});

test('selectScreenRegion cancels on Escape, ignores accidental clicks, and honors AbortSignal', async () => {
  const dom = new JSDOM('<!doctype html><html><body><button id="btn">Focus</button></body></html>', {
    url: 'https://example.com/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  patchOpenShadow(window);
  Object.defineProperties(window, { innerWidth: { value: 1200 }, innerHeight: { value: 800 } });

  try {
    // Escape cancels
    const escPromise = selectScreenRegion({ doc: window.document, win: window });
    assert.ok(window.document.getElementById('ai-reader-ocr-overlay'));
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(await escPromise, null);
    assert.equal(window.document.getElementById('ai-reader-ocr-overlay'), null);

    // Accidental click smaller than MIN_REGION_SIZE resolves null
    const clickPromise = selectScreenRegion({ doc: window.document, win: window });
    const backdrop = window.document.getElementById('ai-reader-ocr-overlay').shadowRoot.querySelector('.backdrop');
    backdrop.dispatchEvent(new window.MouseEvent('mousedown', { clientX: 200, clientY: 200, button: 0, bubbles: true }));
    window.dispatchEvent(new window.MouseEvent('mouseup', { clientX: 200 + MIN_REGION_SIZE - 4, clientY: 203, button: 0, bubbles: true }));
    assert.equal(await clickPromise, null);
    assert.equal(window.document.getElementById('ai-reader-ocr-overlay'), null);

    // AbortSignal cancels cleanly
    const controller = new AbortController();
    const abortPromise = selectScreenRegion({ doc: window.document, win: window, signal: controller.signal });
    assert.ok(window.document.getElementById('ai-reader-ocr-overlay'));
    controller.abort();
    assert.equal(await abortPromise, null);
    assert.equal(window.document.getElementById('ai-reader-ocr-overlay'), null);
  } finally {
    dom.window.close();
  }
});

// --- Image locator & capture validation unit tests ---

test('findTargetImage matches by srcUrl, prefers contextmenu target, and falls back when URL changed', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><img id="first" src="https://cdn.other.test/pic.png"><img id="second" src="https://cdn.other.test/pic.png"><img id="dynamic" src="https://cdn.other.test/new.png"></body></html>',
    { url: 'https://example.com/article' },
  );
  const { document } = dom.window;
  for (const img of document.querySelectorAll('img')) {
    img.getBoundingClientRect = () => ({ left: 20, top: 20, right: 220, bottom: 120, width: 200, height: 100 });
  }
  const first = document.getElementById('first');
  const second = document.getElementById('second');
  const dynamic = document.getElementById('dynamic');

  // Without lastImage, matches by srcUrl
  assert.equal(findTargetImage(document, { srcUrl: 'https://cdn.other.test/pic.png', viewport: { width: 1000, height: 800 } }), first);
  // With lastImage matching srcUrl, prefers the exact right-clicked duplicate
  assert.equal(findTargetImage(document, { srcUrl: 'https://cdn.other.test/pic.png', lastImage: second, viewport: { width: 1000, height: 800 } }), second);
  // When srcUrl doesn't match any DOM img (redirected/dynamic), falls back to lastImage
  assert.equal(findTargetImage(document, { srcUrl: 'https://cdn.other.test/redirected.png', lastImage: dynamic, viewport: { width: 1000, height: 800 } }), dynamic);
  dom.window.close();
});

test('visibleImageRect scrolls off-screen images into view and clamps to viewport', async () => {
  const dom = new JSDOM('<!doctype html><html><body><img id="off" src="https://cdn.other.test/a.png"></body></html>', {
    url: 'https://example.com/',
  });
  const { window } = dom;
  Object.defineProperties(window, { innerWidth: { value: 800 }, innerHeight: { value: 600 } });
  const img = window.document.getElementById('off');
  let scrolled = false;
  img.scrollIntoView = () => { scrolled = true; };
  img.getBoundingClientRect = () => (scrolled
    ? { left: -20, top: 100, right: 420, bottom: 300, width: 440, height: 200 }
    : { left: 50, top: 1200, right: 490, bottom: 1400, width: 440, height: 200 });

  const rect = await visibleImageRect(img, window);
  assert.equal(scrolled, true);
  assert.deepEqual(rect, { left: 0, top: 100, width: 420, height: 200 });
  dom.window.close();
});

test('captureOcrRegion validates sender/bounds and checks active tab before and after screenshot', async () => {
  const sender = { frameId: 0, url: 'https://example.com/page', tab: { id: 12, windowId: 3 } };
  const msg = { rect: { left: 10, top: 20, width: 300, height: 150 }, viewport: { width: 1000, height: 800 } };
  let active = 12;
  const chromeApi = {
    tabs: {
      query: async () => [{ id: active, url: sender.url }],
      captureVisibleTab: async (windowId, opts) => {
        assert.equal(windowId, 3);
        assert.deepEqual(opts, { format: 'png' });
        return 'data:image/png;base64,shot';
      },
    },
  };

  const captured = await captureOcrRegion(msg, sender, chromeApi);
  assert.equal(captured.screenshot, 'data:image/png;base64,shot');
  assert.deepEqual(captured.crop, msg.rect);

  // Subframe rejected
  await assert.rejects(captureOcrRegion(msg, { ...sender, frameId: 2 }, chromeApi), /top frame/);
  // Out-of-bounds rect rejected
  await assert.rejects(captureOcrRegion({ ...msg, rect: { left: 900, top: 0, width: 200, height: 100 } }, sender, chromeApi), /Invalid screen region/);
  // Tab changed during capture rejected
  chromeApi.tabs.captureVisibleTab = async () => { active = 99; return 'data:image/png;base64,wrong'; };
  await assert.rejects(captureOcrRegion(msg, sender, chromeApi), /Keep the tab active/);
});

// --- End-to-end content.js integration tests ---

function contentFixture({ body = '<p>Page text.</p><img id="photo" src="https://images.other.test/sign.png">', ocrAnswer } = {}) {
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><title>Photo Article</title></head><body>${body}</body></html>`, {
    url: 'https://example.com/article',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  patchOpenShadow(window);
  Object.defineProperties(window, { innerWidth: { value: 1000 }, innerHeight: { value: 800 } });
  window.structuredClone = structuredClone;
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);

  const img = window.document.getElementById('photo');
  if (img) {
    img.getBoundingClientRect = () => ({ left: 120, top: 90, right: 520, bottom: 340, width: 400, height: 250 });
  }

  const store = { settings: { engine: 'system', rate: 1 } };
  const messages = [];
  const listeners = new Set();
  const deliver = (value) => { for (const fn of listeners) fn(value, {}, () => {}); };

  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'ocr-capture-region') {
          deliver({ type: 'ocr-captured', requestId: message.requestId });
          return ocrAnswer ? ocrAnswer(message) : { paragraphs: [], text: 'First paragraph.\n\nSecond paragraph.' };
        }
        if (message.type === 'cached') return { index: -1 };
        if (message.type === 'resume') return { resumed: true };
        return { ok: true };
      },
    },
    storage: {
      local: { get: async (key) => ({ [key]: store[key] }), set: async (values) => Object.assign(store, structuredClone(values)) },
      onChanged: { addListener() {} },
    },
  };

  window.eval(contentBundle);
  const shadow = () => window.document.getElementById('ai-reader-host')?.shadowRoot;
  const speaks = () => messages.filter((m) => m.type === 'speak');
  const ask = (value) => new Promise((resolve) => {
    let answered = false;
    for (const fn of listeners) {
      const asyncReply = fn(value, {}, (reply) => { answered = true; resolve(reply); });
      if (!asyncReply && !answered) resolve(undefined);
    }
  });
  return { dom, window, messages, deliver, ask, shadow, speaks };
}

test('screen-region OCR drags selection, shows status, reads aloud with paragraph jump, and offers Reader view', async () => {
  let resolveOcr;
  const ctx = contentFixture({
    ocrAnswer: () => new Promise((resolve) => { resolveOcr = resolve; }),
  });
  try {
    ctx.deliver({ type: 'control', action: 'ocr-region' });
    await until(() => ctx.window.document.getElementById('ai-reader-ocr-overlay'), 'overlay mounted');
    const overlay = ctx.window.document.getElementById('ai-reader-ocr-overlay');
    const backdrop = overlay.shadowRoot.querySelector('.backdrop');
    backdrop.dispatchEvent(new ctx.window.MouseEvent('mousedown', { clientX: 50, clientY: 60, button: 0, bubbles: true }));
    ctx.window.dispatchEvent(new ctx.window.MouseEvent('mousemove', { clientX: 300, clientY: 200, bubbles: true }));
    ctx.window.dispatchEvent(new ctx.window.MouseEvent('mouseup', { clientX: 300, clientY: 200, button: 0, bubbles: true }));

    await until(() => resolveOcr, 'ocr-capture-region sent');
    const req = ctx.messages.find((m) => m.type === 'ocr-capture-region');
    assert.deepEqual(structuredClone(req.rect), { left: 50, top: 60, width: 250, height: 140 });
    assert.deepEqual(structuredClone(req.viewport), { width: 1000, height: 800 });

    await until(() => ctx.shadow()?.querySelector('.info .text')?.textContent === 'Recognising text in selection…', 'recognising status');
    resolveOcr({ paragraphs: [], text: 'First paragraph.\n\nSecond paragraph.' });

    await until(() => ctx.speaks().length === 1, 'first OCR clip');
    assert.equal(ctx.speaks()[0].text, 'First paragraph.');
    // Jump to paragraph 2 works on OCR text
    const jumped = await ctx.ask({ type: 'control', action: 'seek-paragraph', paragraphIndex: 1 });
    assert.equal(jumped.ok, true);
    await until(() => ctx.speaks().at(-1).text === 'Second paragraph.', 'second paragraph spoken');

    // Open in reader view quick action sends open-ocr-reader
    const openReaderBtn = ctx.shadow().querySelector('.actions [data-action="open-ocr-reader"]');
    assert.ok(openReaderBtn, 'Open in reader view action offered on OCR notice');
    openReaderBtn.dispatchEvent(new ctx.window.MouseEvent('click', { bubbles: true, composed: true }));
    await until(() => ctx.messages.some((m) => m.type === 'open-ocr-reader'), 'open-ocr-reader message');
    const readerMsg = ctx.messages.find((m) => m.type === 'open-ocr-reader');
    assert.deepEqual(structuredClone(readerMsg.blocks), [
      { kind: 'p', text: 'First paragraph.' },
      { kind: 'p', text: 'Second paragraph.' },
    ]);
  } finally {
    ctx.deliver({ type: 'control', action: 'stop' });
    ctx.dom.window.close();
  }
});

test('empty OCR result shows a helpful message in the floating player and speaks nothing', async () => {
  const ctx = contentFixture({
    ocrAnswer: async () => ({ paragraphs: [], text: '   ' }),
  });
  try {
    ctx.deliver({ type: 'control', action: 'ocr-region' });
    await until(() => ctx.window.document.getElementById('ai-reader-ocr-overlay'), 'overlay mounted');
    const backdrop = ctx.window.document.getElementById('ai-reader-ocr-overlay').shadowRoot.querySelector('.backdrop');
    backdrop.dispatchEvent(new ctx.window.MouseEvent('mousedown', { clientX: 20, clientY: 20, button: 0, bubbles: true }));
    ctx.window.dispatchEvent(new ctx.window.MouseEvent('mouseup', { clientX: 220, clientY: 160, button: 0, bubbles: true }));

    await until(() => ctx.shadow()?.querySelector('.card')?.hidden === false, 'empty-OCR error card');
    assert.match(ctx.shadow().querySelector('.card-body').textContent, /No readable text found in the selected region/);
    assert.equal(ctx.speaks().length, 0);
  } finally {
    ctx.deliver({ type: 'control', action: 'stop' });
    ctx.dom.window.close();
  }
});

test('image context-menu OCR captures cross-origin <img>, falls back to last right-clicked image, and reports empty images', async () => {
  const ctx = contentFixture({
    ocrAnswer: async () => ({ paragraphs: [], text: 'Street sign ahead.' }),
  });
  try {
    const img = ctx.window.document.getElementById('photo');
    // Simulate right-click tracking + redirected srcUrl that no longer matches img.src
    img.dispatchEvent(new ctx.window.MouseEvent('contextmenu', { bubbles: true }));
    ctx.deliver({ type: 'control', action: 'ocr-image', srcUrl: 'https://cdn.redirect.test/other.png' });

    await until(() => ctx.speaks().length === 1, 'image text spoken');
    const req = ctx.messages.find((m) => m.type === 'ocr-capture-region');
    assert.deepEqual(structuredClone(req.rect), { left: 120, top: 90, width: 400, height: 250 });
    assert.equal(ctx.speaks()[0].text, 'Street sign ahead.');
  } finally {
    ctx.deliver({ type: 'control', action: 'stop' });
    ctx.dom.window.close();
  }

  // Empty OCR on image shows image-specific message
  const emptyCtx = contentFixture({
    ocrAnswer: async () => ({ paragraphs: [], text: '' }),
  });
  try {
    emptyCtx.deliver({ type: 'control', action: 'ocr-image', srcUrl: 'https://images.other.test/sign.png' });
    await until(() => emptyCtx.shadow()?.querySelector('.card')?.hidden === false, 'empty image error');
    assert.match(emptyCtx.shadow().querySelector('.card-body').textContent, /No readable text found in this image/);
    assert.equal(emptyCtx.speaks().length, 0);
  } finally {
    emptyCtx.deliver({ type: 'control', action: 'stop' });
    emptyCtx.dom.window.close();
  }
});

// --- Popup button tests ---

test('popup Read screen region (OCR) button starts region OCR on readable pages and stays disabled on restricted pages', async () => {
  const page = await openPage('popup.html', {
    reply: (msg) => (msg.type === 'start-ocr-region' ? { ok: true } : {}),
  });
  const btn = page.$('#ocr-region');
  assert.ok(btn, '#ocr-region button exists');
  assert.equal(btn.textContent.trim(), 'Read screen region (OCR)');
  assert.equal(btn.disabled, false);
  btn.click();
  await wait();
  assert.deepEqual(page.record.messages.filter((m) => m.type === 'start-ocr-region'), [{ type: 'start-ocr-region', tabId: 7 }]);
  assert.equal(page.record.closed, 1);

  const restricted = await openPage('popup.html', { tab: { id: 3, url: 'chrome://settings/' } });
  assert.equal(restricted.$('#ocr-region').disabled, true);
});

// --- Background service worker routing & context menus ---

test('background registers image and screen-region context menus and enforces OCR sender checks', async () => {
  const MODELS = readFileSync(new URL('../src/models.json', import.meta.url), 'utf8');
  const local = fakeArea({}, { name: 'local' });
  const fake = fakeChrome({ local });
  const menus = [];
  fake.chrome.contextMenus.create = (item) => menus.push(item);
  fake.chrome.tabs.query = async () => [{ id: 15, windowId: 1, url: 'https://example.com/' }];
  fake.chrome.tabs.captureVisibleTab = async () => 'data:image/png;base64,tabshot';
  fake.chrome.tabs.create = async () => ({ id: 99 });

  const prevChrome = globalThis.chrome;
  const prevLocation = globalThis.location;
  const prevFetch = globalThis.fetch;
  try {
    globalThis.chrome = fake.chrome;
    globalThis.location = fake.location;
    globalThis.fetch = async (url) => {
      if (url === fake.chrome.runtime.getURL('models.json')) return new Response(MODELS);
      throw new Error(`unexpected fetch: ${url}`);
    };
    await import(`../src/background.js?ocrTest=${Date.now()}`);

    // Trigger onInstalled to verify context menu registration
    for (const listener of fake.chrome.runtime.onInstalled.listeners) listener();
    assert.ok(menus.some((m) => m.id === 'read-image' && m.title === 'Read text in image' && m.contexts.includes('image')));
    assert.ok(menus.some((m) => m.id === 'read-screen-region' && m.contexts.includes('page')));

    // Content script cannot call start-ocr-region or ocr-page-image
    const messagesBefore = fake.runtimeMessages.length;
    const tabsBefore = fake.sentToTabs.length;
    assert.equal(await fake.send({ type: 'start-ocr-region', tabId: 15 }, fake.senders.tab(15)), null);
    assert.equal(await fake.send({ type: 'ocr-page-image', requestId: 'p1', dataUrl: 'data:image/png;base64,x' }, fake.senders.tab(15)), null);
    assert.equal(fake.runtimeMessages.length, messagesBefore, 'nothing forwarded to offscreen from a web tab');
    assert.equal(fake.sentToTabs.length, tabsBefore, 'content script cannot trigger OCR on a tab');

    // Reader page can call ocr-page-image -> forwarded to offscreen ocr-image
    const readerSender = { id: fake.chrome.runtime.id, url: fake.chrome.runtime.getURL('reader.html?pdf'), tab: { id: 22 } };
    await fake.send({ type: 'ocr-page-image', requestId: 'p2', dataUrl: 'data:image/png;base64,page1' }, readerSender);
    assert.equal(fake.runtimeMessages.at(-1).cmd, 'ocr-image');
    assert.equal(fake.runtimeMessages.at(-1).requestId, 'p2');

    // Top-frame tab WITHOUT a preceding OCR-action grant is rejected
    const tabSender = { id: fake.chrome.runtime.id, url: 'https://example.com/', tab: { id: 15, windowId: 1 }, frameId: 0 };
    const ungranted = await fake.send({
      type: 'ocr-capture-region',
      requestId: 'r0',
      rect: { left: 10, top: 20, width: 200, height: 100 },
      viewport: { width: 1000, height: 800 },
    }, tabSender);
    assert.match(ungranted.error, /popup or context menu/i);

    // Issue grant via popup start-ocr-region -> top-frame tab can call ocr-capture-region ONCE
    fake.chrome.tabs.get = async (id) => ({ id, windowId: 1, url: 'https://example.com/', index: 0, title: 'Example' });
    const popupSender = { id: fake.chrome.runtime.id, url: fake.chrome.runtime.getURL('popup.html') };
    await fake.send({ type: 'start-ocr-region', tabId: 15 }, popupSender);

    await fake.send({
      type: 'ocr-capture-region',
      requestId: 'r1',
      rect: { left: 10, top: 20, width: 200, height: 100 },
      viewport: { width: 1000, height: 800 },
    }, tabSender);
    assert.ok(fake.sentToTabs.some((t) => t.tabId === 15 && t.msg.type === 'ocr-captured' && t.msg.requestId === 'r1'));
    const offscreenMsg = fake.runtimeMessages.at(-1);
    assert.equal(offscreenMsg.cmd, 'ocr-image');
    assert.equal(offscreenMsg.dataUrl, 'data:image/png;base64,tabshot');
    assert.deepEqual(offscreenMsg.crop, { left: 10, top: 20, width: 200, height: 100 });

    // Replaying ocr-capture-region after single-use grant was consumed is rejected
    const replayed = await fake.send({
      type: 'ocr-capture-region',
      requestId: 'r1-replay',
      rect: { left: 10, top: 20, width: 200, height: 100 },
      viewport: { width: 1000, height: 800 },
    }, tabSender);
    assert.match(replayed.error, /popup or context menu/i);

    // Concurrent open-ocr-reader calls serialize keepReaderDoc so no orphan escapes eviction tracking
    const [rA, rB] = await Promise.all([
      fake.send({ type: 'open-ocr-reader', title: 'Doc A', blocks: [{ kind: 'p', text: 'Alpha OCR text.' }] }, tabSender),
      fake.send({ type: 'open-ocr-reader', title: 'Doc B', blocks: [{ kind: 'p', text: 'Beta OCR text.' }] }, tabSender),
    ]);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    const sessionAll = await fake.chrome.storage.session.get(null);
    const docKeys = Object.keys(sessionAll).filter((k) => k.startsWith('readerDoc:'));
    assert.equal(docKeys.length, 2);
    assert.equal(sessionAll.readerDocs.length, 2, 'both concurrent OCR reader docs are tracked in readerDocs index');

    // Subframe cannot call ocr-capture-region
    const subReply = await fake.send({
      type: 'ocr-capture-region',
      requestId: 'r-sub',
      rect: { left: 10, top: 20, width: 200, height: 100 },
      viewport: { width: 1000, height: 800 },
    }, { ...tabSender, frameId: 3 });
    assert.match(subReply.error, /Invalid/);

    // ocr-cancel forwards to offscreen
    await fake.send({ type: 'ocr-cancel', requestId: 'r1' }, tabSender);
    assert.equal(fake.runtimeMessages.at(-1).cmd, 'ocr-cancel');
    assert.equal(fake.runtimeMessages.at(-1).requestId, 'r1');
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.location = prevLocation;
    globalThis.fetch = prevFetch;
  }
});
