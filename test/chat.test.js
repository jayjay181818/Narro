import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Synthetic pages shaped like each chat site's markup (no real conversation, no site is visited):
// what Tellry reads by itself there is the messages, never the draft, names, labels or hidden copies.
const setup = new JSDOM('<!doctype html><body></body>');
globalThis.Node = setup.window.Node;
globalThis.NodeFilter = setup.window.NodeFilter;
const { automaticText } = await import('../src/reading-scope.js');
const { chatSite, messageBodies } = await import('../src/chat.js');
const { buildSentences, sentencesIn } = await import('../src/text.js');

const SR_ONLY = '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}';
const DRAFT = 'This unfinished draft belongs in the editor.';

function page(url, body) {
  const dom = new JSDOM(`<!doctype html><html lang="en"><head><style>${SR_ONLY}</style></head><body>${body}</body></html>`, { url, pretendToBeVisual: true });
  return dom.window;
}

const read = (window) => automaticText(window.document, window.location);
const texts = (window) => read(window).blocks.map((b) => b.text.replace(/\s+/g, ' ').trim());
const composer = `<form><div role="textbox" contenteditable="true"><p>${DRAFT}</p></div><textarea>Old draft.</textarea></form>`;

test('only the four chat sites get their own reading, by host name', () => {
  for (const [url, name] of [
    ['https://discord.com/channels/1/2', 'discord'], ['https://ptb.discord.com/channels/1/2', 'discord'],
    ['https://chatgpt.com/c/abc', 'chatgpt'], ['https://chat.openai.com/c/abc', 'chatgpt'],
    ['https://claude.ai/chat/abc', 'claude'], ['https://gemini.google.com/app/abc', 'gemini'],
  ]) assert.equal(chatSite(new URL(url))?.name, name, url);
  for (const url of ['https://example.com/discord.com', 'https://notdiscord.com/', 'https://claude.ai.example.org/', 'https://google.com/']) {
    assert.equal(chatSite(new URL(url)), null, url);
  }
});

test('Discord: each message’s text, keyed by its id, without author names, reply previews or the draft', () => {
  const window = page('https://discord.com/channels/1/2', `
    <nav><p>Channel list entry that is long enough to count.</p></nav>
    <main><ol data-list-id="chat-messages">
      <li id="chat-messages-2-1"><h3><span>Fixture author</span><span class="sr-only">Today at 10:00</span></h3>
        <div id="message-content-1">The copper bridge crosses the river.</div></li>
      <li id="chat-messages-2-2">
        <div id="message-reply-context-2"><div id="message-content-1">The copper bridge crosses the river.</div></div>
        <h3>Another author</h3><div id="message-content-2">Wild swans return to the <b>valley</b>.<span class="sr-only"> (edited)</span></div></li>
    </ol>${composer}</main>`);
  assert.deepEqual(texts(window), ['The copper bridge crosses the river.', 'Wild swans return to the valley.']);
  assert.deepEqual(read(window).roots.map((r) => r.key), ['message-content-1', 'message-content-2']);
  assert.equal(read(window).chat, true);
});

test('ChatGPT, the app: the reply’s markdown and the visitor’s text, by message id', () => {
  const window = page('https://chatgpt.com/c/abc', `<main>
    <article data-testid="conversation-turn-1"><h5 class="sr-only">You said:</h5>
      <div data-message-author-role="user" data-message-id="u1"><div class="whitespace-pre-wrap">Where do the swans go?</div></div></article>
    <article data-testid="conversation-turn-2"><h6 class="sr-only">ChatGPT said:</h6>
      <div data-message-author-role="assistant" data-message-id="a1"><div class="markdown prose"><p>Wild swans return to the valley.</p><ul><li>In spring.</li></ul></div>
      <div><button>Copy</button></div></div></article>
    ${composer}</main>`);
  assert.deepEqual(texts(window), ['Where do the swans go?', 'Wild swans return to the valley.', 'In spring.']);
  assert.deepEqual(read(window).roots.map((r) => r.key), ['u1', 'a1']);
});

test('ChatGPT, a shared chat: list items led by a clipped attribution, without it or the buttons after', () => {
  const window = page('https://chatgpt.com/share/0000', `<main><ol aria-label="Conversation">
    <li id="00000000-1"><h4 data-message-attribution class="sr-only">You said:</h4><div><div>Where do the swans go?</div></div>
      <div data-message-actions role="group"><button>Copy</button><span>Edited</span></div></li>
    <li id="00000000-2"><h4 data-message-attribution class="sr-only">ChatGPT said:</h4><div><div><p>Wild swans return to the valley.</p></div></div>
      <div role="group" aria-label="Sources"><button>example.org</button></div><div data-message-actions role="group"><button>Copy</button></div></li>
  </ol>${composer}</main>`);
  assert.deepEqual(texts(window), ['Where do the swans go?', 'Wild swans return to the valley.']);
  assert.deepEqual(read(window).roots.map((r) => r.key), ['00000000-1', '00000000-2']);
});

