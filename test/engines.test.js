import { test } from 'node:test';
import assert from 'node:assert/strict';
import { synthesize, cacheKey, serverMessage } from '../src/engines.js';

// Records requests and answers with a fixed response.
function fakeFetch(respond) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return respond(url, init);
  };
  return calls;
}

const openrouter = (overrides = {}) => ({
  engine: 'openrouter',
  openrouter: { apiKey: 'sk-or-test', model: 'google/gemini-3.8-flash-tts', voice: 'Kore', instructions: '', ...overrides },
});

test('OpenRouter: posts to the speech endpoint, asks for MP3 and never sends speed', async () => {
  const calls = fakeFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
  const blob = await synthesize(openrouter(), 'Boats left early.');
  assert.equal(blob.size, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/audio/speech');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-or-test');
  assert.deepEqual(calls[0].body, { model: 'google/gemini-3.8-flash-tts', input: 'Boats left early.', voice: 'Kore', response_format: 'mp3' });
});

test('OpenRouter: style instructions are sent only when set', async () => {
  const calls = fakeFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  await synthesize(openrouter({ instructions: 'Calm narration' }), 'Hello.');
  assert.equal(calls[0].body.instructions, 'Calm narration');
});

test('OpenRouter: a missing key and API errors produce readable messages', async () => {
  fakeFetch(() => { throw new Error('should not be called'); });
  await assert.rejects(synthesize(openrouter({ apiKey: '' }), 'Hello.'), /OpenRouter: add an API key/);

  fakeFetch(() => new Response(JSON.stringify({ error: { message: 'Missing Authentication header', code: 401 } }), { status: 401 }));
  await assert.rejects(synthesize(openrouter(), 'Hello.'), (error) => {
    assert.match(error.message, /OpenRouter 401: the API key wasn't accepted/);
    assert.match(error.detail, /Missing Authentication header/, 'the server response stays in the details');
    return true;
  });

  fakeFetch(() => new Response(JSON.stringify({ error: { code: 402, message: 'Insufficient credits. Add more at https://openrouter.ai/settings/credits' } }), { status: 402 }));
  await assert.rejects(synthesize(openrouter(), 'Hello.'), (error) => {
    assert.match(error.message, /^OpenRouter 402: Insufficient credits/);
    assert.match(error.detail, /"code": 402/);
    return true;
  });
});

// --- Time limits and retries for cloud requests ---------------------------------------------------

const openai = { engine: 'openai', openai: { apiKey: 'sk-test', model: 'tts-1', voice: 'nova', instructions: '' } };
const mp3 = () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });

// Never answers, like a stalled connection; rejects when the request is aborted, as fetch does.
const stall = (_url, init) => new Promise((_resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
});

// Starts sending audio, then stops partway.
const stallMidBody = (_url, init) => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(new Uint8Array([1]));
    init.signal.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError')));
  },
}), { status: 200 });

// Runs `promise` to completion with mocked timers, moving the clock forward a second at a time.
async function withClock(t, start) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const promise = start().finally(() => { settled = true; });
  promise.catch(() => {});
  try {
    for (let i = 0; i < 1000 && !settled; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
    return await promise;
  } finally {
    t.mock.timers.reset();
  }
}

test('Cloud requests: a request that never responds is retried, then fails instead of waiting forever', async (t) => {
  const calls = fakeFetch(stall);
  const statuses = [];
  await assert.rejects(
    withClock(t, () => synthesize(openai, 'Hello.', { onStatus: (s) => statuses.push(s) })),
    /OpenAI: no response for 40 seconds/,
  );
  assert.equal(calls.length, 3, 'one try plus two retries');
  assert.deepEqual(statuses, ["OpenAI didn't respond, retrying…", "OpenAI didn't respond, retrying…"]);
});

test('Cloud requests: audio that stops arriving is retried, and the retry succeeds', async (t) => {
  let n = 0;
  const calls = fakeFetch((url, init) => (n++ === 0 ? stallMidBody(url, init) : mp3()));
  const blob = await withClock(t, () => synthesize(openai, 'Hello.'));
  assert.equal(blob.size, 3);
  assert.equal(calls.length, 2);
});

test('Cloud requests: 5xx and rate limits are retried, honouring Retry-After', async (t) => {
  let n = 0;
  const calls = fakeFetch(() => (n++ === 0
    ? new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429, headers: { 'retry-after': '2' } })
    : mp3()));
  const blob = await withClock(t, () => synthesize(openai, 'Hello.'));
  assert.equal(blob.size, 3);
  assert.equal(calls.length, 2);

  n = 0;
  fakeFetch(() => (n++ === 0 ? new Response('Bad gateway', { status: 502 }) : mp3()));
  assert.equal((await withClock(t, () => synthesize(openai, 'Hello.'))).size, 3);
});

test("Cloud requests: errors that a retry can't fix fail at once", async (t) => {
  let calls = fakeFetch(() => new Response(JSON.stringify({ error: { message: 'You exceeded your current quota.' } }), { status: 429 }));
  await assert.rejects(withClock(t, () => synthesize(openai, 'Hello.')), /OpenAI 429: You exceeded your current quota/);
  assert.equal(calls.length, 1);

  calls = fakeFetch(() => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 }));
  await assert.rejects(withClock(t, () => synthesize(openai, 'Hello.')), /OpenAI 401: Incorrect API key/);
  assert.equal(calls.length, 1);
});

