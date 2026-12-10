import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.document = dom.window.document;
const { buildSentences, sentencesIn } = await import('../src/text.js');
const { wordRange, textPositions, sentenceIntact } = await import('../src/word-ranges.js');
const { wordSpans: segmentWords } = await import('../src/word-timing.js');

function page(html) {
  document.body.innerHTML = html;
  return buildSentences(document.body, { skipIncompleteLast: false });
}

// Every word of the sentence, as the page text its Range covers.
const wordsOnPage = (sentence, lang = 'en') => segmentWords(sentence.text, lang).map((w) => wordRange(sentence, w.start, w.end)?.toString());

test('each word of a sentence maps to the same word on the page, across inline elements', () => {
  const [sentence] = page('<p>Hello <b>brave</b> new <a href="#">wor<i>ld</i></a>.</p>');
  assert.deepEqual(wordsOnPage(sentence), ['Hello', 'brave', 'new', 'world']);
});

test('text that is not read (a footnote marker, a hidden span) is passed over', () => {
  const [sentence] = page('<p>Boats<sup>1</sup> left <span hidden>quietly</span>early, said the <span aria-hidden="true">harbour</span>harbour master.</p>');
  assert.equal(sentence.text, 'Boats left early, said the harbour master.');
  assert.deepEqual(wordsOnPage(sentence), ['Boats', 'left', 'early', 'said', 'the', 'harbour', 'master']);
  const harbour = wordRange(sentence, sentence.text.indexOf('harbour'), sentence.text.indexOf('harbour') + 7);
  assert.equal(harbour.startContainer.parentElement.tagName, 'P', 'the read copy, not the hidden one');
});

test('runs of spaces, tabs and non-breaking spaces in the page are one space in the text', () => {
  const [sentence] = page('<p>Wide    gaps\t\there   too.</p>');
  assert.equal(sentence.text, 'Wide gaps here too.');
  assert.deepEqual(wordsOnPage(sentence), ['Wide', 'gaps', 'here', 'too']);
});

test('the sentences of a selection map their words too, from where the selection starts', () => {
  const sentences = page('<p>Boats left early. Gulls stayed behind.</p>');
  const text = document.querySelector('p').firstChild;
  const selection = document.createRange();
  selection.setStart(text, text.data.indexOf('Gulls') + 6);
  selection.setEnd(text, text.data.length);
  const [cut] = sentencesIn(sentences, selection);
  assert.equal(cut.text, 'stayed behind.');
  assert.deepEqual(wordsOnPage(cut), ['stayed', 'behind']);
});

test('Japanese, and a sentence mixing scripts, map word by word', () => {
  const [ja] = page('<p lang="ja">今日は<ruby>雨<rt>あめ</rt></ruby>が降っています。</p>');
  const found = wordsOnPage(ja, 'ja');
  assert.equal(found.join(''), '今日は雨が降っています', 'ruby text is not read');
  assert.ok(found.length >= 3);
  const [mixed] = page('<p>Tellry reads 日本語 and <em>English</em>.</p>');
  assert.ok(wordsOnPage(mixed).includes('日本語'));
});

test('no Range when the text is not on the page, or the offsets are out of bounds', () => {
  const [sentence] = page('<p>Short text.</p>');
  assert.equal(wordRange(sentence, 0, 0), null);
  assert.equal(wordRange(sentence, 3, 99), null);
  assert.equal(wordRange({ text: 'No range', range: null }, 0, 2), null, 'Kindle sentences have no Range');
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('p'));
  assert.equal(textPositions(range, 'Something else entirely'), null);
});

test('sentenceIntact preserves inline whitespace next to skipped footnote markers', () => {
  const [sentence] = page('<p><span>Hello</span> <sup>1</sup><span>world.</span></p>');
  assert.equal(sentence.text, 'Hello world.');
  assert.equal(sentenceIntact(sentence), true);
  assert.equal(wordRange(sentence, 0, 5).toString(), 'Hello');
  assert.equal(wordRange(sentence, 6, 11).toString(), 'world');
});
