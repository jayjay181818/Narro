import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { pdfBlocks, pdfName, pdfProblem, setUpPdf, siteOf } from '../src/reader-pdf.js';

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('a PDF read as sentences comes back as paragraphs, each on the page it starts on', () => {
  const { blocks, truncated } = pdfBlocks({
    sentences: [
      { text: 'The first page.', blockIndex: 0, page: 1 },
      { text: 'It has two   sentences.', blockIndex: 0, page: 1 },
      { text: 'A paragraph running on', blockIndex: 1, page: 1 },
      { text: 'over the page.', blockIndex: 1, page: 2 },
      { text: 'Page two.', blockIndex: 2, page: 2 },
      { text: '   ', blockIndex: 3, page: 2 },
    ],
  });
  assert.deepEqual(blocks, [
    { kind: 'p', text: 'The first page. It has two sentences.', page: 1 },
    { kind: 'p', text: 'A paragraph running on over the page.', page: 1 },
    { kind: 'p', text: 'Page two.', page: 2 },
  ]);
  assert.equal(truncated, false);
  const cut = pdfBlocks({ sentences: [{ text: 'a'.repeat(8), blockIndex: 0, page: 1 }, { text: 'b'.repeat(8), blockIndex: 1, page: 1 }] }, { maxChars: 10 });
  assert.deepEqual(cut, { blocks: [{ kind: 'p', text: 'aaaaaaaa', page: 1 }], truncated: true });
  assert.deepEqual(pdfBlocks({}), { blocks: [], truncated: false });
});

test("a PDF's name and site come from its address", () => {
  assert.equal(pdfName('https://example.com/papers/Annual%20report.pdf?x=1'), 'Annual report');
  assert.equal(pdfName('https://example.com/'), 'example.com');
  assert.equal(pdfName('not a url'), '');
  assert.equal(siteOf('https://docs.example.com:8443/a/b.pdf'), 'https://docs.example.com/*');
});

