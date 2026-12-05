import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
const { document } = dom.window;
const { buildSentences, sentencesIn } = await import('../src/text.js');
const { anchored, relocate } = await import('../src/rebind.js');
const { sentenceIntact } = await import('../src/word-ranges.js');

// Messages as a chat draws them: [{ key, html }], each a root of its own.
function chat(messages) {
  document.body.innerHTML = messages.map(({ key, html }) => `<div data-key="${key ?? ''}">${html}</div>`).join('');
  const roots = [...document.body.children].map((el) => ({ el, key: el.dataset.key || null }));
  return buildSentences(roots, { skipIncompleteLast: false });
}

test('a sentence keeps its place until the page draws it again; then it is found there, by message and text', () => {
  const list = chat([{ key: 'a', html: '<p>The copper <b>bridge</b> crosses the river. It is old.</p>' }, { key: 'b', html: '<p>Wild swans return.</p>' }]);
  assert.ok(list.every(anchored) && list.every(sentenceIntact));
  const p = document.querySelector('p');
  p.replaceWith(p.cloneNode(true)); // redrawn, same text
  assert.equal(anchored(list[0]), false, 'its Range no longer covers its text');
  assert.equal(anchored(list[2]), true, 'another message is untouched');
  const fresh = chat([{ key: 'a', html: document.querySelector('[data-key="a"]').innerHTML }, { key: 'b', html: '<p>Wild swans return.</p>' }]);
  const found = relocate(list, 0, 1, fresh);
  assert.deepEqual(found.indexes, [0, 1]);
  assert.deepEqual(found.sentences.map((s) => s.range.toString()), ['The copper bridge crosses the river.', 'It is old.']);
  assert.ok(found.sentences.every(anchored));
  assert.equal(found.sentences[0].blockIndex, list[0].blockIndex, 'its paragraph number is the list’s');
});

test('a message that is no longer on the page is absent; one whose text changed is changed', () => {
  const list = chat([{ key: 'a', html: '<p>One here.</p>' }, { key: 'b', html: '<p>Two here.</p>' }]);
  assert.equal(relocate(list, 1, 1, chat([{ key: 'a', html: '<p>One here.</p>' }])).problem, 'absent');
  assert.equal(relocate(list, 1, 1, chat([{ key: 'a', html: '<p>One here.</p>' }, { key: 'b', html: '<p>Edited.</p>' }])).problem, 'changed');
  // Without keys, a sentence that isn't there at all has changed.
  const plain = chat([{ html: '<p>One here.</p>' }]);
  assert.equal(relocate(plain, 0, 0, chat([{ html: '<p>Something else.</p>' }])).problem, 'changed');
});

test('repeated text: by its place among its twins when all are counted, by its neighbours, else ambiguous', () => {
  const list = chat([{ html: '<p>Yes. First.</p><p>Yes. Second.</p>' }]);
  const same = chat([{ html: '<p>Yes. First.</p><p>Yes. Second.</p>' }]);
  assert.deepEqual(relocate(list, 2, 2, same).indexes, [2], 'the second "Yes." is the second one');
  // A third "Yes." came in before them: the count differs, so neighbours decide.
  const more = chat([{ html: '<p>Yes.</p><p>Yes. First.</p><p>Yes. Second.</p>' }]);
  assert.deepEqual(relocate(list, 2, 2, more).indexes, [3]);
  // Nothing tells two lone twins apart.
  const lone = chat([{ html: '<p>Yes.</p>' }]);
  assert.equal(relocate(lone, 0, 0, chat([{ html: '<p>Yes.</p><p>Yes.</p>' }])).problem, 'ambiguous');
  // A selection's part of the page doesn't count every twin: neighbours only.
  assert.equal(relocate(lone, 0, 0, chat([{ html: '<p>Yes.</p><p>Yes.</p>' }]), { ranked: false }).problem, 'ambiguous');
});

