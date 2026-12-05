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

const OPENAI = { engine: 'openai', openai: { model: 'gpt-4o-mini-tts' }, highlightWords: true, autoScroll: false };

function chatPage(site, { rows = null, settings = OPENAI, url = site.url, main = null } = {}) {
  const body = rows ?? (site.row('1', `<p data-first>The <b>copper bridge</b> crosses the river.</p>`) + site.row('2', `<p data-last>Wild <i>swans</i> return to the valley.</p>`));
  main ??= `<div>Fixture navigation.</div><div id="pane">${site.chat(body)}</div><div role="textbox" contenteditable="true">${DRAFT}</div>`;
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><style>${SR_ONLY}</style></head><body><main>${main}</main></body></html>`, {
    url, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  // The player's shadow root opened, to read its status line; the page's watchers counted.
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) { return attachShadow.call(this, { ...options, mode: 'open' }); };
  const watching = { made: 0, active: 0 };
  window.MutationObserver = class extends window.MutationObserver {
    observe(...args) { watching.made += 1; watching.active += 1; return super.observe(...args); }
    disconnect() { watching.active -= 1; return super.disconnect(); }
  };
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
  const status = () => states().at(-1);
  return { dom, window, $, messages, deliver, event, control, spoken, mark, shown, states, status, info, watching };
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

// --- A chat drawing its text again ----------------------------------------------------------------

// Starts reading and plays the first clip up to its second word ("copper").
async function readToSecondWord(page) {
  page.control('toggle');
  await until(() => page.spoken().length === 1, 'the first clip');
  const speak = page.spoken()[0];
  page.event({ event: 'started', seq: speak.seq });
  page.event({ event: 'words', seq: speak.seq, ...timingsFor(speak.text) });
  page.event({ event: 'progress', seq: speak.seq, time: 0.6, duration: 3 });
  assert.equal(page.shown('word'), 'copper');
  return speak;
}

const inside = (range, el) => !!range && el.contains(range.startContainer) && el.contains(range.endContainer);

for (const [name, site] of Object.entries(SITES)) {
  test(`${name}: marks follow a message drawn again, even paused; changed text pauses the reading, and Play reads the page as it is now`, async () => {
    const page = chatPage(site);
    try {
      await readToSecondWord(page);
      page.control('pause');
      await until(() => page.status() === 'paused', 'paused');

      // Drawn again with the same text, while paused (nothing reports progress meanwhile).
      const old = page.$('[data-first]');
      old.replaceWith(old.cloneNode(true));
      await until(() => inside(page.mark('word'), page.$('[data-first]')), 'the word marked in the new paragraph');
      assert.equal(page.shown('sentence'), FIRST);
      assert.ok(inside(page.mark('sentence'), page.$('[data-first]')));
      assert.equal(page.shown('word'), 'copper');
      assert.equal(page.spoken().length, 1, 'nothing read again');

      // On to the second message; its text is then replaced while it's read.
      page.control('seek-paragraph', { paragraphIndex: 1 });
      await until(() => page.spoken().length === 2, 'the second clip');
      const second = page.spoken()[1];
      assert.equal(second.text, LAST);
      page.event({ event: 'started', seq: second.seq });
      await until(() => page.status() === 'playing', 'playing');
      page.$('[data-last]').textContent = 'A different message replaced this one.';
      await until(() => page.status() === 'paused', 'paused on the changed message');
      assert.ok(page.messages.some((m) => m.type === 'pause'), 'the voice paused');
      await until(() => /changed/.test(page.info() ?? ''), 'the status line saying why');
      assert.equal(page.shown('sentence'), null, 'no mark on text that is not what was read');
      // The rest of the old clip's reports change nothing.
      page.event({ event: 'ended', seq: second.seq });
      await wait(50);
      assert.equal(page.spoken().length, 2, 'the replaced text is not read on its own');

      page.control('toggle');
      await until(() => page.spoken().length === 3, 'reading on after Play');
      assert.equal(page.spoken()[2].text, 'A different message replaced this one.', 'from the page as it is now, where it changed');
      for (const text of FORBIDDEN) assert.ok(!page.spoken().some((m) => m.text.includes(text)), text);
    } finally {
      page.control('stop');
      page.dom.window.close();
    }
  });
}

for (const [name, site] of Object.entries(SITES)) {
  test(`${name}: only the word's own text node drawn again, playing or paused: the word is marked on the new node; nothing is read again`, async () => {
    const page = chatPage(site);
    try {
      const speak = await readToSecondWord(page); // "copper", in <b>
      const b = page.$('[data-first] b');
      b.firstChild.replaceWith(page.window.document.createTextNode(b.firstChild.data));
      await until(() => page.mark('word')?.startContainer === b.firstChild, 'the word on the new node while playing');
      assert.equal(page.shown('word'), 'copper');
      assert.equal(page.shown('sentence'), FIRST);
      assert.equal(page.status(), 'playing');

      page.control('pause');
      await until(() => page.status() === 'paused', 'paused');
      b.firstChild.replaceWith(page.window.document.createTextNode(b.firstChild.data));
      await until(() => page.mark('word')?.startContainer === b.firstChild, 'the word on the new node while paused');
      assert.equal(page.shown('word'), 'copper');
      assert.equal(page.shown('sentence'), FIRST);
      assert.equal(page.status(), 'paused');

      page.control('toggle');
      await until(() => page.messages.some((m) => m.type === 'resume'), 'resumed');
      page.event({ event: 'started', seq: speak.seq });
      page.event({ event: 'progress', seq: speak.seq, time: 1.1, duration: 3 });
      assert.equal(page.shown('word'), 'bridge');
      assert.equal(page.mark('word').startContainer, b.firstChild);
      assert.equal(page.spoken().length, 1, 'nothing read again');
    } finally {
      page.control('stop');
      page.dom.window.close();
    }
  });
}

