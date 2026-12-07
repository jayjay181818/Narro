import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage, browserProfile, until, wait } from './page-fixture.js';

// The settings page's Voice blends for a saved server (local-server.js serverVoice), and what Test
// server offers when a server turns a blend down: here against a stand-in for LocalAI, which joins
// the voices in a blend with commas and fails to find a voice file for a + blend.
const SAVE_DELAY = 300; // saves wait 250 ms for more edits
const LOCALAI = 'http://ai.test:8080/v1';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function localAI() {
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/models')) return json({ data: [{ id: 'kokoro' }] });
    if (url.endsWith('/audio/speech')) {
      const { voice } = JSON.parse(init.body);
      sent.push(voice);
      if (voice.includes('+')) return json({ error: { code: 500, message: 'Entry Not Found' } }, 500);
      return new Response(new Uint8Array(200), { status: 200, headers: { 'content-type': 'audio/wav' } });
    }
    return json({ detail: 'Not Found' }, 404);
  };
  return { fetch, sent };
}

const serverWith = (fields) => ({
  engine: 'localServer',
  localServer: { baseUrl: LOCALAI, model: 'kokoro', voices: '', ...fields },
  localServerProfiles: [{ id: 'ai', name: 'LocalAI', baseUrl: LOCALAI, model: 'kokoro', voices: '', ...fields }],
  activeLocalProfile: 'ai',
});

const FASTAPI = 'http://fast.test:8880/v1';
// The stand-in for LocalAI, and a second saved server: Kokoro-FastAPI, read with one voice.
const twoServers = (fields) => {
  const settings = serverWith(fields);
  settings.localServerProfiles.push({ id: 'fast', name: 'FastAPI', baseUrl: FASTAPI, model: 'kokoro', voices: '', voice: 'af_heart', blend: 'plus' });
  return settings;
};

async function open(fields, server = localAI(), settings = serverWith(fields)) {
  const profile = await browserProfile({ settings });
  const page = await openPage('options.html', { profile, hash: '#voices', fetch: server.fetch });
  // No audio here: the sample is made, and "played" at once.
  page.window.URL.createObjectURL = () => 'blob:sample';
  page.window.URL.revokeObjectURL = () => {};
  page.window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  const shown = (id) => !page.$(id).hidden;
  const switchTo = async (id) => {
    page.$('#local-profile').value = id;
    page.$('#local-profile').dispatchEvent(new page.window.Event('change'));
    await until(() => page.window.document.querySelector('#local-profile').value === id && !page.$('#local-test-status').textContent, 'the other server to show');
  };
  const profiles = async () => Object.fromEntries((await page.stored()).localServerProfiles.map((p) => [p.id, p]));
  return { ...page, server, shown, switchTo, profiles, status: () => page.$('#local-test-status').textContent };
}

// A stand-in whose answers to speech wait until `release()`: `answer(voice)` says what each is.
function heldServer(answer) {
  const sent = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/models')) return json({ data: [{ id: 'kokoro' }] });
    if (url.endsWith('/audio/speech')) {
      const { voice } = JSON.parse(init.body);
      sent.push(voice);
      return answer(voice, held);
    }
    return json({ detail: 'Not Found' }, 404);
  };
  return { fetch, sent, release: () => release() };
}
const refused = () => json({ error: { code: 500, message: 'Entry Not Found' } }, 500);
const audio = () => new Response(new Uint8Array(200), { status: 200, headers: { 'content-type': 'audio/wav' } });

test('Voice blends shows once a blend is listed or chosen; a server read with single voices keeps it hidden', async () => {
  const page = await open({ voice: 'af_heart' });
  assert.equal(page.shown('#local-blend-field'), false);
  assert.equal(page.shown('#local-blend-note'), false);
  assert.match(page.$('#local-voice-names-note').textContent, /\[af_bella,af_sky\]/, 'the note shows how to write a comma blend');
  page.input(page.$('#local-voice-names'), 'af_heart, [af_heart, bf_emma]');
  assert.equal(page.shown('#local-blend-field'), true);
  assert.equal(page.shown('#local-blend-note'), true);
  assert.deepEqual([...page.$('#local-voices').options].map((o) => o.value), ['af_heart', 'af_heart,bf_emma'], 'the bracketed blend is one voice');
  assert.deepEqual([...page.$('#local-blend').options].map((o) => o.value), ['', 'plus', 'comma']);
  assert.equal(page.$('#local-blend').value, '', 'sent as written until chosen');
  await wait(SAVE_DELAY);
  assert.equal((await page.stored()).localServerProfiles[0].voices, 'af_heart, [af_heart, bf_emma]', 'the Voices field is saved as typed');
});