test('Cloud requests: a slow response that keeps sending is not cut off', async (t) => {
  // Five chunks, 15 seconds apart: 75 seconds in all, but never idle for 20.
  fakeFetch(() => new Response(new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      controller.enqueue(new Uint8Array([1]));
      if (++this.sent === 5) controller.close();
    },
    sent: 0,
  }), { status: 200 }));
  const blob = await withClock(t, () => synthesize(openai, 'Hello.'));
  assert.equal(blob.size, 5);
});

test('Gemini: the JSON response is read through the same time limits', async (t) => {
  const pcm = btoa(String.fromCharCode(0, 0, 1, 0));
  fakeFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcm } }] } }] }), { status: 200 }));
  const blob = await withClock(t, () => synthesize({ engine: 'gemini', gemini: { apiKey: 'k', model: 'm', voice: 'Kore' } }, 'Hello.'));
  assert.equal(blob.type, 'audio/wav');
  assert.equal(blob.size, 44 + 4);
});
// --- Local server ---------------------------------------------------------------------------------

const localServer = (overrides = {}) => ({
  engine: 'localServer',
  localServer: { baseUrl: 'http://localhost:8880/v1/', apiKey: '', model: 'kokoro', voice: 'af_bella+af_sky', voices: 'af_heart, af_bella+af_sky', ...overrides },
});

test('Local server: posts the model and voice, with the key only when there is one', async () => {
  let calls = fakeFetch(() => mp3());
  await synthesize(localServer(), 'Hello.');
  assert.equal(calls[0].url, 'http://localhost:8880/v1/audio/speech');
  assert.deepEqual(calls[0].body, { model: 'kokoro', voice: 'af_bella+af_sky', input: 'Hello.', response_format: 'mp3' }, 'the voice list stays out of the request');
  assert.equal(calls[0].init.headers.Authorization, undefined);

  calls = fakeFetch(() => mp3());
  await synthesize(localServer({ apiKey: 'local-key' }), 'Hello.');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer local-key');
});

test("Local server: a FastAPI server's error text is shown, not just the status", async () => {
  fakeFetch(() => new Response(JSON.stringify({ detail: "Voice 'af_nobody' not found" }), { status: 400 }));
  await assert.rejects(synthesize(localServer(), 'Hello.'), (error) => {
    assert.equal(error.message, "Local server 400: Voice 'af_nobody' not found");
    return true;
  });
});

test('the clip cache key follows what changes the sound, and nothing else', () => {
  const key = cacheKey(localServer());
  assert.equal(cacheKey(localServer({ voices: 'M1, F1' })), key, 'editing the voice list');
  assert.equal(cacheKey(localServer({ apiKey: 'other' })), key, 'changing the key');
  assert.notEqual(cacheKey(localServer({ voice: 'af_heart' })), key);
  assert.notEqual(cacheKey(localServer({ model: 'supertonic-3' })), key);
  assert.notEqual(cacheKey(localServer({ baseUrl: 'http://192.168.1.20:8880/v1' })), key);

  // Other engines are keyed as before: every setting but the key.
  const cloud = { engine: 'openai', openai: { apiKey: 'sk-1', model: 'gpt-4o-mini-tts', voice: 'nova', instructions: 'Calm' } };
  assert.equal(cacheKey(cloud), `openai|${JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'nova', instructions: 'Calm' })}`);
  assert.equal(cacheKey({ ...cloud, openai: { ...cloud.openai, apiKey: 'sk-2' } }), cacheKey(cloud));
  assert.notEqual(cacheKey({ ...cloud, openai: { ...cloud.openai, instructions: 'Lively' } }), cacheKey(cloud));
});

test('error messages are read from the shapes services send', () => {
  assert.equal(serverMessage({ error: { message: 'Incorrect API key provided' } }), 'Incorrect API key provided', 'OpenAI');
  assert.equal(serverMessage({ error: 'model not loaded' }), 'model not loaded');
  assert.equal(serverMessage({ detail: 'Invalid voice: af_nobody' }), 'Invalid voice: af_nobody', 'FastAPI');
  assert.equal(serverMessage({ detail: { status: 'quota_exceeded', message: 'Quota exceeded' } }), 'Quota exceeded', 'ElevenLabs');
  assert.equal(serverMessage({ detail: { error: 'validation_error', message: 'Voice not found', type: 'invalid_request_error' } }), 'Voice not found');
  assert.equal(serverMessage({ detail: [{ loc: ['body', 'voice'], msg: 'Field required' }, { msg: 'Input should be a valid string' }] }), 'Field required; Input should be a valid string', 'FastAPI validation');
  assert.equal(serverMessage({ message: 'Server busy' }), 'Server busy');
  assert.equal(serverMessage({ error: { code: 500 }, message: 'Internal error' }), 'Internal error', 'no [object Object]');
  assert.equal(serverMessage({ error: { code: 500 } }), '');
  assert.equal(serverMessage(null), '');
  assert.equal(serverMessage([1, 2]), '');
  assert.equal(serverMessage('plain text'), 'plain text');
});
