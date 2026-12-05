import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { wordSpans } from '../src/word-timing.js';

// The content script as it ships, on synthetic chat pages (no site is visited, no real chat): what it
// reads, hands to reader view and to an export, and how its marks follow a chat that draws itself again.
const bundle = (await build({ entryPoints: ['src/content.js'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome116' })).outputFiles[0].text;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (const end = Date.now() + 5000; !check();) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await wait(10);
  }
}

const SR_ONLY = '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}';
const FIRST = 'The copper bridge crosses the river.';
const LAST = 'Wild swans return to the valley.';
const DRAFT = 'This unfinished draft belongs in the editor.';
const FORBIDDEN = [DRAFT, 'Hidden transcript copy.', 'Fixture author', 'Fixture navigation.', 'ChatGPT said:'];

const SITES = {
  discord: {
    url: 'https://discord.com/channels/@me/123',
    chat: (rows) => `<ol data-list-id="chat-messages">${rows}</ol>`,
    row: (id, body) => `<li id="chat-messages-123-${id}"><h3>Fixture author</h3><div id="message-content-${id}">${body}</div></li>`,
  },
  chatgpt: {
    url: 'https://chatgpt.com/share/0000',
    chat: (rows) => `<ol aria-label="Conversation">${rows}</ol>`,
    row: (id, body) => `<li id="0000-${id}"><h4 data-message-attribution class="sr-only">ChatGPT said:</h4><div><div>${body}</div></div><div data-message-actions role="group"><button>Copy</button></div></li>`,
  },
  claude: {
    url: 'https://claude.ai/share/0000',
    chat: (rows) => `<div data-testid="transcript-list">${rows}</div>`,
    row: (id, body) => `<div data-message-id="${id}"><h2 class="sr-only">Hidden transcript copy.</h2><div data-testid="assistant-message"><div class="font-claude-response"><div class="standard-markdown">${body}</div></div></div></div>`,
  },
  gemini: {
    url: 'https://gemini.google.com/share/0000',
    chat: (rows) => `<share-viewer><div class="chat-history">${rows}</div></share-viewer>`,
    row: (id, body) => `<share-turn-viewer id="turn-${id}"><response-container><message-content id="r-${id}"><div class="markdown">${body}</div></message-content></response-container></share-turn-viewer>`,
  },
};

function chatPage(site, { rows = null, settings = { engine: 'openai', openai: { model: 'gpt-4o-mini-tts' }, highlightWords: true, autoScroll: false } } = {}) {
  const body = rows ?? (site.row('1', `<p data-first>The <b>copper bridge</b> crosses the river.</p>`) + site.row('2', `<p data-last>Wild <i>swans</i> return to the valley.</p>`));
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><style>${SR_ONLY}</style></head><body><main><div>Fixture navigation.</div>
    <div id="pane">${site.chat(body)}</div><div role="textbox" contenteditable="true">${DRAFT}</div></main></body></html>`, {
    url: site.url, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  const listeners = new Set();
  const messages = [];
  window.structuredClone = structuredClone;
  window.CSS = { highlights: new Map() };
  window.Highlight = class {
    constructor(...ranges) { this.ranges = ranges; }
    add(range) { if (!this.ranges.includes(range)) this.ranges.push(range); return this; }
    delete(range) { const at = this.ranges.indexOf(range); if (at >= 0) this.ranges.splice(at, 1); return at >= 0; }
  };
  window.Range.prototype.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 10, right: 200, width: 190, height: 20 });
  window.Range.prototype.getClientRects = () => [window.Range.prototype.getBoundingClientRect()];
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'cached') return { index: -1 };
        if (message.type === 'resume') return { resumed: true };
        return { ok: true };
      },
      connect: () => ({ onDisconnect: { addListener() {} } }),
    },
    storage: { local: { get: async () => ({ settings }), set: async () => {} }, onChanged: { addListener() {} } },
  };
  window.eval(bundle);
  const deliver = (message) => new Promise((resolve) => {
    for (const listener of listeners) listener(message, {}, resolve);
    setTimeout(resolve, 50);
  });
  const event = (value) => { for (const listener of listeners) listener({ type: 'tts-event', ...value }, {}, () => {}); };
  const control = (action, fields = {}) => { for (const listener of listeners) listener({ type: 'control', action, ...fields }, {}, () => {}); };
  const spoken = () => messages.filter((m) => m.type === 'speak');
  const mark = (name) => window.CSS.highlights.get(`ai-reader-${name}`)?.ranges[0] ?? null;
  const shown = (name) => mark(name)?.toString() ?? null;
  const states = () => messages.filter((m) => m.type === 'reader-state').map((m) => m.status);
  const info = () => window.document.getElementById('ai-reader-host')?.shadowRoot?.querySelector('.info .text')?.textContent ?? null;
  const $ = (selector) => window.document.querySelector(selector);
  return { dom, window, $, messages, deliver, event, control, spoken, mark, shown, states, info };
}

// A clip's word timings as the offscreen document sends them: a word every half second.
const timingsFor = (text) => ({ source: 'estimate', words: wordSpans(text, 'en').map((word, i) => ({ ...word, time: i * 0.5, endTime: i * 0.5 + 0.4 })) });
const plain = async (answer) => JSON.parse(JSON.stringify(await answer));

for (const [name, site] of Object.entries(SITES)) {
  test(`${name}: reading, reader view and an export take the messages only, never the draft, names or hidden labels`, async () => {
    const page = chatPage(site);
    try {
      const reader = await plain(page.deliver({ type: 'reader-text' }));
      assert.deepEqual(reader.blocks.map((b) => b.text), [FIRST, LAST], 'reader view');
      const exported = await plain(page.deliver({ type: 'reading-sentences' }));
      assert.deepEqual(exported.sentences.map((s) => s.text), [FIRST, LAST], 'an export');
      page.control('toggle');
      await until(() => page.spoken().length === 1, 'the first clip');
      const sent = page.spoken().flatMap((m) => [m.text, ...m.prefetch]).join(' ');
      assert.equal(sent, `${FIRST} ${LAST}`, 'what is spoken, and fetched ahead');
      for (const text of FORBIDDEN) assert.ok(!sent.includes(text), text);
    } finally {
      page.control('stop');
      page.dom.window.close();
    }
  });
}