test('sentences of one clip found out of order, or split into other paragraphs, are reordered', () => {
  const list = chat([{ key: 'a', html: '<p>Alpha comes first. Beta comes next.</p>' }]);
  assert.equal(relocate(list, 0, 1, chat([{ key: 'a', html: '<p>Beta comes next. Alpha comes first.</p>' }])).problem, 'reordered');
  assert.equal(relocate(list, 0, 1, chat([{ key: 'a', html: '<p>Alpha comes first.</p><p>Beta comes next.</p>' }])).problem, 'reordered');
  assert.ok(!relocate(list, 0, 1, chat([{ key: 'a', html: '<p>Alpha comes first. Beta comes next. Gamma joined.</p>' }])).problem, 'text added after is fine');
});

test('a sentence a selection cut short is found inside the whole one, once', () => {
  document.body.innerHTML = '<p>Wild swans <i>return</i> to the valley. They stay.</p>';
  const p = document.querySelector('p');
  const selection = document.createRange();
  selection.setStart(p.firstChild, 5);
  selection.setEnd(p.lastChild, p.lastChild.data.length);
  const list = sentencesIn(buildSentences(p, { skipIncompleteLast: false }), selection);
  assert.deepEqual(list.map((s) => s.text), ['swans return to the valley.', 'They stay.']);
  p.replaceWith(p.cloneNode(true));
  const fresh = buildSentences(document.querySelector('p'), { skipIncompleteLast: false });
  const found = relocate(list, 0, 1, fresh, { ranked: false });
  assert.deepEqual(found.sentences.map((s) => s.range.toString()), ['swans return to the valley.', 'They stay.']);
});

test('a selection cut short at both ends, or in a sentence like others, is found by its whole sentence and cut where it was', () => {
  document.body.innerHTML = '<p>It is late. The <b>copper bridge</b> crosses the river. It is <i>old</i> and grey.</p><p>Wild swans return to the valley.</p>';
  const select = (start, startOffset, end, endOffset) => {
    const range = document.createRange();
    range.setStart(start, startOffset);
    range.setEnd(end, endOffset);
    return range;
  };
  const p = document.querySelector('p');
  const b = p.querySelector('b').firstChild;
  const i = p.querySelector('i').firstChild;
  // From "bridge" to "old": the second sentence's end, and the start of the third (which starts as the first does).
  const across = sentencesIn(buildSentences(p, { skipIncompleteLast: false }), select(b, 7, i, 3));
  assert.deepEqual(across.map((s) => [s.text, s.whole, s.cutAt]), [
    ['bridge crosses the river.', 'The copper bridge crosses the river.', 11],
    ['It is old', 'It is old and grey.', 0],
  ]);
  // Inside one sentence: "copper bridge cross".
  const inside = sentencesIn(buildSentences(p, { skipIncompleteLast: false }), select(b, 0, p.childNodes[2], 6));
  assert.deepEqual(inside.map((s) => [s.text, s.cutAt]), [['copper bridge cross', 4]]);

  // Every text node drawn again, the same.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) node.replaceWith(document.createTextNode(node.data));
  const fresh = buildSentences(document.querySelector('p'), { skipIncompleteLast: false });
  const found = relocate(across, 0, 1, fresh, { ranked: false });
  assert.deepEqual(found.indexes, [1, 2]);
  assert.deepEqual(found.sentences.map((s) => s.range.toString()), ['bridge crosses the river.', 'It is old']);
  const [first, second] = found.sentences;
  assert.equal(first.range.startContainer, p.querySelector('b').firstChild, 'it starts where the selection did');
  assert.equal(first.range.startOffset, 7);
  assert.equal(second.range.endContainer, p.querySelector('i').firstChild, 'and ends where it did');
  assert.equal(second.range.endOffset, 3);
  assert.ok(found.sentences.every(anchored) && found.sentences.every(sentenceIntact));
  assert.equal(relocate(inside, 0, 0, fresh, { ranked: false }).sentences[0].range.toString(), 'copper bridge cross');
  // The sentence it was cut from changed: it isn't taken for another that starts the same.
  p.querySelector('i').textContent = 'new';
  assert.equal(relocate(across, 1, 1, buildSentences(p, { skipIncompleteLast: false }), { ranked: false }).problem, 'changed');
});
