// Real-Chrome check that nothing in the toolbar popup moves once it's shown, and that each control
// it shows does something. For a web page, a PDF in Chrome's viewer, a reader view tab, a selection
// on the page, the tab that is reading and another tab while one reads, a voice Tellry has no access
// to, a cloud voice with no key, several saved servers, Tellry's service worker stopped, and keys
// locked behind a passphrase (a server's, and a cloud voice's with no access yet), it
// compares where every control is when the popup is first shown with where it is two seconds
// later, asks Chrome's Layout Instability API for any shift, and, over DevTools, lists the event
// listeners of every control that can be used (a <summary> opens its <details> by itself, and a
// submit button is handled by its form's submit listener). Each case
// also checks that what it's about is shown. Speech comes from a server on loopback; the keys are
// synthetic and locked, and nothing is asked of a paid service.
//
//   node build.mjs && node scripts/smoke-popup-layout.mjs [dist]
// CHROME_FOR_TESTING names the browser (see smoke-kit.mjs). Runs on Chrome 116 and a current Chrome.
import assert from 'node:assert/strict';
import { launchWithExtension, openSettings, startServer, tabIdOf, wait } from './smoke-kit.mjs';
import { makePdf } from '../test/pdf-fixture.js';

const html = (title, ps) => ({ body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${ps.map((p) => `<p>${p}</p>`).join('')}</main></body></html>` });
const server = await startServer({
  '/a.html': html('Harbour news', ['Boats left the harbour early.', 'The gulls stayed behind.', 'Evening came slowly.']),
  '/doc.pdf': { type: 'application/pdf', body: Buffer.from(makePdf([[[72, 700, 12, 'Field notes from a PDF.']]])) },
});
const chrome = await launchWithExtension(process.argv[2] || 'dist');
const problems = [];
try {
  console.log(chrome.version);
  const { browser, id } = chrome;
  const settings = await openSettings(browser, id, { engine: 'localServer', localServer: { baseUrl: `${server.origin}/v1`, apiKey: '', model: 'kokoro', voice: 'af_heart' } });

  // The popup on `tabId` (Chrome opens it on the active tab; here it's a page of its own, the same
  // document at the same width). Resolves to what moved after it was shown, the layout shifts, and
  // the controls with no listener of their own.
  async function popupOn(tabId) {
    const popup = await browser.newPage();
    popup.on('pageerror', (error) => problems.push(`popup: ${error.message}`));
    await popup.setViewport({ width: 420, height: 900 });
    await popup.evaluateOnNewDocument((tab) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active && info?.currentWindow ? [await chrome.tabs.get(tab)] : query(info));
      const describe = (n) => (n?.id ? `#${n.id}` : n?.nodeName ? `${n.nodeName.toLowerCase()}${typeof n.className === 'string' && n.className.trim() ? `.${n.className.trim().split(/\s+/).join('.')}` : ''}` : String(n));
      const rects = () => {
        const out = {};
        for (const el of document.querySelectorAll('button, input, select, summary, output, #read-actions, #page-tools, #queue, .setting-row, #now, #unlock, #notice, #server-field')) {
          const r = el.getBoundingClientRect();
          out[describe(el) + (el.dataset?.preset ? `[${el.dataset.preset}]` : '')] = r.width || r.height ? `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}` : 'none';
        }
        out.height = document.documentElement.scrollHeight;
        return out;
      };
      window.smoke = { rects, shifts: [] };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.smoke.shifts.push(`${e.value.toFixed(4)}: ${(e.sources || []).map((s) => `${describe(s.node)} ${Math.round(s.previousRect.y)} -> ${Math.round(s.currentRect.y)}`).join(', ')}`);
        }
      }).observe({ type: 'layout-shift', buffered: true });
      // As first shown: once popup.js takes aria-busy off it, or its first frame if it never had it.
      const take = () => Object.assign(window.smoke, { shown: rects(), shownAt: Math.round(performance.now()) });
      const first = () => {
        const main = document.querySelector('.popup');
        if (!main || !document.querySelector('#settings-link')) return requestAnimationFrame(first);
        window.smoke.paintAt = Math.round(performance.now());
        if (main.getAttribute('aria-busy') !== 'true') return take();
        new MutationObserver((_, observer) => {
          if (main.getAttribute('aria-busy') === 'true') return;
          observer.disconnect();
          take();
        }).observe(main, { attributes: true });
      };
      requestAnimationFrame(first);
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'load' });
    await wait(2000);
    const result = await popup.evaluate(() => ({ ...window.smoke, settled: window.smoke.rects() }));
    assert.ok(result.shown, 'the popup was shown');
    const absent = (v) => v === undefined || v === 'none';
    const moved = Object.keys({ ...result.shown, ...result.settled })
      .filter((k) => result.shown[k] !== result.settled[k] && !(absent(result.shown[k]) && absent(result.settled[k])))
      .map((k) => `${k}: ${result.shown[k]} -> ${result.settled[k]}`);

    // Every control that can be used, and the events it listens for itself.
    const cdp = await popup.createCDPSession();
    const { result: list } = await cdp.send('Runtime.evaluate', { expression: "[...document.querySelectorAll('button, input, select, summary')].filter((el) => el.getClientRects().length && !el.disabled)" });
    const { result: items } = await cdp.send('Runtime.getProperties', { objectId: list.objectId, ownProperties: true });
    const unbound = [];
    for (const item of items.filter((p) => /^\d+$/.test(p.name))) {
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: item.value.objectId });
      if (listeners.some((l) => ['click', 'input', 'change', 'keydown'].includes(l.type))) continue;
      // A submit button does its work through its form's submit handler.
      const { result: form } = await cdp.send('Runtime.callFunctionOn', {
        objectId: item.value.objectId, functionDeclaration: 'function () { return this.type === "submit" ? this.form : null; }',
      });
      if (form.objectId && (await cdp.send('DOMDebugger.getEventListeners', { objectId: form.objectId })).listeners.some((l) => l.type === 'submit')) continue;
      const { result: name } = await cdp.send('Runtime.callFunctionOn', {
        objectId: item.value.objectId, returnByValue: true,
        functionDeclaration: 'function () { return (this.id ? "#" + this.id : this.tagName.toLowerCase()) + " " + JSON.stringify((this.getAttribute("aria-label") || this.textContent || "").trim().slice(0, 40)); }',
      });
      unbound.push(name.value);
    }
    // What the popup shows once settled, for each case to check it's about what it says.
    const showing = await popup.evaluate(() => {
      const shown = (s) => !document.querySelector(s).hidden;
      return {
        now: shown('#now'), notice: shown('#notice') ? document.querySelector('#notice-text').textContent : null,
        selection: shown('#selection-note'), readPage: shown('#read-page'), servers: shown('#server-field'), unlock: shown('#unlock'),
        read: document.querySelector('#read').textContent.trim(),
      };
    });
    await popup.close();
    return { moved, shifts: result.shifts, unbound, paintAt: result.paintAt, shownAt: result.shownAt, showing };
  }
  async function check(label, tabId, expected = {}) {
    const { moved, shifts, unbound, paintAt, shownAt, showing } = await popupOn(tabId);
    for (const [key, value] of Object.entries(expected)) {
      if (value instanceof RegExp) assert.match(String(showing[key]), value, `${label}: ${key}`);
      else assert.equal(showing[key], value, `${label}: ${key}`);
    }
    assert.deepEqual(moved, [], `${label}: nothing moves once the popup is shown`);
    assert.deepEqual(shifts, [], `${label}: no layout shift`);
    assert.deepEqual(unbound.filter((name) => !name.startsWith('summary ')), [], `${label}: every control but a <summary> has a listener`);
    console.log(`PASS: ${label}: first frame at ${paintAt} ms, shown at ${shownAt} ms; nothing moved after; every control listens`);
  }
  const setVoice = (value) => settings.evaluate(async (change) => {
    const { settings: stored } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...stored, ...change } });
  }, value);

  const a = await browser.newPage();
  await a.goto(`${server.origin}/a.html`);
  const aTab = await tabIdOf(settings, `${server.origin}/a.html`);
  await check('a web page', aTab, { now: false, notice: null, selection: false, read: 'Read this page' });

  // A selection: a line about it, and a second button beside Start from…
  await a.evaluate(() => getSelection().selectAllChildren(document.querySelector('p')));
  await check('a selection on the page', aTab, { selection: true, readPage: true, read: /^Read selection/ });
  await a.evaluate(() => getSelection().removeAllRanges());

  const pdf = await browser.newPage();
  await pdf.goto(`${server.origin}/doc.pdf`).catch(() => {});
  await wait(1000);
  const pdfTab = await tabIdOf(settings, `${server.origin}/doc.pdf`);
  await check("a PDF in Chrome's viewer", pdfTab);

  const reader = await browser.newPage();
  await reader.goto(`chrome-extension://${id}/reader.html?pdf=${encodeURIComponent(`${server.origin}/doc.pdf`)}`);
  await reader.waitForFunction(() => document.querySelector('#reader-article')?.textContent.includes('Field notes'), { timeout: 20000 });
  await check('a reader view tab', await reader.evaluate(async () => (await chrome.tabs.getCurrent()).id));

  // While the web page reads, slowly: the Now reading bar sits above the popup's buttons.
  server.control.speechDelay = 4000;
  const asked = await settings.evaluate((tab) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: tab, mode: 'toggle' }), aTab);
  assert.ok(!asked?.error, JSON.stringify(asked));
  await wait(800);
  await check('the tab that is reading', aTab);
  await check('another tab, while one reads', pdfTab);
  await settings.evaluate((tab) => chrome.tabs.sendMessage(tab, { type: 'control', action: 'stop' }).catch(() => {}), aTab);
  await wait(500);

  // A voice that can't read yet: a banner above the buttons.
  const local = { engine: 'localServer', localServer: { baseUrl: `${server.origin}/v1`, apiKey: '', model: 'kokoro', voice: 'af_heart' } };
  await setVoice({ ...local, localServer: { ...local.localServer, baseUrl: 'http://192.168.0.1:9/v1' } });
  await check('a server Tellry has no access to', aTab, { notice: /^Tellry needs access to/ });
  await setVoice({ engine: 'openai' });
  await check('a cloud voice with no key', aTab, { notice: /needs an API key before it can read/ });

  // Several saved servers: the list of them, above the voice.
  const profile = (id, name) => ({ id, name, baseUrl: `${server.origin}/v1`, apiKey: '', model: 'kokoro', voice: 'af_heart' });
  await setVoice({ ...local, localServerProfiles: [profile('default', 'Home'), profile('office', 'Office')], activeLocalProfile: 'default' });
  await check('several saved servers', aTab, { servers: true, notice: null });

  // Tellry's service worker stopped, as Chrome stops it when idle: it starts again as the popup asks it.
  const worker = await browser.target().createCDPSession();
  const { targetInfos } = await worker.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${id}/background.js`);
  if (sw) await worker.send('Target.closeTarget', { targetId: sw.targetId }).catch(() => {});
  await wait(500);
  const stopped = !(await worker.send('Target.getTargets')).targetInfos.some((t) => t.type === 'service_worker' && t.url === `chrome-extension://${id}/background.js`);
  await check(`the service worker ${stopped ? 'stopped' : 'running (Chrome kept it)'}`, aTab, { servers: true });

  // Keys locked behind a passphrase: the popup offers to unlock, in place. The keys are synthetic
  // and, locked, can't be sent anywhere.
  const keys = await browser.newPage();
  await keys.goto(`chrome-extension://${id}/options.html#keys`);
  await keys.waitForFunction(() => !!document.querySelector('#key-storage').dataset.mode && !!document.querySelector('.card[aria-checked="true"]'));
  for (const [field, key] of [['#openai-key', 'sk-synthetic-popup-layout-0000'], ['#local-key', 'synthetic-server-key-0000']]) {
    await keys.$eval(field, (el, value) => {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, key);
  }
  await wait(500);
  await keys.$eval('input[name="key-mode"][value="passphrase"]', (el) => el.click());
  await keys.type('#key-new', 'synthetic passphrase 4444');
  await keys.type('#key-confirm', 'synthetic passphrase 4444');
  await keys.$eval('#key-setup-save', (el) => el.click());
  await keys.waitForFunction(() => document.querySelector('#key-storage').dataset.mode === 'passphrase' && document.querySelector('#key-setup').hidden, { timeout: 20000 });
  await keys.click('#key-lock-now');
  await keys.waitForFunction(() => document.querySelector('#key-lock').dataset.locked === 'true', { timeout: 10000 });
  await keys.close();
  await check("a server whose key is locked", aTab, { unlock: true, notice: null, servers: true });
  // Two things to do at once: unlock, and give Tellry access to the service.
  await setVoice({ engine: 'openai' });
  await check("a cloud voice whose key is locked, with no access yet", aTab, { unlock: true, notice: /^Tellry needs access to OpenAI/ });

  assert.deepEqual(problems, []);
  console.log(`Popup layout smoke passed on ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
}
