import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSettings, speechFields } from '../src/settings.js';

// Makes chrome.storage.local answer with these saved settings.
function stored(saved) {
  globalThis.chrome = { storage: { local: { get: async () => ({ settings: saved }) } } };
}

test('settings saved before the Voices field existed get an empty voice list, keeping the rest', async () => {
  stored({ engine: 'localServer', localServer: { baseUrl: 'http://localhost:8880/v1', model: 'kokoro', voice: 'af_sky' } });
  const settings = await getSettings();
  assert.equal(settings.localServer.voices, '');
  assert.equal(settings.localServer.voice, 'af_sky');
});

test("the settings that change an engine's sound: the local server's address, model and voice only", () => {
  const settings = {
    engine: 'localServer',
    localServer: { baseUrl: 'http://localhost:8880/v1', apiKey: 'k', model: 'kokoro', voice: 'af_sky', voices: 'af_sky, af_bella' },
    gemini: { apiKey: 'g', model: 'gemini-2.5-flash-preview-tts', voice: 'Kore' },
  };
  assert.deepEqual(speechFields(settings), { baseUrl: 'http://localhost:8880/v1', model: 'kokoro', voice: 'af_sky' });
  assert.deepEqual(speechFields(settings, 'gemini'), { apiKey: undefined, model: 'gemini-2.5-flash-preview-tts', voice: 'Kore' });
  // A settings change can arrive without a previous value, or without the engine's settings.
  assert.deepEqual(speechFields(undefined, 'localServer'), {});
  assert.deepEqual(speechFields({ engine: 'piper' }), {});
});
