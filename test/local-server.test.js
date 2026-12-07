import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVoiceList, voiceChoices, voiceNamesFrom, modelIdsFrom, isBlend, blendParts, serverVoice, otherBlendStyle, BLEND_STYLES,
} from '../src/local-server.js';

test('the Voices field is split on commas, trimmed, without blanks or repeats, in the order typed', () => {
  assert.deepEqual(parseVoiceList(' af_heart, af_bella ,,am_adam, af_heart ,  '), ['af_heart', 'af_bella', 'am_adam']);
  assert.deepEqual(parseVoiceList('af_bella+af_sky, M1'), ['af_bella+af_sky', 'M1'], 'a blend is one name');
  assert.deepEqual(parseVoiceList(''), []);
  assert.deepEqual(parseVoiceList(undefined), [], 'settings saved before the field existed');
});

test('the Voice list: the saved voice if neither list has it, then the typed names, then the server\'s others', () => {
  assert.deepEqual(voiceChoices('old_voice', ['M1', 'F1'], ['F1', 'af_heart']), ['old_voice', 'M1', 'F1', 'af_heart']);
  assert.deepEqual(voiceChoices('F1', ['M1', 'F1'], ['af_heart']), ['M1', 'F1', 'af_heart'], 'a listed voice keeps its place');
  assert.deepEqual(voiceChoices('af_heart', ['M1'], ['af_heart', 'af_bella']), ['M1', 'af_heart', 'af_bella']);
  assert.deepEqual(voiceChoices('af_heart', [], []), ['af_heart'], 'nothing listed: the saved voice still shows');
  assert.deepEqual(voiceChoices('', [], []), []);
});

test('the Voice list keeps names that look like numbers or object properties, in order', () => {
  assert.deepEqual(voiceChoices('', ['b', '1', 'constructor', 'toString', '__proto__'], ['0']), ['b', '1', 'constructor', 'toString', '__proto__', '0']);
  assert.deepEqual(voiceChoices('constructor', ['a'], []), ['constructor', 'a'], "the saved voice isn't mistaken for a listed one");
});

test("a server's voices are read from the shapes servers send", () => {
  assert.deepEqual(voiceNamesFrom({ voices: ['af_heart', 'am_adam'] }), ['af_heart', 'am_adam'], 'Kokoro-FastAPI');
  assert.deepEqual(voiceNamesFrom({ voices: [{ id: 'M1' }, { name: 'F1' }, { voice_id: 'x' }] }), ['M1', 'F1', 'x']);
  assert.deepEqual(voiceNamesFrom({ data: [{ id: 'tara' }] }), ['tara']);
  assert.deepEqual(voiceNamesFrom(['a', ' b ', '', null, 'a', 3]), ['a', 'b']);
  assert.deepEqual(voiceNamesFrom({ voices: 'af_heart' }), [], 'not a list');
  assert.deepEqual(voiceNamesFrom(null), []);
  assert.deepEqual(voiceNamesFrom({ detail: 'Not Found' }), []);
});

test("a server's models are read from its /models answer", () => {
  assert.deepEqual(modelIdsFrom({ object: 'list', data: [{ id: 'kokoro' }, { id: 'tts-1' }, {}] }), ['kokoro', 'tts-1']);
  assert.deepEqual(modelIdsFrom({ data: null }), []);
  assert.deepEqual(modelIdsFrom(undefined), []);
});

// --- Voice blends ---------------------------------------------------------------------------------

test('a name in square brackets or double quotes keeps its commas: a blend written for the Kokoro library', () => {
  assert.deepEqual(
    parseVoiceList('af_heart, [af_heart, bf_emma], "am_adam , bf_emma", af_bella+af_sky'),
    ['af_heart', 'af_heart,bf_emma', 'am_adam,bf_emma', 'af_bella+af_sky'],
  );
  assert.deepEqual(parseVoiceList('[af_heart,bf_emma], [af_heart , bf_emma]'), ['af_heart,bf_emma'], 'the same blend, spaced differently, is one name');
  assert.deepEqual(parseVoiceList('[ af_bella(2) + af_sky ]'), ['af_bella(2)+af_sky'], 'spaces around the voices go');
  assert.deepEqual(parseVoiceList('af_heart, [af_sky,am_adam'), ['af_heart', 'af_sky,am_adam'], 'unclosed: the rest of the text');
  assert.deepEqual(parseVoiceList('[], "", af_heart'), ['af_heart'], 'empty brackets are no name');
  assert.deepEqual(parseVoiceList('[af_heart,,bf_emma,], [,]'), ['af_heart,bf_emma'], 'nor are empty voices in a blend');
  assert.deepEqual(parseVoiceList('voice[1], say "hi"'), ['voice[1]', 'say "hi"'], 'brackets and quotes later in a name are kept');
});

