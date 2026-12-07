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

async function open(fields, server = localAI()) {
  const profile = await browserProfile({ settings: serverWith(fields) });
  const page = await openPage('options.html', { profile, hash: '#voices', fetch: server.fetch });
  // No audio here: the sample is made, and "played" at once.
  page.window.URL.createObjectURL = () => 'blob:sample';
  page.window.URL.revokeObjectURL = () => {};
  page.window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  const shown = (id) => !page.$(id).hidden;
  return { ...page, server, shown, status: () => page.$('#local-test-status').textContent };
}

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
  await until(() => /^The server works/.test(page.status()), 'the second test to pass');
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

test('when the other way fails too, the blend was not the trouble: Voice blends goes back as it was', async () => {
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
  await until(() => /didn't help/.test(page.status()), 'the second test to fail');
  assert.deepEqual(sent, ['af_heart+bf_emma', 'af_heart,bf_emma']);
  assert.match(page.status(), /^Local server 404: Not Found.* Writing the blend the other way didn't help, so Voice blends is back to Send as written\.$/);
  assert.equal(page.$('#local-blend').value, '');
  assert.equal(page.shown('#local-test-blend-box'), false, 'no offer to flip back');
  await wait(SAVE_DELAY);
  assert.equal(Object.hasOwn((await page.stored()).localServerProfiles[0], 'blend'), false, 'nothing saved');
});
