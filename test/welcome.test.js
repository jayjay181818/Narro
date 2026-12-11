import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { initWelcome } from '../src/welcome.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Welcome onboarding: selects engine, saves setting, previews voice, and opens surfaces', async () => {
  const dom = new JSDOM(read('src/welcome.html'));
  const doc = dom.window.document;
  let stored = structuredClone(DEFAULT_SETTINGS);
  const createdTabs = [];
  const sent = [];
  let openedPanelWindow = null;
  const listeners = new Set();

  const fakeChrome = {
    runtime: {
      getManifest: () => ({ version: '2.2.0' }),
      getURL: (p) => `chrome-extension://test/${p}`,
      sendMessage: async (msg) => {
        sent.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    },
    tabs: {
      create: async (opts) => { createdTabs.push(opts); },
    },
    windows: {
      getCurrent: (cb) => cb({ id: 7 }),
    },
    sidePanel: {
      open: async ({ windowId }) => { openedPanelWindow = windowId; },
    },
  };

  const controller = initWelcome(doc, {
    chrome: fakeChrome,
    getSettings: async () => structuredClone(stored),
    updateSettings: async (change) => {
      assert.equal(typeof change, 'function', 'updateSettings takes a mutator callback');
      const next = structuredClone(stored);
      change(next);
      stored = next;
    },
  });

  await settle();
  assert.equal(doc.querySelector('#welcome-version').textContent, 'Tellry 2.2.0');

  // Switch to Kokoro and verify updateSettings was called.
  const kokoro = doc.querySelector('input[name="welcome-engine"][value="kokoro"]');
  kokoro.checked = true;
  kokoro.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.equal(stored.engine, 'kokoro');
  assert.match(doc.querySelector('#welcome-status').textContent, /Kokoro selected/);

  // Trigger voice preview and verify preview-ended resets the button.
  const previewBtn = doc.querySelector('#welcome-preview');
  previewBtn.click();
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'preview');
  assert.equal(sent[0].target.engine, 'kokoro');
  assert.equal(previewBtn.textContent, 'Stop preview');
  for (const fn of listeners) fn({ target: 'pages', type: 'preview-ended' });
  assert.equal(previewBtn.textContent, 'Hear a quick preview');

  // Selecting cloud disables direct preview without overwriting engine.
  const cloud = doc.querySelector('input[name="welcome-engine"][value="cloud"]');
  cloud.checked = true;
  cloud.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.equal(stored.engine, 'kokoro');
  assert.equal(previewBtn.disabled, true);

  // Action buttons open Settings, Reader, Shortcuts, and Side Panel (synchronously on click).
  let openCallsOnClick = 0;
  let getCurrentCallsOnClick = 0;
  fakeChrome.windows.getCurrent = () => { getCurrentCallsOnClick++; };
  fakeChrome.sidePanel.open = async ({ windowId }) => { openCallsOnClick++; openedPanelWindow = windowId; };
  doc.querySelector('#welcome-open-settings').click();
  doc.querySelector('#welcome-open-reader').click();
  doc.querySelector('#welcome-open-shortcuts').click();
  doc.querySelector('#welcome-open-sidepanel').click();
  assert.equal(openCallsOnClick, 1, 'sidePanel.open runs synchronously in click handler to preserve user gesture');
  assert.equal(getCurrentCallsOnClick, 0, 'uses cached windowId instead of async getCurrent callback');
  await settle();
  assert.deepEqual(createdTabs.map((t) => t.url), [
    'chrome-extension://test/options.html#voices',
    'chrome-extension://test/reader.html?open',
    'chrome-extension://test/options.html#shortcuts',
  ]);
  assert.equal(openedPanelWindow, 7);

  // Side panel failure surfaces visibly instead of failing silently.
  fakeChrome.sidePanel.open = async () => { throw new Error('User gesture required'); };
  doc.querySelector('#welcome-open-sidepanel').click();
  await settle();
  assert.match(doc.querySelector('#welcome-status').textContent, /User gesture required/);
  assert.equal(doc.querySelector('#welcome-status').classList.contains('error'), true);

  controller.destroy();
  assert.equal(listeners.size, 0);
});

test('Settings page exposes voice preview switches and quick-start guide link', () => {
  const html = read('src/options.html');
  assert.match(html, /id="voice-previews"/);
  assert.match(html, /data-key="previews\.autoFree"/);
  assert.match(html, /data-key="previews\.autoPaid"/);
  assert.match(html, /data-key="previews\.autoUnknown"/);
  assert.match(html, /href="welcome\.html"/);
});

test('Shared stylesheets provide WCAG focus contrast and forced-colors rules', () => {
  for (const file of ['src/ui.css', 'src/options.css', 'src/voice-picker.css', 'src/popup.css', 'src/reader.css', 'src/welcome.css']) {
    const css = read(file);
    assert.match(css, /@media \(forced-colors: active\)/, `${file} should include forced-colors rules`);
  }
  const ui = read('src/ui.css');
  assert.match(ui, /:focus-visible \{ outline: 2px solid var\(--green-text\);/);
  const player = read('src/player.js');
  assert.match(player, /@media \(max-width: 390px\)/, 'player should wrap cleanly on 320px viewports');
  assert.match(player, /\.sleep\.active \{ border: 2px solid Highlight;/, 'sleep pill should have forced-colors styling');
});