test('each reason a PDF did not open is said in plain words', () => {
  assert.match(pdfProblem({ code: 'password' }), /locked with a password, and Narro can't open locked PDFs yet/);
  assert.match(pdfProblem({ code: 'no-text' }), /scanned pictures of text/);
  assert.match(pdfProblem({ code: 'local-file' }), /Or choose it with Choose a PDF file: it stays on this computer/);
  assert.match(pdfProblem({ code: 'denied', site: 'https://example.com/*' }), /wasn't given access to example\.com/);
  assert.equal(pdfProblem({ code: 'too-large', error: 'The PDF is over 100 MB.' }), "The PDF is over 100 MB. Narro can't open PDFs that large.");
  assert.equal(pdfProblem({ code: 'cancelled' }), 'Stopped.');
  assert.equal(pdfProblem({ error: 'Something odd.' }), "This PDF couldn't be opened: Something odd.");
});

// The reader page's PDF panel, over a fake offscreen document (`answer` gives what 'pdf-read' says).
function readerPage({ search = '?pdf', granted = false, grant = true, fileAccess = true, answer }) {
  const html = readFileSync(new URL('../src/reader.html', import.meta.url), 'utf8').replace(/<script[^>]*><\/script>/g, '');
  // (An https address: JSDOM's history can't move within a chrome-extension: one.)
  const dom = new JSDOM(html, { url: `https://narro.test/reader.html${search}` });
  const { window } = dom;
  const record = { sent: [], asked: [], said: [], shown: [], loading: [], started: [], revoked: [], tabs: [] };
  const origins = new Set(granted ? ['https://example.com/*'] : []);
  window.chrome = {
    runtime: { id: 'narro' },
    extension: { isAllowedFileSchemeAccess: (answer) => answer(fileAccess) },
    tabs: { create: async (props) => record.tabs.push(props) },
    permissions: {
      contains: async ({ origins: [o] }) => origins.has(o),
      request: async ({ origins: [o] }) => {
        record.asked.push(o);
        if (grant) origins.add(o);
        return grant;
      },
    },
  };
  Object.assign(globalThis, {
    document: window.document, history: window.history, chrome: window.chrome,
    addEventListener: window.addEventListener.bind(window),
  });
  URL.createObjectURL = () => 'blob:chrome-extension://narro/1';
  URL.revokeObjectURL = (url) => record.revoked.push(url);
  const send = async (msg) => {
    record.sent.push(msg);
    return msg.type === 'pdf-read' ? answer(msg, origins) : {};
  };
  const params = new URLSearchParams(search);
  const ready = setUpPdf({ url: params.get('pdf') ?? '', file: params.get('pdf-file') ?? '', read: params.get('read') ?? '' }, {
    send,
    say: (text) => record.said.push(text),
    loading: (on) => record.loading.push(on),
    startReading: (mode) => record.started.push(mode),
    show: async (doc, how) => record.shown.push({ doc, how }),
  });
  return { window, $: (s) => window.document.querySelector(s), record, ready };
}

const BOOK = { sentences: [{ text: 'Hello from the PDF.', blockIndex: 0, page: 1 }] };

test("a web PDF Narro can't download asks for access to its site on a click, then opens and reads", async () => {
  const page = readerPage({
    search: `?pdf=${encodeURIComponent('https://example.com/r.pdf')}&read=toggle`,
    answer: (msg, origins) => (origins.has('https://example.com/*') ? BOOK : { error: "The PDF couldn't be downloaded (Failed to fetch).", code: 'fetch' }),
  });
  assert.equal(await page.ready, 'needs-access', page.record.said.join(' / '));
  assert.equal(page.$('#pdf-access').hidden, false);
  assert.equal(page.$('#pdf-allow').textContent, 'Allow access to example.com');
  assert.equal(page.$('#pdf-access-text').textContent, 'Narro needs your permission to download PDFs from example.com.');
  assert.equal(page.record.loading.at(-1), false, 'reading is not held back meanwhile');
  assert.deepEqual(page.record.started, []);

  page.$('#pdf-allow').click();
  await wait(5);
  assert.deepEqual(page.record.asked, ['https://example.com/*']);
  assert.deepEqual(page.record.shown.map(({ doc, how }) => [doc.title, doc.url, doc.blocks, how.source]), [
    ['r', 'https://example.com/r.pdf', [{ kind: 'p', text: 'Hello from the PDF.', page: 1 }], ''],
  ]);
  assert.equal(page.$('#reader-pdf').hidden, true, 'the panel makes way for the text');
  assert.deepEqual(page.record.started, ['toggle'], 'Read on the PDF tab carries on here');
  assert.equal(page.window.location.search, `?pdf=${encodeURIComponent('https://example.com/r.pdf')}`);
});

test('a site already allowed is not asked again: the download problem is said', async () => {
  const page = readerPage({
    search: `?pdf=${encodeURIComponent('https://example.com/gone.pdf')}`,
    granted: true,
    answer: () => ({ error: "The PDF couldn't be downloaded (404).", code: 'fetch' }),
  });
  assert.equal(await page.ready, 'fetch');
  assert.equal(page.$('#pdf-access').hidden, true);
  assert.match(page.record.said.at(-1), /^The PDF couldn't be downloaded \(404\)\. Check the address/);
});

test('refusing access says what else to do', async () => {
  const page = readerPage({
    search: `?pdf=${encodeURIComponent('https://example.com/r.pdf')}`,
    grant: false,
    answer: () => ({ error: 'x', code: 'fetch' }),
  });
  await page.ready;
  page.$('#pdf-allow').click();
  await wait(5);
  assert.match(page.record.said.at(-1), /wasn't given access to example\.com.*choose the file instead/);
});

test('a file:// address opens like a web one when Chrome lets Narro read it (its tab\'s button was pressed)', async () => {
  const page = readerPage({ search: `?pdf=${encodeURIComponent('file:///C:/Papers/notes.pdf')}&read=toggle`, answer: () => BOOK });
  assert.equal(await page.ready, 'shown');
  assert.deepEqual(page.record.sent.map((m) => m.url), ['file:///C:/Papers/notes.pdf']);
  assert.deepEqual(page.record.shown.map(({ doc }) => [doc.title, doc.url]), [['notes', 'file:///C:/Papers/notes.pdf']]);
  assert.deepEqual(page.record.started, ['toggle']);
});

test("a file:// address Narro can't read points to the picker, or to Chrome's file URL switch when it's off", async () => {
  const refused = () => ({ error: "The PDF couldn't be downloaded (Failed to fetch).", code: 'fetch' });
  const search = `?pdf=${encodeURIComponent('file:///C:/Papers/notes.pdf')}`;
  let page = readerPage({ search, answer: refused });
  assert.equal(await page.ready, 'local-file');
  assert.match(page.record.said.at(-1), /only after you press Narro's button on that PDF's own tab\. Or choose it with Choose a PDF file/);
  assert.equal(page.$('#pdf-access').hidden, true);
  assert.deepEqual(page.record.asked, [], 'no site access is asked for');

  page = readerPage({ search, fileAccess: false, answer: refused });
  assert.equal(await page.ready, 'file-access');
  assert.equal(page.$('#pdf-access').hidden, false);
  assert.match(page.$('#pdf-access-text').textContent, /turn on “Allow access to file URLs” on Narro's details page/);
  assert.equal(page.$('#pdf-allow').textContent, "Open Narro's details page");
  page.$('#pdf-allow').click();
  await wait(5);
  assert.deepEqual(page.record.tabs, [{ url: 'chrome://extensions/?id=narro' }]);
  assert.deepEqual(page.record.asked, []);
});

test('a chosen file is read from a blob: address that is let go afterwards; the page remembers only its name', async () => {
  const page = readerPage({ answer: () => BOOK });
  assert.equal(await page.ready, '');
  const input = page.$('#pdf-file');
  const file = new page.window.File(['%PDF'], 'Field notes.pdf', { type: 'application/pdf' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new page.window.Event('change'));
  await wait(5);
  assert.deepEqual(page.record.sent.map((m) => [m.type, m.url]), [['pdf-read', 'blob:chrome-extension://narro/1']], page.record.said.join(' / '));
  assert.deepEqual(page.record.revoked, ['blob:chrome-extension://narro/1']);
  assert.deepEqual(page.record.shown.map(({ doc, how }) => [doc.title, doc.url, how.source]), [['Field notes', '', 'Field notes.pdf']]);
  assert.equal(page.window.location.search, `?pdf-file=${encodeURIComponent('Field notes.pdf')}`);
});

test('after a reload, the page asks for the same file again', async () => {
  const page = readerPage({ search: `?pdf-file=${encodeURIComponent('Field notes.pdf')}`, answer: () => BOOK });
  await page.ready;
  assert.equal(page.record.said.at(-1), "Choose “Field notes.pdf” again to read it: Narro doesn't keep files.");
});

test('Cancel stops the read in the offscreen document, and its late answer is dropped', async () => {
  let finish;
  const page = readerPage({
    search: `?pdf=${encodeURIComponent('https://example.com/big.pdf')}`,
    granted: true,
    answer: () => new Promise((resolve) => { finish = resolve; }),
  });
  await wait(5);
  assert.equal(page.$('#pdf-progress').hidden, false);
  assert.equal(page.$('#pdf-progress-text').textContent, 'Reading the PDF…');
  assert.equal(page.record.loading.at(-1), true, 'reading waits for the text meanwhile');
  const { requestId } = page.record.sent[0];
  page.$('#pdf-cancel').click();
  assert.deepEqual(page.record.sent.at(-1), { type: 'pdf-cancel', requestId });
  assert.equal(page.record.said.at(-1), 'Stopped.');
  assert.equal(page.record.loading.at(-1), false);
  finish(BOOK);
  assert.equal(await page.ready, 'replaced');
  assert.deepEqual(page.record.shown, []);
});

test('a password-protected or scanned PDF says why it can\'t be shown', async () => {
  for (const [code, words] of [['password', /locked with a password/], ['no-text', /scanned pictures/]]) {
    const page = readerPage({ search: `?pdf=${encodeURIComponent('https://example.com/r.pdf')}`, granted: true, answer: () => ({ error: 'x', code }) });
    assert.equal(await page.ready, code);
    assert.match(page.record.said.at(-1), words);
    assert.equal(page.$('#reader-pdf').hidden, false, 'the panel stays, to choose another');
  }
});
