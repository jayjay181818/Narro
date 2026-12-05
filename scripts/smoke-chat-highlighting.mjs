// Run from the repository root: node scripts/smoke-chat-highlighting.mjs [dist]
// All four site documents are synthetic and are supplied by request interception.
// The extension runs in a fresh Chrome profile. Only the loopback speech server is reachable.
import assert from 'node:assert/strict';
import { launchWithExtension, openSettings, startServer, tabIdOf, until } from './smoke-kit.mjs';

const sites = [
  {
    name: 'Discord', url: 'https://discord.com/channels/@me/123456789012345678',
    chat: (rows) => `<ol data-list-id="chat-messages" aria-label="Messages">${rows}</ol>`,
    row: (id, body) => `<li id="chat-messages-123456789012345678-${id}"><h3>Fixture author</h3><div id="message-content-${id}">${body}</div></li>`,
  },
  {
    name: 'ChatGPT', url: 'https://chatgpt.com/share/00000000-0000-4000-8000-000000000001',
    chat: (rows) => `<ol aria-label="Conversation">${rows}</ol>`,
    row: (id, body) => `<li id="00000000-0000-4000-8000-${id}"><h4 data-message-attribution class="sr-only">ChatGPT said:</h4><div><div>${body}</div></div><div data-message-actions role="group"><button>Copy</button></div></li>`,
  },
  {
    name: 'Claude', url: 'https://claude.ai/share/00000000-0000-4000-8000-000000000001',
    chat: (rows) => `<div data-testid="transcript-list">${rows}</div>`,
    row: (id, body) => `<div data-message-id="${id}"><h2 class="sr-only">Hidden transcript copy.</h2><div data-testid="assistant-message"><div class="font-claude-response"><div class="standard-markdown">${body}</div></div></div></div>`,
  },
  {
    name: 'Gemini', url: 'https://gemini.google.com/share/000000000001',
    chat: (rows) => `<share-viewer><div class="chat-history">${rows}</div></share-viewer>`,
    row: (id, body) => `<share-turn-viewer id="turn-${id}"><response-container><message-content id="r-${id}"><div class="markdown">${body}</div></message-content></response-container></share-turn-viewer>`,
  },
];
const first = 'The copper bridge crosses the river.';
const last = 'Wild swans return to the valley.';
const draft = 'This unfinished draft belongs in the editor.';
const forbidden = [draft, 'Hidden transcript copy.', 'Fixture author', 'Fixture navigation.', 'ChatGPT said:'];

