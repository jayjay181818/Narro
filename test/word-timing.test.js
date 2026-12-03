import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  wordSpans, estimateWordTimings, alignWordTimings, speechSpan, wordAt, ttsWordSpan, voiceReportsWords, locateInChunk, wordInChunk, textLang,
} from '../src/word-timing.js';
import { synthesize, providerWordTimings, clipAlignment } from '../src/engines.js';

const words = (text, timings) => timings.words.map((w) => text.slice(w.start, w.end));

// An alignment like ElevenLabs sends: one entry per character, `perChar` seconds each.
function alignment(text, perChar = 0.05, offset = 0) {
  const characters = [...text];
  return {
    characters,
    character_start_times_seconds: characters.map((_, i) => offset + i * perChar),
    character_end_times_seconds: characters.map((_, i) => offset + (i + 1) * perChar),
  };
}

test('words are found without punctuation or spaces', () => {
  const text = 'Hello, world — it’s 3.5 km away!';
  assert.deepEqual(wordSpans(text).map(({ start, end }) => text.slice(start, end)), ['Hello', 'world', 'it’s', '3.5', 'km', 'away']);
});

test('an exact alignment gives each word the times of its first and last characters', () => {
  const text = 'Boats left early.';
  const timings = alignWordTimings(text, alignment(text, 0.1));
  assert.equal(timings.source, 'provider');
  assert.deepEqual(words(text, timings), ['Boats', 'left', 'early']);
  assert.deepEqual(timings.words.map((w) => [w.time, w.endTime]), [[0, 0.5], [0.6, 1], [1.1, 1.6]]);
});

test('an alignment with different spacing or a stray character still lines up', () => {
  const text = 'Boats  left early.';
  const sent = alignment('Boats left ~early.', 0.1);
  const timings = alignWordTimings(text, sent);
  assert.deepEqual(words(text, timings), ['Boats', 'left', 'early']);
  assert.deepEqual(timings.words.map((w) => w.time), [0, 0.6, 1.2]);
});

test('an alignment that does not match the text, or is malformed, is refused', () => {
  const text = 'Boats left early.';
  assert.equal(alignWordTimings(text, alignment('Something else entirely.')), null);
  assert.equal(alignWordTimings(text, null), null);
  assert.equal(alignWordTimings(text, { characters: ['a'], character_start_times_seconds: [], character_end_times_seconds: [] }), null);
});

