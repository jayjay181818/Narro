import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const setup = new JSDOM('<!doctype html><body></body>');
globalThis.Node = setup.window.Node;
globalThis.NodeFilter = setup.window.NodeFilter;

const { buildSentences, extractBlocks, findContentRoot, sentencesOf } = await import('../src/text.js');
const { automaticText } = await import('../src/reading-scope.js');
const { siteRule } = await import('../src/site-rules.js');
const { sentenceIntact, wordRange } = await import('../src/word-ranges.js');
const { anchored, relocate } = await import('../src/rebind.js');
const { wordSpans } = await import('../src/word-timing.js');

const SR_ONLY = '.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}';

function page(url, body, head = '') {
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><head><style>${SR_ONLY}</style>${head}</head><body>${body}</body></html>`,
    { url, pretendToBeVisual: true },
  );
  return dom.window;
}

const clean = (s) => s.replace(/\s+/g, ' ').trim();
const blockTexts = (window) => automaticText(window.document, window.location).blocks.map((b) => clean(b.text));
const readSentences = (window, opts = {}) => {
  const scope = automaticText(window.document, window.location);
  return sentencesOf(scope.blocks, { lang: 'en', skipIncompleteLast: false, ...scope.options, ...opts });
};

// --- Open Shadow DOM & <slot> projection ---------------------------------------------------------

test('Shadow DOM: reads open shadow trees and <slot> projections once in visual order, skips unslotted light DOM and #ai-reader-host', () => {
  const window = page('https://example.com/components', `
    <main>
      <article-card>
        <span slot="title">Slotted Heading</span>
        <p slot="body">First slotted paragraph with <b>bold</b> words.</p>
        <p slot="unused">Unslotted light DOM text must never appear.</p>
      </article-card>
      <div id="ai-reader-host"></div>
    </main>
  `);
  const { document } = window;
  const card = document.querySelector('article-card');
  const sr = card.attachShadow({ mode: 'open' });
  sr.innerHTML = `
    <header><nav>Shadow Nav Link</nav></header>
    <div class="wrap">
      <h1><slot name="title"></slot></h1>
      <p>Intro directly inside shadow DOM.</p>
      <section><slot name="body"></slot></section>
      <p><slot name="fallback">Default slot fallback sentence.</slot></p>
    </div>
  `;
  // Tellry's own floating player host with an open shadow root must never be read.
  const host = document.getElementById('ai-reader-host');
  const hostSr = host.attachShadow({ mode: 'open' });
  hostSr.innerHTML = '<div class="player"><p>Tellry Player Status Should Never Be Read.</p></div>';

  const sentences = readSentences(window);
  assert.deepEqual(sentences.map((s) => s.text), [
    'Slotted Heading',
    'Intro directly inside shadow DOM.',
    'First slotted paragraph with bold words.',
    'Default slot fallback sentence.',
  ]);
  for (const s of sentences) {
    assert.equal(s.range.startContainer.getRootNode(), s.range.endContainer.getRootNode(), 'Range stays within one root tree');
    assert.equal(clean(s.range.toString()), s.text, 'Range matches sentence text');
  }
});

test('Shadow DOM: inline text around a <slot> never mixes root trees in one block and builds valid Ranges', () => {
  const window = page('https://example.com/mixed-slot', `
    <main>
      <inline-callout>slotted middle</inline-callout>
    </main>
  `);
  const host = window.document.querySelector('inline-callout');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<p>Shadow prefix <slot></slot> shadow suffix.</p>';

  const blocks = extractBlocks(host);
  assert.equal(blocks.length, 3, 'prefix, slotted node, and suffix are separate blocks across root trees');
  assert.equal(blocks[0].rootNode, sr);
  assert.equal(blocks[1].rootNode, window.document);
  assert.equal(blocks[2].rootNode, sr);

  const sentences = sentencesOf(blocks, { skipIncompleteLast: false });
  assert.deepEqual(sentences.map((s) => s.text), ['Shadow prefix', 'slotted middle', 'shadow suffix.']);
  for (const s of sentences) {
    assert.equal(clean(s.range.toString()), s.text);
  }
});

test('Shadow DOM: nested shadow roots with flattened slot forwarding avoid double-reading', () => {
  const window = page('https://example.com/nested-shadow', `
    <outer-shell>
      <p>Forwarded light DOM sentence.</p>
    </outer-shell>
  `);
  const { document } = window;
  const outer = document.querySelector('outer-shell');
  const outerSr = outer.attachShadow({ mode: 'open' });
  outerSr.innerHTML = '<inner-frame><slot></slot></inner-frame>';
  const inner = outerSr.querySelector('inner-frame');
  const innerSr = inner.attachShadow({ mode: 'open' });
  innerSr.innerHTML = '<article><h2>Inner shadow heading</h2><slot></slot></article>';

  const blocks = extractBlocks(outer);
  assert.deepEqual(blocks.map((b) => clean(b.text)), [
    'Inner shadow heading',
    'Forwarded light DOM sentence.',
  ]);
});

test('Shadow DOM: findContentRoot locates <main> inside an open shadow root while skipping #ai-reader-host', () => {
  const longPara = '<p>' + 'Substantial article content inside a web component shadow root. '.repeat(4) + '</p>';
  const window = page('https://example.com/app-shell', `
    <div id="ai-reader-host"></div>
    <app-shell></app-shell>
  `);
  const { document } = window;
  const readerSr = document.getElementById('ai-reader-host').attachShadow({ mode: 'open' });
  readerSr.innerHTML = `<main>${longPara.repeat(5)}</main>`;

  const shell = document.querySelector('app-shell');
  const shellSr = shell.attachShadow({ mode: 'open' });
  shellSr.innerHTML = `<nav><p>Nav item.</p></nav><main id="shadow-main">${longPara.repeat(2)}</main>`;

  const root = findContentRoot(document);
  assert.equal(root.id, 'shadow-main');
});

// --- Same-origin <iframe> extraction, cross-origin skip, tiny & ad skip --------------------------

test('Iframes: opt-in same-origin iframe reading skips cross-origin, SecurityError, tiny, and ad/reCAPTCHA iframes', () => {
  const window = page('https://example.com/embedded', `
    <main>
      <p>Outer introduction paragraph.</p>
      <iframe id="same-origin" title="Article frame">Fallback text should never be read.</iframe>
      <iframe id="cross-origin-null" src="https://other-origin.example/frame.html" title="External"></iframe>
      <iframe id="cross-origin-src" src="https://other-origin.example/embed.html" title="External populated"></iframe>
      <iframe id="security-error" title="Blocked frame"></iframe>
      <iframe id="tiny-attr" width="1" height="1" title="Pixel"></iframe>
      <iframe id="tiny-style" style="width: 40px; height: 40px" title="Tiny widget"></iframe>
      <iframe id="tiny-rect" title="Small box"></iframe>
      <iframe id="ad-src" src="https://doubleclick.net/ads/banner.html" title="Promo"></iframe>
      <iframe id="recaptcha" title="reCAPTCHA challenge"></iframe>
      <p>Outer closing paragraph.</p>
    </main>
  `);
  const { document } = window;

  const populate = (id, html) => {
    const iframe = document.getElementById(id);
    if (iframe.contentDocument?.body) {
      iframe.contentDocument.body.innerHTML = html;
    } else {
      const fakeDoc = new JSDOM(`<!doctype html><body>${html}</body>`, { url: 'https://example.com/' }).window.document;
      Object.defineProperty(iframe, 'contentDocument', { value: fakeDoc });
    }
    return iframe;
  };

  const goodFrame = populate('same-origin', '<article><h1>Embedded Title</h1><p>Inside the same-origin iframe.</p></article>');
  populate('cross-origin-src', '<p>Cross-origin src text must be skipped.</p>');
  populate('tiny-attr', '<p>Tiny attr iframe text must be skipped.</p>');
  populate('tiny-style', '<p>Tiny style iframe text must be skipped.</p>');
  const tinyRect = populate('tiny-rect', '<p>Tiny rect iframe text must be skipped.</p>');
  tinyRect.getBoundingClientRect = () => ({ top: 0, left: 0, width: 60, height: 60, right: 60, bottom: 60 });
  populate('ad-src', '<p>Ad iframe text must be skipped.</p>');
  populate('recaptcha', '<p>reCAPTCHA text must be skipped.</p>');

  const blocked = document.getElementById('security-error');
  Object.defineProperty(blocked, 'contentDocument', {
    get() {
      throw new window.DOMException('Blocked a frame with origin "https://example.com" from accessing a cross-origin frame.', 'SecurityError');
    },
  });

  // Default extractBlocks (includeIframes off) skips all iframes.
  const withoutIframes = extractBlocks(document.querySelector('main'));
  assert.deepEqual(withoutIframes.map((b) => clean(b.text)), [
    'Outer introduction paragraph.',
    'Outer closing paragraph.',
  ]);

  // Opt-in includeIframes reads only the valid same-origin iframe and keeps Ranges per document.
  const withIframes = extractBlocks(document.querySelector('main'), { includeIframes: true });
  assert.deepEqual(withIframes.map((b) => clean(b.text)), [
    'Outer introduction paragraph.',
    'Embedded Title',
    'Inside the same-origin iframe.',
    'Outer closing paragraph.',
  ]);
  assert.equal(withIframes[0].doc, document);
  assert.equal(withIframes[1].doc, goodFrame.contentDocument);
  assert.equal(withIframes[2].doc, goodFrame.contentDocument);
  assert.equal(withIframes[3].doc, document);

  const sentences = sentencesOf(withIframes, { skipIncompleteLast: false });
  assert.equal(sentences.length, 4);
  for (const s of sentences) {
    assert.equal(clean(s.range.toString()), s.text);
  }
  assert.equal(sentences[2].range.startContainer.ownerDocument, goodFrame.contentDocument);
});

// --- Notion --------------------------------------------------------------------------------------

test('Notion: reads contenteditable page title and document blocks while skipping sidebar, topbar, controls, comments, and slash menu', () => {
  const window = page('https://www.notion.so/workspace/Architecture-Notes-1234', `
    <div class="notion-app-inner">
      <div class="notion-sidebar"><p>Workspace sidebar page tree entry long enough to matter.</p></div>
      <div class="notion-frame">
        <div class="notion-topbar"><span>Share</span><span>Favorites</span></div>
        <div class="notion-scroller">
          <div class="notion-page-controls"><span>Add icon</span><span>Add cover</span><span>Add comment</span></div>
          <div class="notion-page-block"><h1 contenteditable="true">Architecture Notes</h1></div>
          <div class="notion-page-view-discussion"><div contenteditable="true">Add a comment...</div></div>
          <div class="notion-page-content">
            <div data-block-id="b1" contenteditable="true">First paragraph inside Notion editor.</div>
            <div data-block-id="b2" contenteditable="true">Second paragraph explaining the design.</div>
            <div class="notion-comment-bubble">3 comments</div>
            <div class="notion-collection_view-block">
              <div role="toolbar">Filter Sort Search</div>
              <div role="tablist">Board Table</div>
              <div class="notion-collection-view-controls">New item</div>
              <div class="notion-table-view-add-row">+ New</div>
              <div class="notion-table-view-cell">Database row summary.</div>
            </div>
          </div>
        </div>
      </div>
      <div class="notion-overlay-container">
        <div class="notion-slash-menu"><p>Turn into Heading 1</p></div>
      </div>
    </div>
  `);

  assert.equal(siteRule(window.location)?.name, 'notion');
  assert.deepEqual(blockTexts(window), [
    'Architecture Notes',
    'First paragraph inside Notion editor.',
    'Second paragraph explaining the design.',
    'Database row summary.',
  ]);
});

test('Notion (*.notion.site): handles wrapper .notion-page-block containing .notion-page-content without duplicating', () => {
  const window = page('https://team.notion.site/Public-Handbook-9999', `
    <div class="notion-page-block">
      <div class="notion-page-controls">Add icon</div>
      <h1 contenteditable="true">Public Handbook</h1>
      <div class="notion-page-content">
        <div contenteditable="true">Welcome to the public handbook.</div>
      </div>
    </div>
  `);
  assert.deepEqual(blockTexts(window), ['Public Handbook', 'Welcome to the public handbook.']);
});

// --- Webmail: Gmail, Outlook Web, Proton Mail ----------------------------------------------------

test('Gmail: reads open message body (.a3s.aiL), skips inbox list, sidebar folders, reply compose, .gmail_quote, .gmail_extra, and toolbars', () => {
  const window = page('https://mail.google.com/mail/u/0/#inbox/FMfcgz', `
    <div class="aeN"><p>Inbox 42 Starred Sent Drafts</p></div>
    <div class="G-atb"><div role="toolbar">Archive Delete Mark unread</div></div>
    <div role="main">
      <table class="F cf zt" role="grid">
        <tr><td>Sender A</td><td>Other inbox thread subject that should not be read.</td></tr>
      </table>
      <div data-message-id="msg-1">
        <div class="gH"><span>Alice &lt;alice@example.com&gt;</span><span>10:15 AM</span></div>
        <div class="a3s aiL">
          <p>Hi team, the release is scheduled for Thursday morning.</p>
          <p>Please finish final QA before Wednesday afternoon.</p>
          <div class="gmail_quote">
            <div class="gmail_attr">On Mon, Bob wrote:</div>
            <blockquote>Previous thread message that must be skipped.</blockquote>
          </div>
          <div class="gmail_extra"><p>Extra collapsed quoted text.</p></div>
        </div>
        <div class="amn"><span>Reply</span><span>Forward</span></div>
      </div>
      <div class="M9">
        <div class="Am Al editable" contenteditable="true" role="textbox">My unfinished reply draft.</div>
      </div>
    </div>
  `);

  assert.equal(siteRule(window.location)?.name, 'gmail');
  assert.deepEqual(blockTexts(window), [
    'Hi team, the release is scheduled for Thursday morning.',
    'Please finish final QA before Wednesday afternoon.',
  ]);
});

test('Gmail: inbox view with no open message skips inbox list and sidebar completely', () => {
  const window = page('https://mail.google.com/mail/u/0/#inbox', `
    <div class="aeN"><p>Inbox Starred Snoozed</p></div>
    <div role="main">
      <table class="F cf zt" role="grid">
        <tr><td>Newsletter</td><td>Long subject line from inbox list that should never be read aloud.</td></tr>
      </table>
    </div>
  `);
  assert.deepEqual(blockTexts(window), []);
});

test('Outlook Web: reads open message body and skips folder tree, message list, editable compose box, and quoted reply', () => {
  const window = page('https://outlook.office.com/mail/inbox/id/abc', `
    <div role="tree" aria-label="Folder pane"><div>Inbox</div><div>Archive</div></div>
    <div role="listbox" aria-label="Message list"><div>Other email subject line in inbox list.</div></div>
    <div class="ms-CommandBar"><span>New mail</span><span>Delete</span><span>Archive</span></div>
    <div data-testid="ReadingPane">
      <div data-testid="ReadingPaneHeader"><span>From: Carol</span><span>Reply all</span></div>
      <div role="document" aria-label="Message body">
        <p>Quarterly planning slides are ready for review.</p>
        <p>Let us meet at two o'clock in room four.</p>
        <div id="divRplyFwdMsg"><p>From: Dave — Earlier quoted message.</p></div>
      </div>
    </div>
    <div data-testid="compose-pane">
      <div aria-label="Message body, press Alt+F10 to exit" role="textbox" contenteditable="true">
        <p>Drafting my reply right now.</p>
      </div>
    </div>
  `);

  assert.equal(siteRule(window.location)?.name, 'outlook');
  assert.deepEqual(blockTexts(window), [
    'Quarterly planning slides are ready for review.',
    "Let us meet at two o'clock in room four.",
  ]);
});

test('Proton Mail: reads open message inside same-origin iframe (and direct body), skipping sidebar, list, composer, and quotes', () => {
  const window = page('https://mail.proton.me/u/0/inbox/xyz', `
    <div class="sidebar"><p>Inbox Drafts Sent Trash</p></div>
    <div data-testid="message-list"><p>Unopened email preview in message list.</p></div>
    <main>
      <div data-testid="message-header"><span>From: Erin</span><span>12:00 PM</span></div>
      <div data-testid="message-toolbar" role="toolbar"><span>Reply</span><span>Delete</span></div>
      <div data-testid="message-content:body">
        <iframe data-testid="content-iframe" title="Email content"></iframe>
      </div>
      <div data-testid="composer"><div contenteditable="true">Reply draft text.</div></div>
    </main>
  `);
  const iframe = window.document.querySelector('iframe[data-testid="content-iframe"]');
  iframe.contentDocument.body.innerHTML = `
    <div>
      <p>Encrypted update from Proton Mail iframe.</p>
      <p>All milestones are on track.</p>
      <blockquote class="protonmail_quote"><p>Previous quoted email must be skipped.</p></blockquote>
    </div>
  `;

  assert.equal(siteRule(window.location)?.name, 'protonmail');
  assert.deepEqual(blockTexts(window), [
    'Encrypted update from Proton Mail iframe.',
    'All milestones are on track.',
  ]);
});

// --- Reddit (New Shreddit Shadow DOM + Old Reddit) -----------------------------------------------

test('Reddit (new Shreddit): reads shreddit-post and nested shreddit-comment via Shadow DOM slots without double-reading or chrome/ads', () => {
  const window = page('https://www.reddit.com/r/programming/comments/abc/test/', `
    <reddit-sidebar-nav><p>Subreddits Home Popular</p></reddit-sidebar-nav>
    <main>
      <shreddit-ad-post promoted>
        <h1 slot="title">Promoted Ad Title</h1>
        <div slot="text-body"><p>Buy this promoted product.</p></div>
      </shreddit-ad-post>
      <shreddit-post>
        <div slot="credit-bar">r/programming · Posted by u/alice · 3 hr. ago</div>
        <h1 slot="title">Lessons from scaling WebSockets</h1>
        <div slot="text-body"><p>We migrated our gateway to handle one million connections.</p></div>
      </shreddit-post>
      <shreddit-comment>
        <div slot="commentMeta">u/bob · 2h ago</div>
        <div slot="comment"><p>Great writeup on backpressure handling.</p></div>
        <shreddit-comment slot="children">
          <div slot="commentMeta">u/alice · 1h ago</div>
          <div slot="comment"><p>Thanks! Tuning TCP buffers helped the most.</p></div>
        </shreddit-comment>
      </shreddit-comment>
    </main>
    <right-sidebar-container><p>Community rules and sidebar widgets.</p></right-sidebar-container>
  `);
  const { document } = window;
  const post = document.querySelector('shreddit-post');
  const postSr = post.attachShadow({ mode: 'open' });
  postSr.innerHTML = `
    <div class="top"><slot name="credit-bar"></slot></div>
    <div class="title"><slot name="title"></slot></div>
    <div class="body"><slot name="text-body"></slot></div>
    <shreddit-post-action-bar><faceplate-number>1.4k</faceplate-number><button>Upvote</button><span>Share</span></shreddit-post-action-bar>
  `;

  for (const comment of document.querySelectorAll('shreddit-comment')) {
    const sr = comment.attachShadow({ mode: 'open' });
    sr.innerHTML = `
      <div class="meta"><slot name="commentMeta"></slot></div>
      <div class="body"><slot name="comment"></slot></div>
      <shreddit-comment-action-row><span class="vote-widget">85</span><span>Reply</span><span>Award</span></shreddit-comment-action-row>
      <div class="replies"><slot name="children"></slot></div>
    `;
  }

  assert.equal(siteRule(window.location)?.name, 'reddit');
  const sentences = readSentences(window);
  assert.deepEqual(sentences.map((s) => s.text), [
    'Lessons from scaling WebSockets',
    'We migrated our gateway to handle one million connections.',
    'Great writeup on backpressure handling.',
    'Thanks!',
    'Tuning TCP buffers helped the most.',
  ]);
  for (const s of sentences) {
    assert.equal(clean(s.range.toString()), s.text);
  }
});

test('Reddit (old.reddit.com): reads post title, selftext, and comments while skipping votes, tagline, action buttons, sidebar, and promoted links', () => {
  const window = page('https://old.reddit.com/r/programming/comments/abc/test/', `
    <div class="side"><p>Sidebar description and rules text long enough to score.</p></div>
    <div class="content">
      <div class="thing link promotedlink">
        <p class="title"><a class="title">Promoted Sponsor Post</a></p>
        <div class="expando"><div class="usertext-body"><p>Sponsored ad text.</p></div></div>
      </div>
      <div class="thing self">
        <div class="midcol"><div class="score">412</div></div>
        <p class="title"><a class="title">Old Reddit Post Title</a><span class="domain">(self.programming)</span></p>
        <p class="tagline">submitted 4 hours ago by author</p>
        <div class="expando"><div class="usertext-body"><p>Main self post paragraph.</p></div></div>
        <ul class="flat-list buttons"><li><a>52 comments</a></li><li><a>share</a></li></ul>
      </div>
      <div class="comment">
        <div class="midcol"><div class="score">29</div></div>
        <p class="tagline">commenter 29 points 2 hours ago</p>
        <div class="usertext-body"><p>Thoughtful old Reddit comment.</p></div>
        <ul class="flat-list buttons"><li><a>permalink</a></li><li><a>reply</a></li></ul>
      </div>
    </div>
  `);

  assert.deepEqual(blockTexts(window), [
    'Old Reddit Post Title',
    'Main self post paragraph.',
    'Thoughtful old Reddit comment.',
  ]);
});

// --- GitHub --------------------------------------------------------------------------------------

test('GitHub: reads README .markdown-body and skips file nav, line numbers, anchors, and copy-code buttons', () => {
  const window = page('https://github.com/org/repo', `
    <div class="file-navigation"><span>main</span><span>24 branches</span></div>
    <div class="react-directory-row"><span>src/index.js</span><span>2 days ago</span></div>
    <article class="markdown-body">
      <div class="markdown-heading"><h1>Project Guide</h1><a class="anchor" href="#guide">#</a></div>
      <p>Install the CLI and run the setup wizard.</p>
      <div class="snippet-clipboard-content">
        <pre>npm install tool</pre>
        <clipboard-copy aria-label="Copy code">Copy</clipboard-copy>
      </div>
      <table><tr><td class="blob-num" data-line-number="1">1</td><td>Readable table cell.</td></tr></table>
    </article>
  `);

  assert.equal(siteRule(window.location)?.name, 'github');
  assert.deepEqual(blockTexts(window), [
    'Project Guide',
    'Install the CLI and run the setup wizard.',
    'Readable table cell.',
  ]);
});

test('GitHub: reads issue title, body, and comments while skipping reactions, edit history dropdowns, sticky headers, and comment forms', () => {
  const window = page('https://github.com/org/repo/issues/42', `
    <div class="gh-header-sticky"><h1>Fix race condition in queue</h1></div>
    <div class="gh-header-title"><span class="js-issue-title">Fix race condition in queue</span></div>
    <div data-testid="issue-body">
      <details class="details-overlay"><summary>Edited 2 times</summary><p>Previous revision metadata</p></details>
      <div class="markdown-body"><p>When two workers finish simultaneously, the queue stalls.</p></div>
      <div class="comment-reactions"><span>👍 12</span><span>🚀 4</span></div>
    </div>
    <div class="timeline-comment">
      <div class="timeline-comment-actions"><span>Quote reply</span></div>
      <div class="comment-body markdown-body"><p>Confirmed, adding a lock resolves the stall.</p></div>
      <div class="js-reactions-container"><span>❤️ 3</span></div>
    </div>
    <div class="js-comment-form">
      <div class="js-preview-body markdown-body"><p>Preview text not yet posted.</p></div>
      <textarea id="new_comment_field">Unposted comment draft.</textarea>
    </div>
  `);

  assert.deepEqual(blockTexts(window), [
    'Fix race condition in queue',
    'When two workers finish simultaneously, the queue stalls.',
    'Confirmed, adding a lock resolves the stall.',
  ]);
});

// --- Wikipedia / MediaWiki -----------------------------------------------------------------------

test('Wikipedia: reads title and parser prose while skipping [edit], [1] references, infobox, TOC, navbox, ambox, metadata, and catlinks', () => {
  const window = page('https://en.wikipedia.org/wiki/Ada_Lovelace', `
    <a class="mw-jump-link" href="#content">Jump to content</a>
    <h1 id="firstHeading">Ada Lovelace</h1>
    <div id="siteSub">From Wikipedia, the free encyclopedia</div>
    <div id="mw-content-text">
      <div class="mw-parser-output">
        <div class="shortdescription">English mathematician and writer (1815–1852)</div>
        <div class="hatnote">For other uses, see Ada Lovelace (disambiguation).</div>
        <table class="ambox"><tr><td>This article needs additional citations for verification.</td></tr></table>
        <table class="infobox"><tr><th>Born</th><td>10 December 1815</td></tr><tr><th>Occupation</th><td>Mathematician</td></tr></table>
        <div id="toc" class="toc"><h2>Contents</h2><ul><li>1 Biography</li><li>2 Work</li></ul></div>
        <p>Augusta Ada King, Countess of Lovelace, was an English mathematician and writer.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p>
        <h2>Biography<span class="mw-editsection">[<a href="#">edit</a>]</span></h2>
        <p>She is chiefly known for her work on Charles Babbage's Analytical Engine.<span class="reference">[2]</span></p>
        <div class="reflist"><ol class="references"><li>Fuegi, J. (2003). Lovelace &amp; Babbage.</li></ol></div>
        <div class="navbox"><table><tr><td>Pioneers of Computing navigation links</td></tr></table></div>
        <div class="sistersitebox"><p>Wikiquote has quotations related to Ada Lovelace.</p></div>
        <div class="noprint"><p>Printable version notice.</p></div>
        <div class="metadata"><p>Authority control metadata.</p></div>
      </div>
    </div>
    <div id="catlinks" class="catlinks"><ul><li>Categories: 1815 births</li></ul></div>
  `);

  assert.equal(siteRule(window.location)?.name, 'wikipedia');
  assert.deepEqual(blockTexts(window), [
    'Ada Lovelace',
    'Augusta Ada King, Countess of Lovelace, was an English mathematician and writer.',
    'Biography',
    "She is chiefly known for her work on Charles Babbage's Analytical Engine.",
  ]);
});

// --- Stack Overflow / Stack Exchange -------------------------------------------------------------

test('Stack Overflow: reads question header, question body, and answer bodies while skipping votes, tags, user cards, sidebar, and comment flags', () => {
  const window = page('https://stackoverflow.com/questions/12345/how-does-event-loop-work', `
    <div id="question-header"><h1>How does the JavaScript event loop work?</h1></div>
    <div class="question">
      <div class="votecell js-voting-container"><div>142</div></div>
      <div class="s-prose"><p>Why do resolved promises run before setTimeout callbacks?</p></div>
      <div class="post-taglist"><a>javascript</a><a>event-loop</a></div>
      <div class="post-signature user-info"><span>asked Jan 5 by DevUser</span></div>
      <div class="comment-actions"><span class="comment-score">4</span><a class="js-comment-flag">Flag</a></div>
    </div>
    <div class="answer">
      <div class="votecell"><div>218</div></div>
      <div class="s-prose"><p>Promise callbacks execute in the microtask queue before the next macrotask.</p></div>
      <div class="user-info"><span>answered Jan 5 by ExpertUser</span></div>
    </div>
    <div id="sidebar">
      <div id="hot-network-questions"><h4>Hot Network Questions</h4><ul><li>Why is the sky blue?</li></ul></div>
    </div>
  `);

  assert.equal(siteRule(window.location)?.name, 'stackoverflow');
  assert.deepEqual(blockTexts(window), [
    'How does the JavaScript event loop work?',
    'Why do resolved promises run before setTimeout callbacks?',
    'Promise callbacks execute in the microtask queue before the next macrotask.',
  ]);
});

test('Stack Exchange subdomain matches stackoverflow rule', () => {
  assert.equal(siteRule(new URL('https://electronics.stackexchange.com/questions/999'))?.name, 'stackoverflow');
});

// --- Hacker News ---------------------------------------------------------------------------------

test('Hacker News: reads story title (without sitebit), toptext, and visible comments while skipping chrome and collapsed comments', () => {
  const window = page('https://news.ycombinator.com/item?id=123456', `
    <table class="fatitem">
      <tr>
        <td class="votelinks"><div class="votearrow">▲</div></td>
        <td>
          <span class="titleline">
            <a href="https://example.org/post">Show HN: Fast Local Text-to-Speech</a>
            <span class="sitebit comhead"> (<a href="from?site=example.org"><span class="sitestr">example.org</span></a>)</span>
          </span>
        </td>
      </tr>
      <tr>
        <td class="subtext"><span>180 points by </span><a class="hnuser">maker</a><span class="age">3 hours ago</span></td>
      </tr>
      <tr>
        <td><div class="toptext">We built a browser extension that runs neural voices locally.</div></td>
      </tr>
    </table>
    <form action="comment"><textarea>Draft comment.</textarea></form>
    <table class="comment-tree">
      <tr>
        <td class="votelinks">▲</td>
        <td>
          <div class="comhead"><a class="hnuser">reader1</a><span class="age">2 hours ago</span><span class="navs">| parent | next</span></div>
          <div class="commtext">Latency feels instant even on a laptop CPU.</div>
          <div class="reply"><a href="#">reply</a></div>
        </td>
      </tr>
      <tr class="noshow">
        <td><div class="commtext">Collapsed comment text should be skipped.</div></td>
      </tr>
    </table>
  `);

  assert.equal(siteRule(window.location)?.name, 'hackernews');
  assert.deepEqual(blockTexts(window), [
    'Show HN: Fast Local Text-to-Speech',
    'We built a browser extension that runs neural voices locally.',
    'Latency feels instant even on a laptop CPU.',
  ]);
});

// --- Substack, Medium, General Boilerplate, Cookie Banners (+ Negative Cookie Article Test!) -----

test('Substack: reads title, subtitle, and markup body while skipping subscribe walls, share controls, recommendations, and cookie banners', () => {
  const window = page('https://dispatch.substack.com/p/modern-compilers', `
    <div id="onetrust-banner-sdk"><p>We value your privacy and use cookies.</p><button>Accept All</button></div>
    <div class="post-header">
      <h1 class="post-title">Inside Modern Compilers</h1>
      <h3 class="subtitle">How SSA form simplified optimization passes</h3>
      <div class="byline-wrapper"><span>By Jane Writer · May 12</span></div>
      <div class="post-ufi"><span>42 likes</span><button>Share</button></div>
    </div>
    <div class="available-content">
      <div class="body markup">
        <p>Static single assignment form makes dataflow analysis dramatically simpler.</p>
        <div class="subscription-widget-wrap"><p>Subscribe to get every new essay in your inbox.</p><button>Subscribe</button></div>
        <p>Each variable is assigned exactly once in the intermediate representation.</p>
      </div>
    </div>
    <div class="paywall"><p>This post is for paid subscribers only.</p></div>
    <div class="recommendations"><h3>Recommended posts</h3><p>Another newsletter you might like.</p></div>
  `);

  assert.equal(siteRule(window.location)?.name, 'substack');
  assert.deepEqual(blockTexts(window), [
    'Inside Modern Compilers',
    'How SSA form simplified optimization passes',
    'Static single assignment form makes dataflow analysis dramatically simpler.',
    'Each variable is assigned exactly once in the intermediate representation.',
  ]);
});

test('Medium: reads article body while skipping clap/share bars, author promo cards, recommended stories, and consent overlay', () => {
  const window = page('https://medium.com/@author/distributed-locks', `
    <div class="fc-consent-root"><p>This site asks for your consent to use cookies.</p><button>Consent</button></div>
    <article>
      <h1>Understanding Distributed Locks</h1>
      <div aria-label="claps"><span>2.1K</span></div>
      <div class="share-toolbar"><a aria-label="Share this story">Share</a></div>
      <p>Distributed locks coordinate exclusive access across independent nodes.</p>
      <p>Always combine leases with fencing tokens to prevent stale writes.</p>
      <div class="author-promo"><p>Follow the author for weekly systems essays.</p></div>
    </article>
    <section data-testid="recommended-stories"><h2>Recommended from Medium</h2><p>Ten more stories to read next.</p></section>
  `);

  assert.equal(siteRule(window.location)?.name, 'medium');
  assert.deepEqual(blockTexts(window), [
    'Understanding Distributed Locks',
    'Distributed locks coordinate exclusive access across independent nodes.',
    'Always combine leases with fencing tokens to prevent stale writes.',
  ]);
});

test('General blogs/news: skips cookie banners, newsletter walls, share toolbars, related posts, read-next, status/progressbar/tablist, and closed modals', () => {
  const window = page('https://blog.example.org/2026/browser-engines', `
    <div class="cookie-banner"><p>We use cookies to improve your browsing experience.</p><button>Accept</button></div>
    <div aria-label="Cookie consent" role="region"><p>Manage your cookie preferences here.</p><button>Reject all</button></div>
    <div id="cookies" style="position: fixed; bottom: 0"><p>This site uses essential cookies.</p><button>Got it</button></div>
    <div role="status">Saved to reading list</div>
    <div role="progressbar" aria-valuenow="40">40% read</div>
    <div role="tablist"><span>Overview</span><span>Comments</span></div>
    <div aria-modal="true" data-state="closed"><p>Closed modal overlay text.</p></div>
    <main>
      <article>
        <h1>How Browser Engines Paint Frames</h1>
        <div class="share-buttons"><span>Share on X</span><span>Copy link</span></div>
        <p>The rendering pipeline turns HTML and CSS into pixels on screen sixty times per second.</p>
        <div class="newsletter-signup"><h3>Join our newsletter</h3><p>Weekly engineering articles.</p></div>
        <p>Layout computes geometry before paint records display items for the compositor.</p>
        <div aria-modal="true"><p>Open non-dialog callout remains readable.</p></div>
        <div class="related-posts"><h3>Related Posts</h3><p>Five unrelated articles to click next.</p></div>
        <div class="read-next"><p>Read next: Inside GPU Shaders.</p></div>
        <div class="author-card"><p>Alex writes about browser internals.</p></div>
      </article>
    </main>
  `);

  assert.deepEqual(blockTexts(window), [
    'How Browser Engines Paint Frames',
    'The rendering pipeline turns HTML and CSS into pixels on screen sixty times per second.',
    'Layout computes geometry before paint records display items for the compositor.',
    'Open non-dialog callout remains readable.',
  ]);
});

test('Negative test: legitimate articles ABOUT cookies (HTTP cookies, recipes, and has-cookie-banner wrappers) are NEVER skipped', () => {
  const httpCookies = page('https://docs.example.org/http-cookies', `
    <div class="has-cookie-banner">
      <article id="cookie-guide" class="cookie-article">
        <h1>How HTTP Cookies Work</h1>
        <p>HTTP cookies are small blocks of data created by a web server while a user is browsing.</p>
        <p>Browsers store cookies locally and send them back on future requests to the same origin.</p>
      </article>
      <div id="cookie-consent"><p>Accept cookies to continue.</p><button>Accept</button></div>
    </div>
  `);
  assert.deepEqual(blockTexts(httpCookies), [
    'How HTTP Cookies Work',
    'HTTP cookies are small blocks of data created by a web server while a user is browsing.',
    'Browsers store cookies locally and send them back on future requests to the same origin.',
  ]);

  const recipe = page('https://baking.example.org/chocolate-chip-cookies', `
    <div id="chocolate-chip-cookies" class="recipe-cookie-post">
      <h1>Best Chocolate Chip Cookies</h1>
      <p>Preheat the oven to 350 degrees Fahrenheit and line a baking sheet with parchment paper.</p>
      <p>Cream softened butter with brown sugar and granulated sugar until pale and fluffy.</p>
      <button>Print Recipe</button>
    </div>
  `);
  assert.deepEqual(blockTexts(recipe), [
    'Best Chocolate Chip Cookies',
    'Preheat the oven to 350 degrees Fahrenheit and line a baking sheet with parchment paper.',
    'Cream softened butter with brown sugar and granulated sugar until pale and fluffy.',
  ]);

  const privacyArticle = page('https://news.example.org/cookies-privacy', `
    <main>
      <section aria-label="Cookies and Privacy Overview">
        <h2>Understanding Browser Cookies</h2>
        <p>Cookies enable session state and personalization across web applications.</p>
        <p>SameSite and HttpOnly flags help protect session cookies from common attacks.</p>
      </section>
    </main>
  `);
  assert.deepEqual(blockTexts(privacyArticle), [
    'Understanding Browser Cookies',
    'Cookies enable session state and personalization across web applications.',
    'SameSite and HttpOnly flags help protect session cookies from common attacks.',
  ]);
});

// --- Closed vs Open <details> --------------------------------------------------------------------

test('Details elements: closed <details> keeps only its first <summary> and skips hidden body; open <details> reads everything', () => {
  const window = page('https://example.com/faq', `
    <main>
      <p>Frequently asked questions below.</p>
      <details>
        <summary>Closed section title.</summary>
        <summary>Duplicate second summary must stay hidden.</summary>
        Direct hidden text inside closed details.
        <p>Hidden answer paragraph inside closed details.</p>
      </details>
      <details open>
        <summary>Open section title.</summary>
        <p>Visible answer paragraph inside open details.</p>
      </details>
    </main>
  `);

  assert.deepEqual(blockTexts(window), [
    'Frequently asked questions below.',
    'Closed section title.',
    'Open section title.',
    'Visible answer paragraph inside open details.',
  ]);
});

// --- Word-range mapping & rebind safety on Shadow DOM and Same-Origin Iframe sentences -----------

test('Word ranges & rebind: wordRange, sentenceIntact, anchored, and relocate work cleanly inside open Shadow DOM', () => {
  const window = page('https://example.com/shadow-words', '<article-view></article-view>');
  const host = window.document.querySelector('article-view');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<p>Boats<sup>1</sup> left <span hidden>quietly</span>early, said the <b>harbour</b> master.</p>';

  const sentences = buildSentences(host, { skipIncompleteLast: false });
  assert.equal(sentences.length, 1);
  const [sentence] = sentences;
  assert.equal(sentence.text, 'Boats left early, said the harbour master.');
  assert.equal(anchored(sentence), true);
  assert.equal(sentenceIntact(sentence), true);

  const words = wordSpans(sentence.text, 'en').map((w) => wordRange(sentence, w.start, w.end)?.toString());
  assert.deepEqual(words, ['Boats', 'left', 'early', 'said', 'the', 'harbour', 'master']);

  // Redraw the paragraph inside the shadow root with the same text, then relocate.
  const p = sr.querySelector('p');
  p.replaceWith(p.cloneNode(true));
  assert.equal(anchored(sentence), false, 'old Range is detached after shadow redraw');
  assert.equal(sentenceIntact(sentence), false);

  const fresh = buildSentences(host, { skipIncompleteLast: false });
  const found = relocate(sentences, 0, 0, fresh);
  assert.equal(found.problem, undefined);
  assert.equal(anchored(found.sentences[0]), true);
  assert.equal(sentenceIntact(found.sentences[0]), true);
  const reboundWord = wordRange(found.sentences[0], sentence.text.indexOf('harbour'), sentence.text.indexOf('harbour') + 7);
  assert.equal(reboundWord?.toString(), 'harbour');
  assert.equal(reboundWord?.startContainer.getRootNode(), sr);
});

test('Word ranges & rebind: wordRange and anchored work inside same-origin iframes and detect iframe removal', () => {
  const window = page('https://example.com/frame-words', '<main><iframe id="doc-frame"></iframe></main>');
  const iframe = window.document.getElementById('doc-frame');
  iframe.contentDocument.body.innerHTML = '<p>Wild <i>swans</i> return to the valley.</p>';

  const sentences = buildSentences(window.document.querySelector('main'), { skipIncompleteLast: false, includeIframes: true });
  assert.equal(sentences.length, 1);
  const [sentence] = sentences;
  assert.equal(sentence.text, 'Wild swans return to the valley.');
  assert.equal(anchored(sentence), true);
  assert.equal(sentenceIntact(sentence), true);

  const words = wordSpans(sentence.text, 'en').map((w) => wordRange(sentence, w.start, w.end)?.toString());
  assert.deepEqual(words, ['Wild', 'swans', 'return', 'to', 'the', 'valley']);
  assert.equal(wordRange(sentence, 5, 10)?.startContainer.ownerDocument, iframe.contentDocument);

  // Removing the iframe from the parent page detaches the sentence.
  iframe.remove();
  assert.equal(anchored(sentence), false);
  assert.equal(sentenceIntact(sentence), false);
});

test('Gmail [data-message-id] fallback and Proton Mail direct body both work without .a3s.aiL or iframe', () => {
  const gmail = page('https://mail.google.com/mail/u/0/#inbox/msg2', `
    <div role="main">
      <div data-message-id="m-2">
        <div class="gH"><span>Sender Header</span></div>
        <p>Direct Gmail message body fallback works.</p>
        <div class="gmail_quote"><p>Quoted thread ignored.</p></div>
      </div>
    </div>
  `);
  assert.deepEqual(blockTexts(gmail), ['Direct Gmail message body fallback works.']);

  const proton = page('https://mail.proton.me/u/0/inbox/msg3', `
    <main>
      <div data-testid="message-content:body">
        <p>Direct Proton Mail body text without iframe.</p>
        <div class="protonmail_quote"><p>Quoted Proton text ignored.</p></div>
      </div>
    </main>
  `);
  assert.deepEqual(blockTexts(proton), ['Direct Proton Mail body text without iframe.']);
});

test('Custom-domain Substack publication is detected by markup and skips subscribe walls', () => {
  const window = page('https://essays.customdomain.org/p/hello-world', `
    <div class="post-header"><h1 class="post-title">Custom Domain Dispatch</h1></div>
    <div class="available-content">
      <div class="body markup">
        <p>Independent publishing works cleanly on custom domains.</p>
        <div class="subscribe-widget"><p>Enter your email to subscribe.</p></div>
      </div>
    </div>
  `);
  assert.equal(siteRule(window.location, window.document)?.name, 'substack');
  assert.deepEqual(blockTexts(window), [
    'Custom Domain Dispatch',
    'Independent publishing works cleanly on custom domains.',
  ]);
});

test('End-to-end content script: transitions cleanly across Shadow DOM and light DOM sentences with word highlighting', async () => {
  const bundle = (await build({
    entryPoints: ['src/content.js'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome116',
  })).outputFiles[0].text;

  const dom = new JSDOM(`<!doctype html><html lang="en"><body>
    <main>
      <shadow-story>
        <p slot="slotted">Light DOM slotted sentence.</p>
      </shadow-story>
    </main>
  </body></html>`, { url: 'https://example.com/shadow-e2e', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const host = window.document.querySelector('shadow-story');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<p>Shadow DOM opening sentence.</p><slot name="slotted"></slot>';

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
      onMessage: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
      sendMessage: async (m) => { messages.push(m); return m.type === 'cached' ? { index: -1 } : { ok: true }; },
      connect: () => ({ onDisconnect: { addListener() {} } }),
    },
    storage: {
      local: { get: async () => ({ settings: { engine: 'openai', openai: { model: 'gpt-4o-mini-tts' }, highlightWords: true, autoScroll: false } }), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  window.eval(bundle);

  const control = (action) => { for (const l of listeners) l({ type: 'control', action }, {}, () => {}); };
  const event = (value) => { for (const l of listeners) l({ type: 'tts-event', ...value }, {}, () => {}); };
  const spoken = () => messages.filter((m) => m.type === 'speak');
  const shown = (name) => window.CSS.highlights.get(`ai-reader-${name}`)?.ranges[0]?.toString() ?? null;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (check, what) => {
    for (const end = Date.now() + 5000; !check();) {
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
      await wait(10);
    }
  };

  try {
    control('toggle');
    await until(() => spoken().length === 1, 'first clip');
    const first = spoken()[0];
    assert.equal(first.text, 'Shadow DOM opening sentence.');
    event({ event: 'started', seq: first.seq });
    event({ event: 'words', seq: first.seq, source: 'estimate', words: wordSpans(first.text, 'en').map((w, i) => ({ ...w, time: i * 0.5, endTime: i * 0.5 + 0.4 })) });
    event({ event: 'progress', seq: first.seq, time: 0.6, duration: 2 });
    assert.equal(shown('word'), 'DOM');

    // Advance from ShadowRoot sentence to Light DOM slotted sentence (crossing root trees).
    event({ event: 'ended', seq: first.seq });
    await until(() => spoken().length === 2, 'second clip');
    const second = spoken()[1];
    assert.equal(second.text, 'Light DOM slotted sentence.');
    event({ event: 'started', seq: second.seq });
    assert.equal(shown('sentence'), 'Light DOM slotted sentence.');
  } finally {
    control('stop');
    dom.window.close();
  }
});

test('Live-site hardening: GitHub React issue title, DevSite/MDN/Docsy docs chrome, and publisher widgets', () => {
  // 1. GitHub React issue view (<bdi data-testid="issue-title"> inside <h1>, excluding sticky duplicate).
  const gh = page('https://github.com/org/repo/issues/42', `
    <div data-testid="issue-header">
      <h1><bdi data-testid="issue-title">Configurable local server settings</bdi></h1>
    </div>
    <div data-testid="issue-metadata-sticky">
      <bdi data-testid="issue-title-sticky">Configurable local server settings</bdi>
    </div>
    <div data-testid="issue-body"><div class="markdown-body"><p>Detailed issue body.</p></div></div>
  `);
  assert.deepEqual(blockTexts(gh), ['Configurable local server settings', 'Detailed issue body.']);

  // 2. Google DevSite (web.dev / developer.chrome.com) skips top banner and legal footer.
  const devsite = page('https://web.dev/articles/shadowdom', `
    <main role="main">
      <devsite-banner><p>Register for Chrome Dev Summit!</p></devsite-banner>
      <article><h1>Shadow DOM v1</h1><p>Encapsulation for web components.</p></article>
      <devsite-content-footer class="nocontent"><p>Google Developers Site Policies.</p></devsite-content-footer>
    </main>
  `);
  assert.deepEqual(blockTexts(devsite), ['Shadow DOM v1', 'Encapsulation for web components.']);

  // 3. MDN skips section.article-footer ("Help improve MDN").
  const mdn = page('https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot', `
    <main>
      <h1>ShadowRoot</h1>
      <p>The ShadowRoot interface represents the root node of a DOM subtree.</p>
      <section class="content-section article-footer"><h2>Help improve MDN</h2><p>This page was last modified on Dec 1.</p></section>
    </main>
  `);
  assert.deepEqual(blockTexts(mdn), ['ShadowRoot', 'The ShadowRoot interface represents the root node of a DOM subtree.']);

  // 4. Docsy / Kubernetes skips #pre-footer / .feedback--prompt.
  const k8s = page('https://kubernetes.io/docs/concepts/overview/', `
    <main>
      <div class="td-content">
        <h1>Overview</h1>
        <p>Kubernetes is a portable, extensible platform.</p>
        <div id="pre-footer"><p class="feedback--prompt">Was this page helpful?</p></div>
      </div>
    </main>
  `);
  assert.deepEqual(blockTexts(k8s), ['Overview', 'Kubernetes is a portable, extensible platform.']);

  // 5. The Guardian, Ars Technica, DEV.to, and TechCrunch skip promotional/most-read chrome.
  const guardian = page('https://www.theguardian.com/technology/story', `
    <article><h1>Main headline</h1><p>Real reporting paragraph.</p><gu-island><a href="#share">Share</a></gu-island></article>
  `);
  assert.deepEqual(blockTexts(guardian), ['Main headline', 'Real reporting paragraph.']);

  const ars = page('https://arstechnica.com/cars/2026/12/test/', `
    <article><h1>Rivian R2 review</h1><p>The SUV handles well.</p><div id="most-read"><ol><li>Other headline</li></ol></div></article>
  `);
  assert.deepEqual(blockTexts(ars), ['Rivian R2 review', 'The SUV handles well.']);

  const devto = page('https://dev.to/devteam/hiring-123', `
    <article id="article-show-container">
      <h1>Hiring a Community Manager</h1>
      <p>Join our team today.</p>
      <div class="crayons-billboard"><p>Promoted sponsor message.</p></div>
    </article>
  `);
  assert.deepEqual(blockTexts(devto), ['Hiring a Community Manager', 'Join our team today.']);

  const tc = page('https://techcrunch.com/2026/12/10/ai-news/', `
    <main><article>
      <h1>AI news story</h1>
      <p>Engineers published an open letter.</p>
      <div class="wp-block-tc23-event-promo"><p>Get an Early Peek at TechCrunch Disrupt.</p></div>
    </article></main>
  `);
  assert.deepEqual(blockTexts(tc), ['AI news story', 'Engineers published an open letter.']);
});

test('Same-origin iframe highlighting registers CSS.highlights and <style> inside the iframe document and cleans up on stop', async () => {
  const bundle = (await build({
    entryPoints: ['src/content.js'],
    bundle: true,
    format: 'iife',
    target: 'chrome116',
    write: false,
  })).outputFiles[0].text;

  const dom = new JSDOM('<!doctype html><html><head></head><body><main><iframe id="doc-frame" width="600" height="400"></iframe></main></body></html>', {
    url: 'https://example.test/embed',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const iframe = window.document.getElementById('doc-frame');
  iframe.getBoundingClientRect = () => ({ width: 600, height: 400, top: 0, left: 0, right: 600, bottom: 400 });
  const frameWin = iframe.contentWindow;
  const frameDoc = iframe.contentDocument;
  frameDoc.open();
  frameDoc.write('<!doctype html><html><head></head><body><p>Inside iframe sentence.</p></body></html>');
  frameDoc.close();

  const makeHighlightClass = () => class {
    constructor(...ranges) { this.ranges = ranges; }
    add(range) { if (!this.ranges.includes(range)) this.ranges.push(range); return this; }
    delete(range) { const at = this.ranges.indexOf(range); if (at >= 0) this.ranges.splice(at, 1); return at >= 0; }
  };
  window.structuredClone = structuredClone;
  window.CSS = { highlights: new Map() };
  window.Highlight = makeHighlightClass();
  frameWin.CSS = { highlights: new Map() };
  frameWin.Highlight = makeHighlightClass();
  frameWin.Range.prototype.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 10, right: 200, width: 190, height: 20 });
  frameWin.Range.prototype.getClientRects = () => [frameWin.Range.prototype.getBoundingClientRect()];

  const listeners = new Set();
  const messages = [];
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
      sendMessage: async (m) => { messages.push(m); return m.type === 'cached' ? { index: -1 } : { ok: true }; },
      connect: () => ({ onDisconnect: { addListener() {} } }),
    },
    storage: {
      local: { get: async () => ({ settings: { engine: 'openai', openai: { model: 'gpt-4o-mini-tts' }, highlightWords: true, autoScroll: false } }), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  window.eval(bundle);

  const control = (action) => { for (const l of listeners) l({ type: 'control', action }, {}, () => {}); };
  const spoken = () => messages.filter((m) => m.type === 'speak');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (check, what) => {
    for (const end = Date.now() + 5000; !check();) {
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
      await wait(10);
    }
  };

  try {
    control('toggle');
    await until(() => spoken().length === 1, 'iframe clip');
    assert.equal(spoken()[0].text, 'Inside iframe sentence.');
    assert.equal(frameWin.CSS.highlights.get('ai-reader-sentence')?.ranges[0]?.toString(), 'Inside iframe sentence.');
    assert.equal(window.CSS.highlights.has('ai-reader-sentence'), false, 'top document registry does not receive iframe range');
    assert.ok([...frameDoc.head.querySelectorAll('style')].some((s) => s.textContent.includes('::highlight(ai-reader-sentence)')), 'iframe document receives highlight stylesheet');

    control('stop');
    assert.equal(frameWin.CSS.highlights.has('ai-reader-sentence'), false, 'iframe highlights cleared on stop');
  } finally {
    control('stop');
    dom.window.close();
  }
});