test('a blend the server turns down: Test server says how else to write it, and one click saves that and tests again', async () => {
  const page = await open({ voice: 'af_heart+bf_emma' });
  assert.equal(page.shown('#local-blend-field'), true, 'the voice in use is a blend');
  page.$('#local-test').click();
  await until(() => page.shown('#local-test-blend-box'), 'the hint');
  assert.match(page.status(), /^Local server 500: Entry Not Found/);
  assert.match(page.$('#local-test-blend-hint').textContent, /commas, as LocalAI/);
  assert.equal(page.$('#local-test-blend').textContent, 'Join with commas and test again');

  page.$('#local-test-blend').click();
  assert.equal(page.shown('#local-test-blend-box'), false, 'the hint goes at once');
  assert.equal(page.document.activeElement, page.$('#local-test'), 'the focus moves to the test under way');
  assert.equal(page.$('#local-blend').value, '', 'not chosen until the server reads with it');
  await until(() => /^The server works/.test(page.status()), 'the second test to pass');
  assert.equal(page.status(), 'The server works with the blend joined with commas, so Voice blends is now Join with commas. Playing the sample.');
  assert.deepEqual(page.server.sent, ['af_heart+bf_emma', 'af_heart,bf_emma']);
  assert.equal(page.$('#local-blend').value, 'comma');
  await wait(SAVE_DELAY);
  const saved = await page.stored();
  assert.equal(saved.localServerProfiles[0].blend, 'comma', 'saved with the server');
  assert.equal(saved.localServerProfiles[0].voice, 'af_heart+bf_emma', 'the voice is kept as written');
});

test('the hint is only for a blend: a single voice turned down shows the server\'s message alone', async () => {
  const page = await open({ voice: 'af_nobody+' });
  page.$('#local-test').click();
  await until(() => /^Local server 500/.test(page.status()), 'the test to fail');
  assert.equal(page.shown('#local-test-blend-box'), false);
  // And a hint shown goes once the server's settings change, as it was for what was tested.
  page.input(page.$('#local-voice-names'), 'af_heart+bf_emma');
  page.$('#local-voices').value = 'af_heart+bf_emma';
  page.$('#local-voices').dispatchEvent(new page.window.Event('input', { bubbles: true }));
  page.$('#local-test').click();
  await until(() => page.shown('#local-test-blend-box'), 'the hint');
  page.input(page.$('[data-key="localServer.model"]'), 'kokoro-v1');
  assert.equal(page.shown('#local-test-blend-box'), false);
});

test('when the other way fails too, the blend was not the trouble: Voice blends is left as it was', async () => {
  // A server at the wrong path: every voice is "not found", however it's written.
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/audio/speech')) {
      sent.push(JSON.parse(init.body).voice);
      return json({ detail: 'Not Found' }, 404);
    }
    return json({ data: [{ id: 'kokoro' }] });
  };
  const page = await open({ voice: 'af_heart+bf_emma' }, { fetch, sent });
  page.$('#local-test').click();
  await until(() => page.shown('#local-test-blend-box'), 'the hint');
  assert.match(page.$('#local-test-status .sr-only').textContent, /commas, as LocalAI .* Join with commas and test again is below\./, 'the hint is announced with the status');
  page.$('#local-test-blend').click();
  await until(() => /failed too/.test(page.status()), 'the second test to fail');
  assert.deepEqual(sent, ['af_heart+bf_emma', 'af_heart,bf_emma']);
  assert.equal(page.status(), 'Local server 404: Not Found Joined with commas, the blend failed too, so Voice blends is left as it was.');
  assert.equal(page.$('#local-test-status .sr-only'), null, 'nothing points at the hint, which has gone');
  assert.equal(page.$('#local-blend').value, '');
  assert.equal(page.shown('#local-test-blend-box'), false, 'no offer to flip back');
  assert.equal(page.document.activeElement, page.$('#local-test'), 'the focus stays on Test server');
  await wait(SAVE_DELAY);
  assert.equal(Object.hasOwn((await page.stored()).localServerProfiles[0], 'blend'), false, 'nothing saved');
});