test('ChatGPT, a shared chat of plain paragraphs (no message markup): the page, still without the draft or labels', () => {
  const para = (text) => `<p>${text} ${'More of the answer follows in this paragraph. '.repeat(3)}</p>`;
  const window = page('https://chatgpt.com/share/0001', `<main><h5 class="sr-only">ChatGPT said:</h5>${para('Wild swans return.')}${para('Then they leave.')}${composer}</main>`);
  const { blocks, chat } = read(window);
  assert.equal(chat, false);
  assert.equal(blocks.length, 2);
  assert.ok(blocks.every((b) => !b.text.includes('said') && !b.text.includes(DRAFT)));
});

test('Claude: the visitor’s messages and each reply’s markdown, keyed by the message around them; clipped copies left out', () => {
  const window = page('https://claude.ai/share/0000', `<main><div data-testid="transcript-list">
    <div data-message-id="m1"><div data-testid="user-message"><p class="whitespace-pre-wrap">Where do the swans go?</p></div></div>
    <div data-message-id="m2"><h2 class="sr-only">Hidden transcript copy.</h2>
      <div data-testid="assistant-message"><div class="font-claude-response">
        <div class="standard-markdown"><p>Wild swans return to the valley.</p><p class="sr-only">Summary: swans return.</p></div>
        <div><button>Searched the web</button></div>
        <div class="standard-markdown"><p>They stay all spring.</p></div></div></div></div>
  </div>${composer}</main>`);
  assert.deepEqual(texts(window), ['Where do the swans go?', 'Wild swans return to the valley.', 'They stay all spring.']);
  assert.deepEqual(read(window).roots.map((r) => r.key), ['m1', 'm2', 'm2']);
});

test('Gemini: each turn’s query and the reply’s markdown, keyed by their ids', () => {
  const window = page('https://gemini.google.com/share/0000', `<share-viewer><div class="chat-history">
    <share-turn-viewer id="turn-1">
      <user-query><user-query-content><span class="cdk-visually-hidden sr-only">You said</span><div class="query-text"><p class="query-text-line">Where do the swans go?</p></div></user-query-content></user-query>
      <response-container><message-content id="r-1"><div class="markdown"><p>Wild swans return to the valley.</p></div></message-content></response-container>
    </share-turn-viewer></div></share-viewer>
    <rich-textarea><div class="ql-editor" contenteditable="true"><p>${DRAFT}</p></div></rich-textarea>`);
  assert.deepEqual(texts(window), ['Where do the swans go?', 'Wild swans return to the valley.']);
  assert.deepEqual(read(window).roots.map((r) => r.key), ['turn-1/query', 'r-1']);
});

test('behind a consent dialog that hides the page from screen readers, a chat is left unread, as any page is', () => {
  const window = page('https://gemini.google.com/app/abc', `
    <div aria-hidden="true"><message-content id="r-1"><div class="markdown"><p>Wild swans return to the valley.</p></div></message-content></div>
    <div role="dialog"><p>Before you continue, accept the cookies.</p></div>`);
  assert.deepEqual(messageBodies(window.document, chatSite(window.location)), []);
  assert.deepEqual(texts(window), []);
});

test('a chat page without messages found reads its main region only: never the draft, however long, or the app around it', () => {
  const longDraft = `<div role="textbox" contenteditable="true"><p>${DRAFT} ${'It goes on and on before it is sent. '.repeat(12)}</p></div>`;
  const titles = `<p>${'Earlier conversation about where the swans go in the spring. '.repeat(3)}</p>`;
  const routes = [
    // A new chat: a greeting and the box to write in.
    ['https://claude.ai/new', `<div class="sidebar">${titles}</div><main><h1>Good evening</h1>${longDraft}</main>`],
    // A conversation still loading: the list of chats beside it isn't marked as navigation.
    ['https://chatgpt.com/c/abc', `<div class="sidebar">${titles}</div><main><div class="thread"></div>${longDraft}</main>`],
    ['https://chatgpt.com/c/abc', `<main contenteditable="true"><p>${DRAFT}</p></main>`],
    ['https://gemini.google.com/app/abc', `<bard-sidenav>${titles}</bard-sidenav><main><div class="greeting">Hello again</div>${longDraft}</main>`],
    // An empty channel.
    ['https://discord.com/channels/1/2', `<div class="channels">${titles}</div><main><h3>Welcome to the channel</h3><p>This is the start of the channel.</p>${longDraft}</main>`],
    // No main region at all: nothing is read rather than the app around the chat.
    ['https://claude.ai/chat/abc', `<div class="sidebar">${titles}</div><div class="chat">${longDraft}</div>`],
  ];
  for (const [url, body] of routes) {
    const { chat, blocks } = read(page(url, body));
    assert.equal(chat, false, url);
    assert.ok(!blocks.some((b) => b.text.includes('unfinished') || b.text.includes('Earlier conversation')), url);
  }
  // A page of the site that isn't a chat (a shared chat of plain paragraphs, say) is read from its main region.
  const article = page('https://claude.ai/share/0001', `<div class="sidebar">${titles}</div><main><p>${'Wild swans return to the valley every spring. '.repeat(3)}</p>${longDraft}</main>`);
  assert.deepEqual(texts(article), ['Wild swans return to the valley every spring. '.repeat(3).trim()]);
});

