import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { isPdfUrl, pageBlocks, pageLines, parsePageRange, pdfSentences } from '../src/pdf-text.js';
import { extractPdfText, fetchPdf } from '../src/pdf-extract.js';
import { chunkEnd, chunkText } from '../src/chunks.js';
import { makePdf } from './pdf-fixture.js';

// A text item as PDF.js gives it.
const item = (str, x, y, { size = 12, width = str.length * size * 0.5, eol = false } = {}) => ({ str, transform: [size, 0, 0, size, x, y], width, height: size, hasEOL: eol });

test('PDF addresses are recognized by their path', () => {
  assert.equal(isPdfUrl('https://example.com/papers/a.PDF?download=1'), true);
  assert.equal(isPdfUrl('https://example.com/pdf/viewer'), false);
  assert.equal(isPdfUrl('not a url'), false);
});

test('page ranges: single pages, ranges, open ends, all, in order and once each', () => {
  assert.deepEqual(parsePageRange('', 4), [1, 2, 3, 4]);
  assert.deepEqual(parsePageRange('all', 3), [1, 2, 3]);
  assert.deepEqual(parsePageRange('3, 1-2, 2', 5), [1, 2, 3]);
  assert.deepEqual(parsePageRange('4-', 6), [4, 5, 6]);
  assert.deepEqual(parsePageRange('-2', 6), [1, 2]);
  assert.deepEqual(parsePageRange('2–3', 6), [2, 3], 'an en dash works too');
  assert.throws(() => parsePageRange('0', 5), RangeError);
  assert.throws(() => parsePageRange('7', 5), /There's no page 7: the PDF has 5/);
  assert.throws(() => parsePageRange('4-2', 5), /runs backwards/);
  assert.throws(() => parsePageRange('two', 5), /isn't a page number/);
  assert.throws(() => parsePageRange(',', 5), /No pages/);
  assert.throws(() => parsePageRange('1', 0), /no pages/);
});

test('page ranges by printed label', () => {
  const labels = ['i', 'ii', '1', '2', 'A-1'];
  assert.deepEqual(parsePageRange('ii-2', 5, { labels, by: 'label' }), [2, 3, 4]);
  assert.deepEqual(parsePageRange('1', 5, { labels, by: 'label' }), [3], 'label 1 is the third page');
  assert.deepEqual(parsePageRange('A-1', 5, { labels, by: 'label' }), [5], 'a label with a dash is not a range');
  assert.throws(() => parsePageRange('iii', 5, { labels, by: 'label' }), /no page labelled "iii"/);
  assert.deepEqual(parsePageRange('1', 5, { labels }), [1], 'by place unless asked');
});

test('lines join pieces on one baseline, with spaces only where there is a gap', () => {
  const lines = pageLines([
    item('Hel', 72, 700, { width: 18 }), item('lo', 90, 700, { width: 12 }), item('world', 106, 700),
    item('Next line', 72, 686),
    { type: 'beginMarkedContent' },
  ]);
  assert.deepEqual(lines.map((l) => l.text), ['Hello world', 'Next line']);
});

test('paragraphs come from gaps between lines; hyphenated words and page numbers are mended', () => {
  const blocks = pageBlocks([
    item('The first paragraph has an exam-', 72, 700),
    item('ple of hyphenation across lines.', 72, 686),
    item('A second paragraph starts after', 72, 650),
    item('a larger gap. It has two sentences.', 72, 636),
    item('7', 300, 40),
  ]);
  assert.deepEqual(blocks, [
    'The first paragraph has an example of hyphenation across lines.',
    'A second paragraph starts after a larger gap. It has two sentences.',
  ]);
});

test('sentences keep their page, and a paragraph carried over a page break reads as one', () => {
  const sentences = pdfSentences([
    { page: 2, blocks: ['Title', 'This paragraph runs on to the'] },
    { page: 3, blocks: ['next page without a break. Then it ends.', 'New paragraph here.'] },
  ]);
  assert.deepEqual(sentences.map((s) => [s.text, s.blockIndex, s.page]), [
    ['Title', 0, 2],
    ['This paragraph runs on to the next page without a break.', 1, 2],
    ['Then it ends.', 1, 3],
    ['New paragraph here.', 2, 3],
  ]);
  // They group into clips as a web page's sentences do.
  assert.equal(chunkText(sentences, 1, chunkEnd(sentences, 1)), 'This paragraph runs on to the next page without a break. Then it ends.');
});

// --- With PDF.js, on synthetic PDFs ------------------------------------------------------------

const book = () => makePdf([
  [[200, 400, 24, 'A Short Book']],
  [
    [72, 700, 12, 'Chapter one begins here. The text runs on to a sec-'],
    [72, 686, 12, 'ond line of the same paragraph.'],
    [72, 650, 12, 'Another paragraph (with brackets) follows.'],
    [300, 40, 10, '2'],
  ],
  [
    [72, 700, 12, 'Chapter two is on the last page.'],
    [300, 40, 10, 'Page 3 of 3'],
  ],
], { labels: '0 << /S /r >> 1 << /S /D >>' });

test('PDF.js reads a synthetic PDF into a reading list with pages and labels', async () => {
  const result = await extractPdfText(book());
  assert.equal(result.numPages, 3);
  assert.deepEqual(result.labels, ['i', '1', '2']);
  assert.deepEqual(result.pages.map((p) => [p.page, p.label]), [[1, 'i'], [2, '1'], [3, '2']]);
  assert.deepEqual(result.sentences.map((s) => [s.text, s.page]), [
    ['A Short Book', 1],
    ['Chapter one begins here.', 2],
    ['The text runs on to a second line of the same paragraph.', 2],
    ['Another paragraph (with brackets) follows.', 2],
    ['Chapter two is on the last page.', 3],
  ]);
});

test('PDF.js reads just the pages asked for, by place or label', async () => {
  const byPlace = await extractPdfText(book(), { pages: '3' });
  assert.deepEqual(byPlace.sentences.map((s) => s.page), [3]);
  const byLabel = await extractPdfText(book(), { pages: '1', by: 'label' });
  assert.deepEqual([...new Set(byLabel.sentences.map((s) => s.page))], [2]);
  await assert.rejects(extractPdfText(book(), { pages: '9' }), (error) => error.code === 'range');
});

test('PDF errors say what is wrong', async () => {
  await assert.rejects(extractPdfText(new TextEncoder().encode('not a pdf at all')), (error) => error.code === 'invalid');
  await assert.rejects(extractPdfText(makePdf([[]])), (error) => error.code === 'no-text' && /scanned/.test(error.message));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(extractPdfText(book(), { signal: controller.signal }), (error) => error.code === 'cancelled');
  await assert.rejects(fetchPdf('javascript:alert(1)'), (error) => error.code === 'invalid');
});

test('a PDF is fetched from an address and refused when too large', async () => {
  globalThis.fetch = async () => new Response(book(), { status: 200, headers: { 'content-type': 'application/pdf' } });
  const bytes = await fetchPdf('https://example.test/book.pdf');
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 5)), '%PDF-');
  globalThis.fetch = async () => new Response('x', { status: 200, headers: { 'content-length': String(200 * 1024 * 1024) } });
  await assert.rejects(fetchPdf('https://example.test/huge.pdf'), (error) => error.code === 'too-large');
  globalThis.fetch = async () => new Response('', { status: 404 });
  await assert.rejects(fetchPdf('https://example.test/missing.pdf'), (error) => error.code === 'fetch');
});