test('a blend: two or more voices joined with + or commas', () => {
  for (const voice of ['af_bella+af_sky', 'af_bella,af_sky', 'af_bella(2)+af_sky(1)', 'a + b', 'a,b,c']) assert.equal(isBlend(voice), true, voice);
  for (const voice of ['af_heart', '', 'a+', '+a', ',a,', 'af-bella', undefined, null]) assert.equal(isBlend(voice), false, String(voice));
});

test("a blend's voices and weights, merged by name; none for a single voice or + and commas mixed", () => {
  assert.deepEqual(blendParts('af_bella(2)+af_sky'), [{ voice: 'af_bella', weight: 2 }, { voice: 'af_sky', weight: 1 }]);
  assert.deepEqual(blendParts('a, a, b'), [{ voice: 'a', weight: 2 }, { voice: 'b', weight: 1 }]);
  assert.deepEqual(blendParts('a(0.7) + b(0.3)'), [{ voice: 'a', weight: 0.7 }, { voice: 'b', weight: 0.3 }]);
  assert.equal(blendParts('a+b,c'), null);
  assert.equal(blendParts('af_heart'), null);
  assert.equal(blendParts('a(0)+b'), null, 'a weight of nothing');
  assert.deepEqual(blendParts('a(.5)+b(1.5)'), [{ voice: 'a', weight: 0.5 }, { voice: 'b', weight: 1.5 }], 'a weight may start with its point');
  for (const voice of ['a(-1)+b', 'a(x)+b', 'a()+b', 'a(1e3)+b', 'a(2.)+b']) assert.equal(blendParts(voice), null, `${voice}: not a weight Tellry reads`);
});

test('a blend goes to the server written its way, keeping the proportions as near as whole numbers allow', () => {
  for (const [voice, style, sent] of [
    ['af_heart+bf_emma', 'comma', 'af_heart,bf_emma'],
    ['af_bella(2)+af_sky(1)', 'comma', 'af_bella,af_bella,af_sky'],
    ['a(0.7)+b(0.3)', 'comma', 'a,a,a,a,a,a,a,b,b,b'],
    ['a(1.5)+b', 'comma', 'a,a,a,b,b'],
    ['a(1)+b(1)+c(2)', 'comma', 'a,b,c,c'],
    ['a(4)+b(2)', 'comma', 'a,a,b'],
    ['a(100)+b(1)', 'comma', `${'a,'.repeat(10)}b`],
    ['a+a', 'comma', 'a'],
    ['a,b', 'plus', 'a+b'],
    ['a, b', 'plus', 'a+b'],
    ['a,a,b', 'plus', 'a(2)+b(1)'],
    ['a,b,a,a', 'plus', 'a(3)+b(1)'],
    [`${'a,'.repeat(11)}b`, 'plus', 'a(11)+b(1)'],
    ['a,a,b,b', 'plus', 'a+b'],
    ['a(.5)+b', 'comma', 'a,b,b'],
    ['a(0.0000001)+b(0.0000002)', 'comma', 'a,b,b'],
  ]) {
    assert.equal(serverVoice(voice, style), sent, `${voice} (${style})`);
  }
  // As it is: a blend already written that way, a single voice, no style or an unknown one, + and commas mixed.
  for (const [voice, style] of [['a+b', 'plus'], ['a,b', 'comma'], ['af_heart', 'comma'], ['a+b', ''], ['a+b', 'semicolon'], ['a+b,c', 'comma'], ['a+b,c', 'plus'], [undefined, 'comma'], ['a(0)+b', 'comma'], ['a(x),b', 'plus']]) {
    assert.equal(serverVoice(voice, style), voice, `${voice} (${style})`);
  }
  assert.deepEqual(BLEND_STYLES, ['', 'plus', 'comma']);
});

test('the other way to try when a server turns a blend down', () => {
  assert.equal(otherBlendStyle('af_heart+bf_emma'), 'comma');
  assert.equal(otherBlendStyle('af_heart,bf_emma'), 'plus');
  assert.equal(otherBlendStyle('af_heart'), null);
  assert.equal(otherBlendStyle('af_bella(2)+af_sky'), 'comma');
  assert.equal(otherBlendStyle('a(0)+b'), null, 'no other way Tellry would write it');
  assert.equal(otherBlendStyle('a+b,c'), null);
  assert.equal(otherBlendStyle(undefined), null);
});