test('times from an alignment never go backwards', () => {
  const text = 'One two three.';
  const sent = alignment(text, 0.1);
  sent.character_start_times_seconds[4] = 0; // "two" claims to start at the beginning
  const times = alignWordTimings(text, sent).words.map((w) => w.time);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test('estimates share the speech stretch by word length and pause after punctuation', () => {
  const text = 'One two. Three';
  const { source, words: list } = estimateWordTimings(text, 10, { speech: { start: 1, end: 9 } });
  assert.equal(source, 'estimate');
  assert.equal(list[0].time, 1, 'the first word starts where the speech does');
  assert.ok(list.at(-1).endTime <= 9 && list.at(-1).endTime > 8, 'the last ends near where speech ends');
  // "two" is followed by a full stop, so the gap after it is longer than the gap after "One".
  assert.ok(list[2].time - list[1].endTime > list[1].time - list[0].endTime);
  assert.deepEqual(estimateWordTimings('', 5).words, []);
  assert.deepEqual(estimateWordTimings('Words.', 0).words, []);
});

test('the speech stretch comes from the clip levels, ignoring silence at either end', () => {
  const quiet = [0, 0, 0];
  const loud = [255, 200, 100];
  const data = [...quiet, ...quiet, ...loud, ...loud, ...quiet];
  assert.deepEqual(speechSpan({ fps: 10, bands: 3, data }), { start: 0.2, end: 0.4 });
  assert.equal(speechSpan({ fps: 10, bands: 3, data: [...quiet, ...quiet] }), null);
  assert.equal(speechSpan(null), null);
});

test('the word at a time is the last that has started', () => {
  const list = [{ time: 0 }, { time: 1 }, { time: 2 }];
  assert.equal(wordAt(list, -0.1), -1);
  assert.equal(wordAt(list, 0), 0);
  assert.equal(wordAt(list, 1.5), 1);
  assert.equal(wordAt(list, 99), 2);
});

test('a chrome.tts word event becomes the word it points at', () => {
  const text = 'Boats left early.';
  assert.deepEqual(ttsWordSpan(text, 6, 4), { start: 6, end: 10 });
  assert.deepEqual(ttsWordSpan(text, 6, undefined), { start: 6, end: 10 }, 'without a length, to the end of the word');
  assert.deepEqual(ttsWordSpan(text, 6, 999), { start: 6, end: 10 }, 'a length past the text is ignored');
  assert.equal(ttsWordSpan(text, -1, 2), null);
  assert.equal(ttsWordSpan(text, 99, 2), null);
});

test('whether a system voice reports words comes from its event types', () => {
  const voices = [{ voiceName: 'A', eventTypes: ['start', 'end'] }, { voiceName: 'B', eventTypes: ['start', 'word', 'end'] }];
  assert.equal(voiceReportsWords(voices, 'B'), true);
  assert.equal(voiceReportsWords(voices, 'A'), false);
  assert.equal(voiceReportsWords(voices, ''), null, "no voice chosen: Chrome's pick, not known");
  assert.equal(voiceReportsWords(voices, 'Missing'), false);
  assert.equal(voiceReportsWords(undefined, 'B'), false);
});

test('a position in a clip maps back to its sentence', () => {
  const sentences = [{ text: 'One two.' }, { text: 'Three four.' }, { text: 'Five.' }];
  // Clip text: "One two. Three four. Five." (sentences joined by spaces)
  assert.deepEqual(locateInChunk(sentences, 0, 2, 4), { sentence: 0, offset: 4 });
  assert.deepEqual(locateInChunk(sentences, 0, 2, 9), { sentence: 1, offset: 0 });
  assert.deepEqual(locateInChunk(sentences, 1, 2, 12), { sentence: 2, offset: 0 });
  const text = 'One two. Three four. Five.';
  const timings = estimateWordTimings(text, 6);
  const at = (time) => wordInChunk(sentences, { start: 0, end: 2 }, timings, time);
  const last = at(5.99);
  assert.equal(sentences[last.sentence].text.slice(last.start, last.end), 'Five');
  const four = timings.words[3];
  const mid = at((four.time + four.endTime) / 2);
  assert.equal(sentences[mid.sentence].text.slice(mid.start, mid.end), 'four');
  assert.equal(wordInChunk(sentences, { start: 0, end: 2 }, null, 1), null);
});

// --- ElevenLabs: plain speech, or timestamps when word timings are wanted ----------------------

const elevenlabs = { engine: 'elevenlabs', elevenlabs: { apiKey: 'xi-test', model: 'eleven_flash_v2_5', voiceId: 'voice/1' } };

// Records each request and answers with `respond(url, call number)`.
function fakeFetch(respond) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return respond(url, calls.length);
  };
  return calls;
}
const timestamped = (text, extra = {}) => new Response(JSON.stringify({ audio_base64: btoa('ID3fake'), alignment: alignment(text, 0.1), ...extra }), { status: 200, headers: { 'content-type': 'application/json' } });