test('a PDF from a site that refuses requests with cookies is fetched again without them', async () => {
  const modes = [];
  globalThis.fetch = async (_url, init) => {
    modes.push(init.credentials);
    if (init.credentials === 'include') throw new TypeError('Failed to fetch');
    return new Response(book(), { status: 200 });
  };
  await fetchPdf('https://example.test/book.pdf');
  assert.deepEqual(modes, ['include', 'omit']);
  modes.length = 0;
  globalThis.fetch = async (_url, init) => { modes.push(init.credentials); throw new TypeError('Failed to fetch'); };
  await assert.rejects(fetchPdf('https://example.test/book.pdf'), (error) => error.code === 'fetch');
  assert.deepEqual(modes, ['include', 'omit']);
});

// --- Size limit on a body that doesn't say its length -------------------------------------------


const nodeFetch = globalThis.fetch; // the tests above replace fetch; these use a real server

// A server that answers without Content-Length. `body(res, state)` writes the answer; state.written
// counts what it has handed to the socket, and state.closed says the client went away.
async function chunkedServer(body) {
  const state = { written: 0, closed: false };
  const server = http.createServer((req, res) => {
    res.on('close', () => (state.closed = true));
    res.writeHead(200, { 'content-type': 'application/pdf' });
    body(res, state);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/doc.pdf`, state, close: () => { server.closeAllConnections(); server.close(); } };
}

// Writes 64 KB pieces for as long as the client reads them, without end.
const endless = (res, state) => {
  const piece = Buffer.alloc(64 * 1024, 0x20);
  const pump = () => {
    while (!state.closed) {
      state.written += piece.length;
      if (!res.write(piece)) return res.once('drain', pump);
    }
  };
  pump();
};

test('a body with no length is cut off at the limit, not read to the end first', { timeout: 20000 }, async () => {
  globalThis.fetch = nodeFetch;
  const server = await chunkedServer(endless);
  try {
    const limit = 1024 * 1024;
    await assert.rejects(fetchPdf(server.url, { maxBytes: limit }), (error) => error.code === 'too-large');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(server.state.closed, 'the download was stopped');
    // What the server got rid of: the limit, plus what the sockets buffer on the way.
    assert.ok(server.state.written < limit + 16 * 1024 * 1024, `${server.state.written} bytes written`);
  } finally {
    server.close();
  }
});

test('a body with no length under the limit is read whole; a cancel or a dropped connection part-way says which', { timeout: 20000 }, async () => {
  globalThis.fetch = nodeFetch;
  const pdf = book();
  const whole = await chunkedServer((res) => {
    res.write(pdf.subarray(0, 100));
    setTimeout(() => res.end(pdf.subarray(100)), 20);
  });
  try {
    const bytes = await fetchPdf(whole.url, { maxBytes: pdf.byteLength });
    assert.deepEqual(bytes, pdf);
    await assert.rejects(fetchPdf(whole.url, { maxBytes: pdf.byteLength - 1 }), (error) => error.code === 'too-large');
  } finally {
    whole.close();
  }

  const dropped = await chunkedServer((res) => {
    res.write(pdf.subarray(0, 100));
    setTimeout(() => res.destroy(), 20);
  });
  try {
    await assert.rejects(fetchPdf(dropped.url), (error) => error.code === 'fetch' && /part-way/.test(error.message));
  } finally {
    dropped.close();
  }

  const slow = await chunkedServer(endless);
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(fetchPdf(slow.url, { signal: controller.signal }), (error) => error.code === 'cancelled');
  } finally {
    slow.close();
  }
});