test('a message being edited in place is left out; the others are read', () => {
  const window = page('https://discord.com/channels/1/2', `<main><ol>
    <li><div id="message-content-1">First message stays.</div></li>
    <li><div role="textbox" contenteditable="true"><div id="message-content-2">Being edited.</div></div></li>
  </ol></main>`);
  assert.deepEqual(texts(window), ['First message stays.']);
});

// --- Any page --------------------------------------------------------------------------------------

test('an article is read without a comment being written under it, or its screen-reader-only text', () => {
  const article = '<p>' + 'The cluster runs three replicas behind the load balancer in each region. '.repeat(3) + '</p>';
  const window = page('https://example.com/post', `<main><h1>Cluster<span class="sr-only"> (opens in a new tab)</span></h1>${article.repeat(2)}
    <section><h2>Comments</h2><div contenteditable="true"><p>${DRAFT}</p></div><textarea>${DRAFT}</textarea></section></main>`);
  const blocks = texts(window);
  assert.equal(blocks[0], 'Cluster');
  assert.equal(blocks.length, 4);
  assert.ok(!blocks.some((text) => text.includes(DRAFT) || text.includes('opens in')));
});

test('text open for editing is never read by itself, however much of the page it is; a page that is itself the editor is', () => {
  // A long comment being written under a short article.
  const comment = `<div contenteditable="true"><p>${DRAFT} ${'It goes on and on before it is posted. '.repeat(15)}</p></div>`;
  const post = page('https://example.com/post', `<main><article><h1>Swans</h1><p>Wild swans return to the valley.</p></article>${comment}</main>`);
  assert.deepEqual(texts(post), ['Swans', 'Wild swans return to the valley.']);
  // Notes open for editing beside a line of the app: the notes are read when selected.
  const block = (text) => `<div contenteditable="true"><p>${text} ${'It goes on for a while to be a real note. '.repeat(2)}</p></div>`;
  const notes = page('https://notes.example/page', `<main><p>Last edited today.</p>${block('First note.')}${block('Second note.')}</main>`);
  assert.ok(!texts(notes).some((text) => text.includes('note')));
  // The page is the editor: in design mode, or editable as a whole.
  const design = page('https://example.com/edit', `<main><p>${'A page in design mode is all editable. '.repeat(3)}</p></main>`);
  design.document.designMode = 'on';
  assert.equal(texts(design).length, 1);
  const editable = page('https://example.com/edit', `<main><p>${'The whole page is open for editing. '.repeat(3)}</p></main>`);
  editable.document.body.setAttribute('contenteditable', 'true');
  assert.equal(texts(editable).length, 1);
});

test('a selection inside a draft reads the draft; a selection across a clipped copy leaves the copy out', () => {
  const window = page('https://example.com/post', `<main><div contenteditable="true"><p id="draft">${DRAFT}</p></div>
    <p id="answer">Wild swans <span class="sr-only">Swans: summary. </span>return to the valley. They stay.</p></main>`);
  const { document } = window;
  globalThis.Node = window.Node;
  globalThis.NodeFilter = window.NodeFilter;
  try {
    const all = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range;
    };
    const draft = document.getElementById('draft');
    assert.deepEqual(sentencesIn(buildSentences(draft, { skipIncompleteLast: false, skipClipped: true }), all(draft)).map((s) => s.text), [DRAFT]);
    const answer = document.getElementById('answer');
    const range = document.createRange();
    range.setStart(answer.firstChild, 5); // from "swans"
    range.setEnd(answer.lastChild, 21); // to the end of "valley."
    const picked = sentencesIn(buildSentences(answer, { skipIncompleteLast: false, skipClipped: true }), range);
    assert.deepEqual(picked.map((s) => s.text), ['swans return to the valley.']);
  } finally {
    globalThis.Node = setup.window.Node;
    globalThis.NodeFilter = setup.window.NodeFilter;
  }
});