test('a word drawn again with different text in the middle of the sentence being read pauses the reading', async () => {
  const page = chatPage(SITES.chatgpt);
  try {
    await readToSecondWord(page);
    const b = page.$('[data-first] b');
    b.firstChild.replaceWith(page.window.document.createTextNode('steel bridge'));
    await until(() => page.status() === 'paused', 'paused');
    assert.equal(page.shown('sentence'), null);
    assert.equal(page.shown('word'), null);
    await until(() => /changed/.test(page.info() ?? ''), 'the status line saying why');
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('adding words between intact text nodes pauses instead of speaking the old sentence', async () => {
  const page = chatPage(SITES.chatgpt);
  try {
    await readToSecondWord(page);
    page.$('[data-first] b').before('newly painted ');
    await until(() => page.status() === 'paused', 'pause on inserted words');
    assert.equal(page.shown('sentence'), null);
    assert.equal(page.spoken().length, 1);
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('on an ordinary page, only the word’s own text node drawn again: the next report from the voice marks it on the new node', async () => {
  const article = chatPage(SITES.discord, { url: 'https://example.com/story', main: '<p data-first>The <b>copper bridge</b> crosses the river.</p><p>Wild swans return to the valley.</p>' });
  try {
    const speak = await readToSecondWord(article);
    const b = article.$('[data-first] b');
    b.firstChild.replaceWith(article.window.document.createTextNode(b.firstChild.data));
    article.event({ event: 'progress', seq: speak.seq, time: 0.7, duration: 3 });
    await until(() => article.mark('word')?.startContainer === b.firstChild, 'the word on the new node');
    assert.equal(article.shown('word'), 'copper');
    assert.equal(article.shown('sentence'), FIRST);
    assert.equal(article.status(), 'playing');
    assert.equal(article.watching.made, 0, 'no watcher while it plays');
  } finally {
    article.control('stop');
    article.dom.window.close();
  }
});

test('drawn again while playing, the marks move to the new text and the voice reads on undisturbed', async () => {
  const page = chatPage(SITES.discord);
  try {
    const speak = await readToSecondWord(page);
    const old = page.$('[data-first]');
    old.replaceWith(old.cloneNode(true));
    await until(() => inside(page.mark('sentence'), page.$('[data-first]')), 'the sentence marked anew');
    page.event({ event: 'progress', seq: speak.seq, time: 1.1, duration: 3 });
    assert.equal(page.shown('word'), 'bridge');
    assert.ok(inside(page.mark('word'), page.$('[data-first]')));
    assert.equal(page.status(), 'playing');
    assert.equal(page.spoken().length, 1);
    assert.ok(!page.messages.some((m) => m.type === 'pause'));
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('a message taken off the page while read pauses the reading, and the queue hears it; asked to read on, it reads the page as it now is', async () => {
  const page = chatPage(SITES.discord);
  try {
    await readToSecondWord(page);
    page.$('#chat-messages-123-1').remove(); // scrolled far away (the chat keeps only the messages near the view), or deleted
    await until(() => page.status() === 'paused', 'paused');
    assert.ok(page.messages.some((m) => m.type === 'pause'), 'the voice paused');
    assert.ok(!page.messages.some((m) => m.type === 'reader-finished'), 'the queue waits on this page');
    assert.equal(page.shown('sentence'), null);
    assert.equal(page.shown('word'), null);
    await until(() => /no longer on the page/.test(page.info() ?? ''), 'the status line saying why');
    // The reading queue asks it to read on: from what the page shows now.
    page.control('start');
    await until(() => page.spoken().length === 2, 'reading on');
    assert.equal(page.spoken()[1].text, LAST);
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('a message taken off the page and drawn again a moment later is read on, without pausing or repeating', async () => {
  const page = chatPage(SITES.discord);
  try {
    await readToSecondWord(page);
    const row = page.$('#chat-messages-123-1');
    const parent = row.parentElement;
    row.remove(); // some redraws take the message away before drawing it again
    await wait(300);
    parent.prepend(row.cloneNode(true));
    await until(() => inside(page.mark('sentence'), page.$('[data-first]')), 'the marks back on the message');
    await until(() => inside(page.mark('word'), page.$('[data-first]')), 'the word too (the voice has gone on meanwhile)');
    await wait(700); // past the time it's given to come back
    assert.equal(page.status(), 'playing');
    assert.ok(!page.messages.some((m) => m.type === 'pause'));
    assert.equal(page.spoken().length, 1);
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('with the view following the text: reading starts at the first sentence the chat pane shows, without moving; the pane follows a tall sentence’s words, except just after the reader scrolls, and never for marks put back', async () => {
  const page = chatPage(SITES.claude, { settings: { ...OPENAI, autoScroll: true } });
  const { window } = page;
  try {
    // The chat pane: 200px tall at 100px from the top, its text scrolled so the first message is above it.
    const pane = page.$('#pane');
    pane.style.overflowY = 'auto';
    const scrolls = [];
    let top = 0;
    Object.defineProperties(pane, {
      scrollHeight: { value: 3000 }, clientHeight: { value: 200 },
      scrollTop: { get: () => top, set: (v) => { top = v; } },
    });
    pane.getBoundingClientRect = () => ({ top: 100, bottom: 300, left: 0, right: 600, width: 600, height: 200 });
    pane.scrollTo = ({ top: to, behavior }) => { scrolls.push({ to, behavior }); top = to; };
    window.scrollTo = (options) => scrolls.push({ page: options });
    const rect = (t, h = 20) => ({ top: t, bottom: t + h, left: 10, right: 300, width: 290, height: h });
    // The second message is a tall one: its first line in the pane, its later words below it.
    const where = { [FIRST]: rect(20), [LAST]: rect(150, 1000), Wild: rect(150), swans: rect(400), return: rect(400) };
    window.Range.prototype.getBoundingClientRect = function () { return where[this.toString()] ?? rect(150); };
    window.Range.prototype.getClientRects = function () { return [this.toString() === LAST ? rect(150) : this.getBoundingClientRect()]; };

    page.control('toggle');
    await until(() => page.spoken().length === 1, 'the first clip');
    const speak = page.spoken()[0];
    assert.equal(speak.text, LAST, 'the first sentence the pane shows');
    page.event({ event: 'started', seq: speak.seq });
    page.event({ event: 'words', seq: speak.seq, ...timingsFor(speak.text) });
    page.event({ event: 'progress', seq: speak.seq, time: 0.1, duration: 3 });
    assert.equal(page.shown('word'), 'Wild');
    assert.deepEqual(scrolls, [], 'nothing moves where reading starts in view');

    page.event({ event: 'progress', seq: speak.seq, time: 0.6, duration: 3 });
    assert.equal(page.shown('word'), 'swans');
    assert.equal(scrolls.length, 1, 'the word below the pane’s band brings the pane along');
    assert.ok(!('page' in scrolls[0]), 'the pane scrolls, not the page');
    assert.equal(scrolls[0].behavior, 'smooth');

    // Drawn again: the marks are put back where they are, and nothing moves for it.
    const old = page.$('[data-last]');
    old.replaceWith(old.cloneNode(true));
    await until(() => inside(page.mark('word'), page.$('[data-last]')), 'the word marked anew');
    assert.equal(scrolls.length, 1);

    // The reader scrolls: the view doesn't follow the words for a moment.
    window.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 100 }));
    page.event({ event: 'progress', seq: speak.seq, time: 1.1, duration: 3 });
    assert.equal(page.shown('word'), 'return');
    assert.equal(scrolls.length, 1);
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('a message drawn again with its sentence twice, so it can’t be told which is being read, pauses the reading; Play reads on', async () => {
  const page = chatPage(SITES.claude);
  try {
    await readToSecondWord(page);
    page.$('[data-first]').insertAdjacentHTML('afterend', `<p>${FIRST}</p>`);
    page.$('[data-first]').replaceWith(page.$('[data-first]').cloneNode(true));
    await until(() => page.status() === 'paused', 'paused');
    assert.ok(!page.messages.some((m) => m.type === 'reader-finished'));
    assert.equal(page.shown('sentence'), null, 'neither copy is marked');
    page.control('toggle');
    await until(() => page.spoken().length === 2, 'reading on after Play');
    for (const text of FORBIDDEN) assert.ok(!page.spoken().some((m) => m.text.includes(text)), text);
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

const textNodes = (el) => {
  const walker = el.ownerDocument.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
};
// Every text node in `el` replaced by a new one with the same text, as a chat app's redraw does.
const redrawText = (el) => { for (const node of textNodes(el)) node.replaceWith(el.ownerDocument.createTextNode(node.data)); };

for (const [name, site] of Object.entries(SITES)) {
  test(`${name}: a selection read in a message keeps its marks, cut where it was, through a redraw while paused, and reads on without repeating`, async () => {
    const rows = site.row('1', '<p data-sel>It is late. The <b>copper bridge</b> crosses the river. It is <i>old</i> and grey.</p>') + site.row('2', `<p>${LAST}</p>`);
    const page = chatPage(site, { rows });
    try {
      const p = page.$('[data-sel]');
      const selection = page.window.document.createRange();
      selection.setStart(p.querySelector('b').firstChild, 0); // from "copper", across nodes,
      selection.setEnd(p.querySelector('i').firstChild, 3); // to "old"
      page.window.getSelection().removeAllRanges();
      page.window.getSelection().addRange(selection);
      page.control('selection');
      await until(() => page.spoken().length === 1, 'the selection read');
      let speak = page.spoken()[0];
      assert.deepEqual([speak.text, ...speak.prefetch], ['copper bridge crosses the river.', 'It is old']);
      page.event({ event: 'started', seq: speak.seq });
      page.event({ event: 'words', seq: speak.seq, ...timingsFor(speak.text) });
      page.event({ event: 'progress', seq: speak.seq, time: 0.6, duration: 3 });
      assert.equal(page.shown('word'), 'bridge');
      page.control('pause');
      await until(() => page.status() === 'paused', 'paused');

      redrawText(p);
      const [b, i] = [p.querySelector('b').firstChild, p.querySelector('i').firstChild];
      await until(() => page.mark('word')?.startContainer === b, 'the word marked on the new text');
      assert.equal(page.shown('word'), 'bridge');
      assert.equal(page.shown('sentence'), 'copper bridge crosses the river.');
      assert.equal(page.mark('sentence').startContainer, b, 'the sentence starts where the selection did');
      assert.equal(page.mark('sentence').startOffset, 0);
      assert.equal(page.status(), 'paused', 'still paused');

      // Read on: the voice carries on where it was; nothing is asked for again.
      page.control('toggle');
      await until(() => page.messages.some((m) => m.type === 'resume'), 'resumed');
      page.event({ event: 'started', seq: speak.seq });
      page.event({ event: 'progress', seq: speak.seq, time: 1.1, duration: 3 });
      assert.equal(page.shown('word'), 'crosses');
      assert.equal(page.mark('word').startContainer, p.childNodes[2]);
      assert.equal(page.spoken().length, 1, 'nothing read again');
      page.event({ event: 'ended', seq: speak.seq });
      await until(() => page.spoken().length === 2, 'the rest of the selection');
      speak = page.spoken()[1];
      assert.equal(speak.text, 'It is old');
      page.event({ event: 'started', seq: speak.seq });
      assert.equal(page.shown('sentence'), 'It is old');
      assert.equal(page.mark('sentence').endContainer, i, 'it ends where the selection did');
      assert.equal(page.mark('sentence').endOffset, 3);
      page.event({ event: 'ended', seq: speak.seq });
      await until(() => page.info() === 'Finished', 'the end of the selection');
      assert.deepEqual(page.spoken().map((m) => m.text), ['copper bridge crosses the river.', 'It is old']);
      assert.ok(page.messages.some((m) => m.type === 'reader-finished' && m.selection));
    } finally {
      page.control('stop');
      page.dom.window.close();
    }
  });
}

test('a chat that goes on while it is read is read on as it now is, never twice; a last unfinished line waits until it stops changing', async () => {
  const site = SITES.discord;
  const rows = site.row('1', `<p>${FIRST}</p>`) + site.row('2', '<p id="streaming">Wild swans return to the valley. They stay until the</p>');
  const page = chatPage(site, { rows });
  const play = async (count) => {
    await until(() => page.spoken().length === count, `clip ${count}`);
    const speak = page.spoken()[count - 1];
    page.event({ event: 'started', seq: speak.seq });
    return speak;
  };
  try {
    page.control('toggle');
    let speak = await play(1);
    assert.deepEqual([speak.text, ...speak.prefetch], [FIRST, 'Wild swans return to the valley.'], 'the unfinished sentence is left for later');
    // The reply streams on, and someone else writes, while the first clip is read.
    page.$('#streaming').firstChild.appendData(' spring ends.');
    page.$('ol').insertAdjacentHTML('beforeend', site.row('3', '<p>Then they fly south. See you soon</p>'));
    await wait(150);
    page.event({ event: 'ended', seq: speak.seq });
    speak = await play(2);
    assert.equal(speak.text, 'Wild swans return to the valley.');
    page.event({ event: 'ended', seq: speak.seq });
    await wait(300); // the pause between paragraphs
    speak = await play(3);
    assert.equal(speak.text, 'They stay until the spring ends.');
    page.event({ event: 'ended', seq: speak.seq });
    await wait(300);
    speak = await play(4);
    assert.equal(speak.text, 'Then they fly south.');
    page.event({ event: 'ended', seq: speak.seq });
    // "See you soon" hasn't changed since it was seen: the message is finished, and it's read too.
    speak = await play(5);
    assert.equal(speak.text, 'See you soon');
    page.event({ event: 'ended', seq: speak.seq });
    await until(() => page.info() === 'Finished', 'the end');
    const texts = page.spoken().map((m) => m.text);
    assert.equal(new Set(texts).size, texts.length, 'nothing read twice');
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('the chat is watched only while it is read, and an ordinary page only while paused', async () => {
  const chatting = chatPage(SITES.claude);
  try {
    assert.equal(chatting.watching.made, 0);
    await readToSecondWord(chatting);
    assert.equal(chatting.watching.active, 1, 'watched while reading');
    chatting.control('stop');
    assert.equal(chatting.watching.active, 0, 'and no longer once stopped');
  } finally {
    chatting.dom.window.close();
  }
  const article = chatPage(SITES.discord, { url: 'https://example.com/story', main: '<p data-first>The <b>copper bridge</b> crosses the river.</p><p>Wild swans return to the valley.</p>' });
  try {
    const speak = await readToSecondWord(article);
    assert.equal(article.watching.made, 0, 'no watcher on an ordinary page');
    // Drawn again all the same: the next report from the voice finds it.
    let old = article.$('[data-first]');
    old.replaceWith(old.cloneNode(true));
    article.event({ event: 'progress', seq: speak.seq, time: 1.1, duration: 3 });
    await until(() => inside(article.mark('word'), article.$('[data-first]')), 'the word on the new paragraph');
    assert.equal(article.shown('word'), 'bridge');
    // Paused, the voice doesn't report: the page is watched until it reads on.
    article.control('pause');
    await until(() => article.status() === 'paused', 'paused');
    assert.equal(article.watching.active, 1, 'watched while paused');
    old = article.$('[data-first]');
    old.replaceWith(old.cloneNode(true));
    await until(() => inside(article.mark('word'), article.$('[data-first]')), 'the word back on the paragraph drawn again');
    assert.equal(article.shown('word'), 'bridge');
    article.control('toggle');
    await until(() => article.messages.some((m) => m.type === 'resume'), 'resumed');
    article.event({ event: 'started', seq: speak.seq });
    await until(() => article.status() === 'playing', 'playing');
    assert.equal(article.watching.active, 0, 'and not once it reads on');
  } finally {
    article.control('stop');
    article.dom.window.close();
  }
});

test('a selection whose text changes stops, saying to select it again', async () => {
  const page = chatPage(SITES.gemini);
  try {
    const p = page.$('[data-last]');
    page.window.getSelection().selectAllChildren(p);
    page.control('selection');
    await until(() => page.spoken().length === 1, 'the selection read');
    assert.equal(page.spoken()[0].text, LAST);
    page.event({ event: 'started', seq: page.spoken()[0].seq });
    p.textContent = 'Something else entirely.';
    await until(() => page.status() === 'idle', 'stopped');
    await until(() => /Select it again/.test(page.info() ?? ''), 'the status line saying why');
  } finally {
    page.control('stop');
    page.dom.window.close();
  }
});

test('a long comment being written beside a short article, or an unknown chat, is never read, prefetched, exported or shown in reader view', async () => {
  const draft = `${DRAFT} ${'It goes on and on before it is posted. '.repeat(15)}`;
  for (const url of ['https://example.com/story', 'https://chat.example/room/1']) {
    const page = chatPage(SITES.discord, {
      url, main: `<article><p>${FIRST}</p><p>${LAST}</p></article><div role="textbox" contenteditable="true"><p>${draft}</p></div>`,
    });
    try {
      const reader = await plain(page.deliver({ type: 'reader-text' }));
      assert.deepEqual(reader.blocks.map((b) => b.text), [FIRST, LAST], `reader view: ${url}`);
      const exported = await plain(page.deliver({ type: 'reading-sentences' }));
      assert.deepEqual(exported.sentences.map((s) => s.text), [FIRST, LAST], `an export: ${url}`);
      page.control('toggle');
      await until(() => page.spoken().length === 1, 'the first clip');
      const sent = page.spoken().flatMap((m) => [m.text, ...m.prefetch]).join(' ');
      assert.equal(sent, `${FIRST} ${LAST}`, `what is spoken, and fetched ahead: ${url}`);
    } finally {
      page.control('stop');
      page.dom.window.close();
    }
  }
});
