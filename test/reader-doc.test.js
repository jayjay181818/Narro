import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { blockKind, isReaderDocId, readerBlocks, readerDocId, readerDocOf, renderDoc, MAX_READER_CHARS } from '../src/reader-doc.js';

const page = (body) => new JSDOM(`<!doctype html><html><body>${body}</body></html>`).window.document;
const ID = '0123456789abcdef0123456789abcdef';

test('reader view: a page\'s blocks as plain text, with what each is', () => {
  const doc = page('<h2>Title</h2><p>First <b>bold</b>   paragraph.</p><ul><li>One</li><li><p>Two</p></li></ul><blockquote><p>Said.</p></blockquote><dl><dd>Def</dd></dl><td>cell</td>');
  const els = [...doc.querySelectorAll('h2, p, li, dd')];
  assert.deepEqual(els.map(blockKind), ['h2', 'p', 'li', 'li', 'li', 'quote', 'li'], 'a paragraph in a list item is an item');
  const { blocks, truncated } = readerBlocks([
    { el: doc.querySelector('h2'), text: '  Title ' },
    { el: doc.querySelector('p'), text: 'First \n bold   paragraph.' },
    { el: doc.querySelector('li'), text: '— ' }, // nothing to read
  ]);
  assert.deepEqual(blocks, [{ kind: 'h2', text: 'Title' }, { kind: 'p', text: 'First bold paragraph.' }]);
  assert.equal(truncated, false);
});

test('reader view: a very long page is cut short, and says so', () => {
  const el = page('<p>x</p>').querySelector('p');
  const big = 'words '.repeat(MAX_READER_CHARS / 10).trim(); // over half the limit
  const { blocks, truncated } = readerBlocks([{ el, text: big }, { el, text: big }, { el, text: big }]);
  assert.equal(blocks.length, 1, 'the next block would pass the limit');
  assert.equal(truncated, true);
});

test('reader view: a kept document is checked before it is shown', () => {
  assert.equal(readerDocOf(null), null);
  assert.equal(readerDocOf({ id: 'nope', blocks: [{ kind: 'p', text: 'x' }] }), null, 'an id of the right shape only');
  assert.equal(readerDocOf({ id: ID, blocks: [] }), null, 'something to show');
  assert.equal(readerDocOf({ id: ID, blocks: 'p' }), null);
  const doc = readerDocOf({
    id: ID,
    url: 'javascript:alert(1)',
    title: '  A   title  ',
    lang: 'en"><script>',
    blocks: [{ kind: 'script', text: 'Kind not known.' }, { kind: 'h1', text: 7 }, { kind: 'li', text: ' Item ' }, null],
    truncated: 'yes',
  });
  assert.deepEqual(doc, { id: ID, url: '', title: 'A title', lang: '', blocks: [{ kind: 'p', text: 'Kind not known.' }, { kind: 'li', text: 'Item' }], truncated: false });
  assert.equal(readerDocOf({ id: ID, url: 'https://example.com/a?b#c', lang: 'pt-BR', blocks: [{ kind: 'p', text: 'x' }] }).url, 'https://example.com/a?b#c');
  assert.equal(readerDocOf({ id: ID, url: 'file:///C:/notes.html', blocks: [{ kind: 'p', text: 'x' }] }).url, 'file:///C:/notes.html');
  assert.equal(readerDocOf({ id: ID, lang: 'pt-BR', blocks: [{ kind: 'p', text: 'x' }] }).lang, 'pt-BR');
});

test('reader view: the same page always has the same id, whatever its #fragment', async () => {
  const a = await readerDocId('https://example.com/story?id=4#part-2');
  assert.ok(isReaderDocId(a));
  assert.equal(a, await readerDocId('https://example.com/story?id=4'));
  assert.notEqual(a, await readerDocId('https://example.com/story?id=5'));
  assert.ok(!isReaderDocId('../options.html'));
  await assert.rejects(readerDocId('not an address'));
});

test('reader view: shown as text only, each block in its own direction, list items in lists', () => {
  const d = page('<article></article>');
  const article = d.querySelector('article');
  renderDoc(readerDocOf({
    id: ID,
    title: 'Page title — Site',
    blocks: [
      { kind: 'p', text: 'An <img src=x onerror="alert(1)"> paragraph & <a href="https://x">link</a>.' },
      { kind: 'li', text: 'One' }, { kind: 'li', text: 'Two' },
      { kind: 'h2', text: 'Part' },
      { kind: 'li', text: 'Three' },
      { kind: 'quote', text: 'مرحبا بالعالم.' },
    ],
  }), article);
  assert.equal(article.querySelectorAll('img, a, script').length, 0, 'markup in the text stays text');
  assert.equal(article.querySelector('p').textContent, 'An <img src=x onerror="alert(1)"> paragraph & <a href="https://x">link</a>.');
  assert.deepEqual([...article.children].map((el) => el.tagName), ['H1', 'P', 'UL', 'H2', 'UL', 'BLOCKQUOTE']);
  assert.equal(article.querySelector('h1').textContent, 'Page title — Site', 'the title, as the text has none');
  assert.deepEqual([...article.querySelectorAll('ul')].map((ul) => ul.children.length), [2, 1]);
  assert.ok([...article.querySelectorAll('h1, p, li')].every((el) => el.dir === 'auto'));
  assert.equal(article.querySelector('blockquote p').textContent, 'مرحبا بالعالم.');
});

test('reader view: no second title when the text starts with one', () => {
  const article = page('<article></article>').querySelector('article');
  renderDoc(readerDocOf({ id: ID, title: 'The story | News site', blocks: [{ kind: 'h2', text: 'The story' }, { kind: 'p', text: 'Text.' }] }), article);
  assert.deepEqual([...article.children].map((el) => el.tagName), ['H2', 'P']);
  renderDoc(readerDocOf({ id: ID, title: 'Other', blocks: [{ kind: 'h1', text: 'Heading' }, { kind: 'p', text: 'Text.' }] }), article);
  assert.deepEqual([...article.children].map((el) => el.tagName), ['H1', 'P'], 'drawn again from scratch');
});