test('a test still under way when another server is shown says nothing about that server', async () => {
  // The answer comes after the switch: LocalAI turning the + blend down.
  const server = heldServer(async (voice, held) => { await held; return refused(); });
  const page = await open(null, server, twoServers({ voice: 'af_heart+bf_emma' }));
  page.$('#local-test').click();
  await until(() => server.sent.length === 1, 'the speech request');
  await page.switchTo('fast');
  server.release();
  await wait(100);
  assert.equal(page.shown('#local-test-blend-box'), false, 'no blend hint for the single voice shown now');
  assert.equal(page.status(), '');
  assert.equal(page.$('#local-test').textContent, 'Test server');
  assert.equal(page.$('#local-blend').value, 'plus');
  await wait(SAVE_DELAY);
  const saved = await page.profiles();
  assert.equal(saved.fast.blend, 'plus');
  assert.equal(Object.hasOwn(saved.ai, 'blend'), false);
});

test('the retry with the blend written the other way sets nothing if another server is shown before it passes', async () => {
  // + is turned down at once; the comma blend is read, but only once released.
  const server = heldServer(async (voice, held) => {
    if (voice.includes('+')) return refused();
    await held;
    return audio();
  });
  const page = await open(null, server, twoServers({ voice: 'af_heart+bf_emma' }));
  page.$('#local-test').click();
  await until(() => page.shown('#local-test-blend-box'), 'the hint');
  page.$('#local-test-blend').click();
  await until(() => server.sent.length === 2, 'the retry');
  assert.equal(server.sent[1], 'af_heart,bf_emma');
  await page.switchTo('fast');
  server.release();
  await wait(100);
  assert.equal(page.$('#local-blend').value, 'plus', "the server shown keeps its own");
  assert.equal(page.status(), '');
  await wait(SAVE_DELAY);
  const saved = await page.profiles();
  assert.equal(saved.fast.blend, 'plus');
  assert.equal(Object.hasOwn(saved.ai, 'blend'), false, 'the server tested is left as it was: its test never finished');
});

test('a result for a voice changed while the test ran offers no blend hint', async () => {
  const server = heldServer(async (voice, held) => { await held; return refused(); });
  const page = await open({ voice: 'af_heart+bf_emma', voices: 'af_heart+bf_emma, af_sky' }, server);
  page.$('#local-test').click();
  await until(() => server.sent.length === 1, 'the speech request');
  page.$('#local-voices').value = 'af_sky';
  page.$('#local-voices').dispatchEvent(new page.window.Event('input', { bubbles: true }));
  server.release();
  await until(() => /^Local server 500/.test(page.status()), 'the test to fail');
  assert.equal(page.shown('#local-test-blend-box'), false);
});

test('a retry whose voice is changed while it runs passes, but sets nothing: it was a test of another voice', async () => {
  const server = heldServer(async (voice, held) => {
    if (voice.includes('+')) return refused();
    await held;
    return audio();
  });
  const page = await open({ voice: 'af_heart+bf_emma', voices: 'af_heart+bf_emma, af_sky' }, server);
  page.$('#local-test').click();
  await until(() => page.shown('#local-test-blend-box'), 'the hint');
  page.$('#local-test-blend').click();
  await until(() => server.sent.length === 2, 'the retry');
  page.$('#local-voices').value = 'af_sky';
  page.$('#local-voices').dispatchEvent(new page.window.Event('input', { bubbles: true }));
  server.release();
  await until(() => /^The server works/.test(page.status()), 'the retry to pass');
  assert.equal(page.status(), 'The server works. Playing the sample.');
  assert.equal(page.$('#local-blend').value, '');
  await wait(SAVE_DELAY);
  assert.equal(Object.hasOwn((await page.profiles()).ai, 'blend'), false);
});