test('ElevenLabs: ordinary playback and export use the plain speech endpoint, with no timings', async () => {
  const calls = fakeFetch(() => new Response(new Uint8Array([0xff, 0xf3, 1]), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
  const blob = await synthesize(elevenlabs, 'Boats left early.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/voice%2F1?output_format=mp3_44100_128');
  assert.deepEqual(calls[0].body, { text: 'Boats left early.', model_id: 'eleven_flash_v2_5' });
  assert.equal(blob.size, 3);
  assert.equal(providerWordTimings(blob), null);
  assert.equal(clipAlignment(blob), undefined, 'not asked for timings');
});

test('ElevenLabs: with word timings wanted, asks for timestamps and keeps them with the clip', async () => {
  const text = 'Boats left early.';
  const calls = fakeFetch(() => timestamped(text));
  const blob = await synthesize(elevenlabs, text, { alignment: true, lang: 'en-GB' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/voice%2F1/with-timestamps?output_format=mp3_44100_128');
  assert.deepEqual(calls[0].body, { text, model_id: 'eleven_flash_v2_5' });
  assert.equal(blob.type, 'audio/mpeg');
  assert.equal(await blob.text(), 'ID3fake');
  assert.equal(clipAlignment(blob), 'provider');
  const timings = providerWordTimings(blob);
  assert.equal(timings.source, 'provider');
  assert.deepEqual(words(text, timings), ['Boats', 'left', 'early']);
});

test('ElevenLabs: audio without a usable alignment is kept, not bought again, and marked for an estimate', async () => {
  for (const extra of [{ alignment: null }, { alignment: alignment('Something else entirely.') }, { alignment: { characters: 'x' } }]) {
    const calls = fakeFetch(() => timestamped('Hello there.', extra));
    const blob = await synthesize(elevenlabs, 'Hello there.', { alignment: true });
    assert.equal(calls.length, 1, 'one request');
    assert.equal(blob.size, 7);
    assert.equal(providerWordTimings(blob), null);
    assert.equal(clipAlignment(blob), 'unavailable');
  }
});

test('ElevenLabs: a 200 answer without readable audio is an error, never another request', async () => {
  for (const body of ['{"alignment":null}', '{"audio_base64":"%%%"}', 'not json']) {
    const calls = fakeFetch(() => new Response(body, { status: 200 }));
    await assert.rejects(synthesize(elevenlabs, 'Hello.', { alignment: true }), (error) => {
      assert.match(error.message, /ElevenLabs/);
      assert.equal(error.mayHaveBeenBilled, true);
      return true;
    });
    assert.equal(calls.length, 1, body);
  }
});

test('ElevenLabs: a request that may have been billed is never sent again by itself', async () => {
  const failures = [
    () => new Response('{"detail":{"message":"Internal error"}}', { status: 500 }),
    () => new Response('{"detail":"Bad gateway"}', { status: 502 }),
    () => { throw new TypeError('Failed to fetch'); },
    () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.error(new Error('reset')); } }), { status: 200 }),
  ];
  for (const alignmentWanted of [false, true]) {
    for (const failure of failures) {
      const calls = fakeFetch(failure);
      await assert.rejects(synthesize(elevenlabs, 'Hello.', { alignment: alignmentWanted }), (error) => error.mayHaveBeenBilled === true);
      assert.equal(calls.length, 1);
    }
  }
});

test('ElevenLabs: a request turned away unmade is tried again; an error it explains is not', async () => {
  let calls = fakeFetch((_url, n) => (n === 1 ? new Response('{"detail":{"message":"Too many concurrent requests"}}', { status: 429, headers: { 'retry-after': '1' } }) : timestamped('Hi.')));
  const blob = await synthesize(elevenlabs, 'Hi.', { alignment: true });
  assert.equal(calls.length, 2, 'a rate limit means nothing was made');
  assert.equal(clipAlignment(blob), 'provider');

  calls = fakeFetch(() => new Response('{"detail":{"status":"quota_exceeded","message":"Quota exceeded"}}', { status: 429 }));
  await assert.rejects(synthesize(elevenlabs, 'Hi.'), (error) => error.status === 429 && !error.mayHaveBeenBilled);
  assert.equal(calls.length, 1, 'out of quota: not tried again');

  calls = fakeFetch(() => new Response('{"detail":{"message":"Invalid API key"}}', { status: 401 }));
  await assert.rejects(synthesize(elevenlabs, 'Hi.'), (error) => error.status === 401 && !error.mayHaveBeenBilled);
  assert.equal(calls.length, 1);
});

test('the language words are found in comes from the page, falling back to English', () => {
  assert.equal(textLang('en-gb'), 'en-GB');
  assert.equal(textLang('pt_BR'), 'pt-BR');
  assert.equal(textLang('zh-Hant-TW'), 'zh-Hant-TW');
  for (const bad of ['', '  ', 'not a tag!', 42, null, 'x'.repeat(40)]) assert.equal(textLang(bad), 'en', String(bad));
  // A language passed through is used to find words, and a bad one doesn't break it.
  const thai = 'สวัสดีครับ';
  assert.ok(wordSpans(thai, 'th').length >= 2, 'Thai has no spaces: words come from the dictionary');
  assert.deepEqual(wordSpans('Boats left.', 'not a tag!'), wordSpans('Boats left.', 'en'));
  assert.equal(estimateWordTimings('Hola, ¿qué tal?', 2, { lang: 'es' }).words.length, 3);
});