function documentFor(site) {
  const rows = site.row('100000000001', '<p data-first>The <b>copper bridge</b> crosses the river.</p>') +
    site.row('100000000002', '<p data-last>Wild <i>swans</i> return to the valley.</p>');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Reading fixture</title>
    <style>body{margin:0;padding:24px;font:20px/1.5 sans-serif}#pane{height:180px;overflow-y:auto;overflow-anchor:none}
    p[data-last]{margin-top:700px}.sr-only{position:absolute;height:1px;width:1px;overflow:hidden;clip:rect(0,0,0,0)}
    ol{list-style:none;margin:0;padding:0}</style><main><div>Fixture navigation.</div>
    <div id="pane">${site.chat(rows)}</div><div role="textbox" contenteditable="true">${draft}</div></main></html>`;
}

const server = await startServer();
let chrome;
try {
  const hosts = ['http://127.0.0.1/*', ...sites.map((site) => new URL(site.url).origin + '/*')];
  chrome = await launchWithExtension(process.argv[2] || 'dist', { hosts });
  const settings = await openSettings(chrome.browser, chrome.id, {
    engine: 'localServer', highlightWords: true, autoScroll: true,
    localServer: { baseUrl: server.origin + '/v1', model: 'kokoro', voice: 'af_heart' },
  });
  console.log(chrome.version);
  const failures = [];
  for (const site of sites) {
    const page = await chrome.browser.newPage();
    try {
      await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        if (r.url() === site.url && r.isNavigationRequest()) {
          void r.respond({ contentType: 'text/html', body: documentFor(site) });
        } else {
          void r.abort();
        }
      });
      await page.goto(site.url);
      const tab = await tabIdOf(settings, site.url);
      const message = (msg) => settings.evaluate((t, m) => chrome.tabs.sendMessage(t, m), tab, msg);
      const control = (action, fields = {}) => message({ type: 'control', action, ...fields });
      const start = () => settings.evaluate((t) => chrome.runtime.sendMessage({ type: 'start-reading', tabId: t, mode: 'toggle' }), tab);
      const marks = () => page.evaluate(() => {
        const range = (name) => CSS.highlights.get('ai-reader-' + name)?.values().next().value;
        const s = range('sentence'), w = range('word'), pane = document.querySelector('#pane');
        const rect = s?.getBoundingClientRect(), clip = pane.getBoundingClientRect();
        return { text: s?.toString(), word: w?.toString(), inFirst: !!w && document.querySelector('[data-first]').contains(w.startContainer),
          visible: rect?.height > 0 && rect.bottom > clip.top && rect.top < clip.bottom, scroll: pane.scrollTop };
      });
      const readerState = () => settings.evaluate(async () => (await chrome.storage.session.get('readerState')).readerState);
      const speechStart = server.speech.length;
      assert.deepEqual(await start(), { ok: true });
      await until(async () => (await marks()).word, 'word highlight');
      await control('pause');
      const list = await message({ type: 'reading-sentences' });
      assert.deepEqual(list.sentences.map((s) => s.text), [first, last], 'page and export reading list');
      const reader = await message({ type: 'reader-text' });
      const prose = reader.blocks.map((b) => b.text).join(' ');
      assert.ok(prose.includes(first) && prose.includes(last), 'reader view contains both messages');
      for (const text of forbidden) assert.ok(!prose.includes(text), 'reader view includes UI or draft text');
      await page.evaluate(() => { const p = document.querySelector('[data-first]'); p.replaceWith(p.cloneNode(true)); });
      await until(async () => { const m = await marks(); return m.text === first && m.word && m.inFirst; }, 'paused highlights to follow the replacement');
      const currentWord = (await marks()).word;
      await page.evaluate(() => {
        const node = CSS.highlights.get('ai-reader-word').values().next().value.startContainer;
        node.replaceWith(node.cloneNode(true));
      });
      await until(async () => {
        const m = await marks();
        return m.text === first && m.word === currentWord && m.inFirst;
      }, 'page reading to restore a word when only its text node is replaced', { timeout: 3000 });
      await page.evaluate(() => {
        const pane = document.querySelector('#pane');
        const oldTop = pane.scrollTop;
        // Chat apps can restore their own position on the first scroll event after a redraw.
        pane.addEventListener('scroll', () => {
          pane.scrollTo({ top: oldTop, behavior: 'instant' });
          pane.dataset.restored = 'true';
        }, { once: true });
      });
      await control('seek-paragraph', { paragraphIndex: 1 });
      await until(async () => {
        const m = await marks();
        return m.text === last && m.scroll > 0 && m.visible && await page.$eval('#pane', (p) => p.dataset.restored === 'true');
      }, 'keep the selected paragraph visible after the message pane restores its scroll');
      await until(async () => (await readerState())?.status === 'playing', 'second message playing');
      await page.evaluate(() => { document.querySelector('[data-last]').textContent = 'A different message replaced this one.'; });
      await until(async () => (await readerState())?.status === 'paused', 'pause on changed message');
      const submitted = server.speech.slice(speechStart).join(' ');
      for (const text of forbidden) assert.ok(!submitted.includes(text), 'unexpected text submitted to the speech server');
      assert.ok(!submitted.includes('A different message'), 'replaced text was submitted');
      await control('stop');

      // Read only the end of the bold text and the start of the following text node.
      // Chat renderers may replace either node without changing the message.
      await page.evaluate(() => {
        const p = document.querySelector('[data-first]');
        const range = new Range();
        range.setStart(p.querySelector('b').firstChild, 'copper '.length);
        range.setEnd(p.lastChild, ' crosses'.length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await control('selection');
      await until(async () => {
        const m = await marks();
        return m.text === 'bridge crosses' && m.inFirst && m.word;
      }, 'read the exact selection across formatting');
      await control('pause');
      const paused = await marks();
      const requests = server.speech.length;
      await page.evaluate(() => {
        const b = document.querySelector('[data-first] b');
        b.firstChild.replaceWith(b.firstChild.cloneNode());
      });
      await until(async () => {
        const m = await marks();
        return m.text === paused.text && m.word === paused.word && m.inFirst;
      }, 'selected sentence and word to follow an identical text-node replacement', { timeout: 3000 });
      assert.equal((await readerState())?.status, 'paused');
      assert.equal(server.speech.length, requests, 'a redraw resubmitted speech');
      await control('stop');
      console.log(site.name + ': passed');
    } catch (error) {
      failures.push(site.name + ': ' + error.message);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  try { await chrome?.close(); } finally { await server.close(); }
}
