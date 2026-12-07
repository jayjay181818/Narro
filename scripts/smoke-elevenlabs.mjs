// ElevenLabs paths in the built extension, against a synthetic HTTPS mock (mock-elevenlabs-server.mjs)
// that Chrome is pointed at in place of api.elevenlabs.io: no request reaches ElevenLabs, and the
// key is made up. Checks that ordinary playback uses the plain endpoint, that timestamps are asked
// for only when words are followed, that a cached clip isn't bought again when that setting
// changes, that audio without an alignment plays with estimated timings, that a failure that may
// have been billed isn't sent again, and that an export is quoted from the characters it then sends.
// Then the export quote's life: two settings tabs pressing Start at once start one export, a price
// changed in models.json after the quote needs the new quote accepted, a dismissed quote leaves no
// text in session storage, and a quote outlives the service worker stopping before Start.
// It runs a temporary copy of the built extension, so it can change models.json.
//
//   CHROME_FOR_TESTING=<path to chrome> node scripts/smoke-elevenlabs.mjs [dist]
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { launch, sendAsWorker } from './smoke-browser.mjs';
import { startElevenLabsMock } from './mock-elevenlabs-server.mjs';

const executablePath = process.env.CHROME_FOR_TESTING;
if (!executablePath) throw new Error('Set CHROME_FOR_TESTING to the Chrome for Testing executable.');
const dist = mkdtempSync(join(tmpdir(), 'narro-smoke-dist-'));
cpSync(resolve(process.argv[2] || 'dist'), dist, { recursive: true });
const setRate = (model, per1kCharacters) => {
  const file = join(dist, 'models.json');
  const models = JSON.parse(readFileSync(file, 'utf8'));
  models.cost.elevenlabs[model] = { prices: [{ per1kCharacters }] };
  writeFileSync(file, JSON.stringify(models));
};
const results = [];
const pass = (name) => { results.push(name); console.log(`PASS: ${name}`); };

const settings = (voiceId, highlightWords) => ({
  engine: 'elevenlabs', rate: 1, highlightWords,
  elevenlabs: { apiKey: 'xi-synthetic-key', model: 'eleven_flash_v2_5', voiceId },
});

// Speaks `text` in the offscreen player and collects its events until it has started (or failed)
// and, unless it failed, sent its word timings.
// The settings page listens for the player's events; the command comes from the service worker, the
// only place the player takes one from (a page's { target: 'offscreen' } is ignored).
async function speak(options, seq, text, speechSettings, lang = 'en') {
  const tabId = await options.evaluate(async (seq) => {
    const tabId = (await chrome.tabs.getCurrent()).id;
    window.heard ??= {};
    window.heard[seq] = new Promise((resolve, reject) => {
      const events = {};
      const timer = setTimeout(() => reject(new Error(`timed out: ${JSON.stringify(Object.keys(events))}`)), 15000);
      chrome.runtime.onMessage.addListener(function listen(m) {
        if (m.type !== 'tts-event' || m.tabId !== tabId || m.seq !== seq) return;
        events[m.event] = m;
        if (m.event === 'error' || (events.started && events.words)) {
          clearTimeout(timer);
          chrome.runtime.onMessage.removeListener(listen);
          resolve(events);
        }
      });
    });
    window.heard[seq].catch(() => {});
    return tabId;
  }, seq);
  await sendAsWorker(options.browser(), { target: 'offscreen', cmd: 'speak', seq, tabId, text, settings: speechSettings, lang }, { wake: options });
  return options.evaluate((seq) => window.heard[seq], seq);
}

let holdFirst;
const mock = await startElevenLabsMock({ beforeReply: (text) => {
  if (holdFirst?.text === text) {
    holdFirst.arrived.resolve();
    return holdFirst.released.promise;
  }
} });
let run;
try {
  run = await launch(executablePath, dist, { map: { 'api.elevenlabs.io': `127.0.0.1:${mock.port}` }, args: ['--ignore-certificate-errors'] });
  // The player's document, made as the background makes it.
  await run.options.evaluate(() => chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['AUDIO_PLAYBACK', 'WORKERS'], justification: 'Smoke test' }));

  let events = await speak(run.options, 1, 'Boats left early in the morning.', settings('voice-a', false));
  assert.ok(events.started, events.error?.message);
  assert.deepEqual(mock.requests.map((r) => [r.voice, r.timestamps]), [['voice-a', false]]);
  assert.equal(mock.requests[0].key, 'xi-synthetic-key');
  assert.equal(events.words.source, 'estimate');
  assert.equal(events.words.fallback, undefined);
  pass('ordinary playback uses the plain endpoint; its word timings are estimated');

  events = await speak(run.options, 2, 'Boats left early in the morning.', settings('voice-a', true));
  assert.ok(events.started);
  assert.equal(mock.requests.length, 1, 'the cached clip is played, not bought again with timestamps');
  assert.equal(events.words.source, 'estimate');
  assert.equal(events.words.fallback, 'not-requested');
  pass('turning word following on reuses a cached clip, with an estimate that says why');

  events = await speak(run.options, 3, 'Ships came back late.', settings('voice-a', true));
  assert.ok(events.started);
  assert.deepEqual(mock.requests.at(-1), { voice: 'voice-a', timestamps: true, text: 'Ships came back late.', key: 'xi-synthetic-key' });
  assert.equal(events.words.source, 'provider');
  assert.deepEqual(events.words.words.map((w) => 'Ships came back late.'.slice(w.start, w.end)), ['Ships', 'came', 'back', 'late']);
  pass('with word following on, a new clip is asked for with timestamps and carries them');

  events = await speak(run.options, 4, 'Ships came back late.', settings('voice-a', false));
  assert.equal(mock.requests.length, 2, 'and that clip serves ordinary playback too');
  assert.equal(events.words.source, 'provider');

  events = await speak(run.options, 5, 'No timing came with this.', settings('no-alignment', true));
  assert.ok(events.started, 'the audio plays');
  assert.equal(mock.requests.filter((r) => r.voice === 'no-alignment').length, 1);
  assert.equal(events.words.source, 'estimate');
  assert.equal(events.words.fallback, 'alignment-unavailable');
  assert.equal(events.words.words.length, 5);
  pass('audio that comes without an alignment plays once, with estimated timings');

  const before = mock.requests.length;
  for (const [seq, highlightWords] of [[6, false], [7, true]]) {
    events = await speak(run.options, seq, `This one fails ${seq}.`, settings('server-error', highlightWords));
    assert.ok(events.error, 'the player reports the error');
  }
  await new Promise((r) => setTimeout(r, 4500)); // longer than the retry waits
  assert.equal(mock.requests.length - before, 2, 'one request each: a server error may have been billed');
  pass('a server error is reported, not sent again by itself');

  // A clip fetched ahead that failed isn't asked for again when reading reaches it: that speak gets
  // the error. Playing it again after that is someone's choice, and asks afresh.
  const ahead = 'Fetched ahead, and it failed.';
  const aheadCount = () => mock.requests.filter((r) => r.text === ahead).length;
  await sendAsWorker(run.browser, { target: 'offscreen', cmd: 'prefetch', texts: [ahead], settings: settings('server-error', false), lang: 'en' }, { wake: run.options });
  for (let i = 0; i < 50 && aheadCount() < 1; i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(aheadCount(), 1, 'the prefetch asked once');
  events = await speak(run.options, 8, ahead, settings('server-error', false));
  assert.ok(events.error, 'reading it reports the error');
  assert.equal(aheadCount(), 1, 'without asking again');
  events = await speak(run.options, 9, ahead, settings('server-error', false));
  assert.ok(events.error);
  assert.equal(aheadCount(), 2, 'playing it again once the error was shown asks afresh');
  pass('a clip fetched ahead that failed is reported when reached, not asked for again by itself');

  // An export, with word following on: quoted from the rate a 1,000 characters before anything is
  // sent, then made with the plain endpoint, sending exactly the characters quoted.
  const exportSettings = settings('voice-b', true);
  await run.options.evaluate((s) => {
    const clean = { ...s, elevenlabs: { ...s.elevenlabs, apiKey: '' } };
    return chrome.storage.local.set({ settings: clean });
  }, exportSettings);
  await new Promise((r) => setTimeout(r, 800));
  await run.options.$eval('#elevenlabs-key', (el, key) => {
    el.value = key;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, exportSettings.elevenlabs.apiKey);
  await run.options.waitForFunction(async () => {
    const { secretStore } = await chrome.storage.local.get('secretStore');
    return secretStore?.mode === 'remember' && !!secretStore.box;
  });
  const sentences = [
    { text: 'Café notes 😀', blockIndex: 0 }, { text: 'One sentence — naïve.', blockIndex: 1 }, { text: 'Two sentences, 漢字.', blockIndex: 1 }, { text: 'The end.', blockIndex: 2 },
  ];
  const quoted = mock.requests.length;
  const { quote } = await run.options.evaluate((m) => chrome.runtime.sendMessage(m), { type: 'export-quote', sentences });
  assert.equal(quote.billing, 'per-character');
  assert.equal(quote.per1kCharacters, 0.04);
  assert.equal(mock.requests.length, quoted, 'nothing is sent for a quote');
  const exported = await run.options.evaluate(async (quoteId) => {
    const done = new Promise((resolve) => {
      chrome.runtime.onMessage.addListener(function listen(m) {
        if (m.target !== 'export' || m.exportId !== quoteId || (m.type !== 'export-done' && m.type !== 'export-failed')) return;
        chrome.runtime.onMessage.removeListener(listen);
        resolve(m);
      });
    });
    const started = await chrome.runtime.sendMessage({ type: 'export-start', quoteId });
    if (!started?.started) return { type: 'not-started', started };
    const result = await done;
    if (result.url) await chrome.runtime.sendMessage({ type: 'export-release', exportId: result.exportId });
    return result;
  }, quote.id);
  assert.equal(exported.type, 'export-done', JSON.stringify(exported));
  const sent = mock.requests.slice(quoted);
  assert.equal(sent.length, quote.requests, 'one request a clip');
  assert.ok(sent.every((r) => !r.timestamps && r.voice === 'voice-b'), 'export uses the plain endpoint, even with word following on');
  const sentCharacters = sent.reduce((sum, r) => sum + [...r.text].length, 0);
  assert.equal(quote.billedCharacters, sentCharacters, 'the quote counts the characters sent');
  assert.equal(quote.usd.likely, Math.round(sentCharacters * 0.04 * 1000) / 1e6);
  pass(`export: quoted US$${quote.usd.likely} for the ${sentCharacters} characters then sent, to the plain endpoint`);

  // --- The quote's life ------------------------------------------------------------------------
  const ask = (page, msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const kept = () => run.options.evaluate(() => chrome.storage.session.get('exportQuote').then((r) => r.exportQuote ?? null));
  // Waits for an export to finish, in the page that started it.
  const finished = (page, exportId) => page.evaluate((id) => new Promise((resolve) => {
    chrome.runtime.onMessage.addListener(function listen(m) {
      if (m.target !== 'export' || m.exportId !== id || (m.type !== 'export-done' && m.type !== 'export-failed')) return;
      chrome.runtime.onMessage.removeListener(listen);
      if (m.url) chrome.runtime.sendMessage({ type: 'export-release', exportId: id });
      resolve(m.type);
    });
  }), exportId);
  const fresh = (word) => [{ text: `${word} one.`, blockIndex: 0 }, { text: `${word} two.`, blockIndex: 1 }];

  // Two settings tabs press Start on the same quote at the same moment.
  const second = await run.browser.newPage();
  await second.goto(`chrome-extension://${run.id}/options.html`);
  await new Promise((r) => setTimeout(r, 1500));
  const { quote: shared } = await ask(run.options, { type: 'export-quote', sentences: fresh('Twice') });
  const asked = mock.requests.length;
  const done = finished(run.options, shared.id);
  const presses = await Promise.all([run.options, second].map((page) => ask(page, { type: 'export-start', quoteId: shared.id })));
  assert.equal(presses.filter((r) => r?.started).length, 1, JSON.stringify(presses));
  assert.deepEqual(presses.filter((r) => !r?.started).map((r) => r.code), ['no-quote']);
  assert.equal(await done, 'export-done');
  assert.equal(mock.requests.length - asked, shared.requests, 'each clip asked for once');
  assert.equal(await kept(), null);
  pass('export: two settings tabs pressing Start on one quote start one export');

  // The price changes between the quote and Start.
  const { quote: repriced } = await ask(run.options, { type: 'export-quote', sentences: fresh('Repriced') });
  assert.equal(repriced.per1kCharacters, 0.04);
  setRate('eleven_flash_v2_5', 0.05);
  const changed = await ask(second, { type: 'export-start', quoteId: repriced.id });
  assert.equal(changed.code, 'quote-changed', JSON.stringify(changed));
  assert.equal(changed.quote.per1kCharacters, 0.05);
  assert.notEqual(changed.quote.id, repriced.id);
  assert.equal((await ask(run.options, { type: 'export-start', quoteId: repriced.id })).code, 'no-quote');
  assert.equal(mock.requests.length - asked, shared.requests, 'nothing sent at a price nobody accepted');
  assert.ok((await kept()).clips.length, 'the new quote holds the text until it is dismissed');
  const alarm = () => run.options.evaluate(() => chrome.alarms.get('narro-export-quote').then((a) => a?.scheduledTime ?? null));
  assert.equal(await alarm(), changed.quote.expiresAt, "an alarm is set for the quote's expiry");
  assert.deepEqual(await ask(run.options, { type: 'export-dismiss', quoteId: changed.quote.id }), { dismissed: true });
  assert.equal(await kept(), null, 'no text is left in session storage');
  assert.equal(await alarm(), null, 'and the alarm goes with it');
  assert.equal((await ask(run.options, { type: 'export-start', quoteId: changed.quote.id })).code, 'no-quote');
  pass('export: a price changed after the quote needs the new quote accepted; a dismissed quote leaves no text');

  // An expired quote is cleared by its alarm alone, with the worker running and with it stopped.
  const stopper = await run.options.createCDPSession();
  await stopper.send('ServiceWorker.enable');
  for (const stopped of [false, true]) {
    await ask(run.options, { type: 'export-quote', sentences: fresh(stopped ? 'Asleep' : 'Awake') });
    // As if its time had come: expired in storage, and the alarm due in a second.
    await run.options.evaluate(async () => {
      const { exportQuote } = await chrome.storage.session.get('exportQuote');
      await chrome.storage.session.set({ exportQuote: { ...exportQuote, expiresAt: Date.now() - 1 } });
    });
    if (stopped) {
      await stopper.send('ServiceWorker.stopAllWorkers');
      await new Promise((r) => setTimeout(r, 500));
    }
    await run.options.evaluate(() => chrome.alarms.create('narro-export-quote', { when: Date.now() + 1000 }));
    for (let i = 0; i < 40 && (await kept()) !== null; i++) await new Promise((r) => setTimeout(r, 250));
    assert.equal(await kept(), null, `the alarm cleared the expired quote (worker ${stopped ? 'stopped' : 'running'})`);
    assert.equal(await alarm(), null);
  }
  pass('export: an expired quote is cleared by its alarm, with the service worker running or stopped');

  // The service worker stops between the quote and Start.
  const { quote: survivor } = await ask(run.options, { type: 'export-quote', sentences: fresh('Restarted') });
  const cdp = await run.options.createCDPSession();
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await new Promise((r) => setTimeout(r, 500));
  const worker = (await run.browser.targets()).find((t) => t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${run.id}/`));
  assert.equal(worker, undefined, 'the service worker stopped');
  const afterStop = mock.requests.length;
  const restartedDone = finished(run.options, survivor.id);
  const started = await ask(run.options, { type: 'export-start', quoteId: survivor.id });
  assert.equal(started.started, true, JSON.stringify(started));
  assert.equal(await restartedDone, 'export-done');
  assert.equal(mock.requests.length - afterStop, survivor.requests);
  assert.equal((await ask(second, { type: 'export-start', quoteId: survivor.id })).code, 'no-quote');
  pass('export: a quote outlives the service worker stopping, and is used once');

  // The first clip alone crosses this tiny limit. The second needs a new budget decision.
  const beforeBudget = mock.requests.length;
  await run.options.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.remove('usage');
    await chrome.storage.local.set({ settings: { ...settings, budget: { monthlyLimit: 0.0001, whenReached: 'stop' } } });
  });
  const quotedBudget = (await ask(run.options, { type: 'export-quote', sentences: fresh('Budget') })).quote;
  assert.equal(quotedBudget.requests, 2);
  assert.equal(mock.requests.length, beforeBudget, 'the quote synthesizes nothing');
  const limitDone = finished(run.options, quotedBudget.id);
  assert.ok((await ask(run.options, { type: 'export-start', quoteId: quotedBudget.id })).started);
  assert.equal(await limitDone, 'export-failed', 'the next clip must stop when the first one crosses the limit');
  const limited = await ask(run.options, { type: 'export-status', exportId: quotedBudget.id });
  assert.equal(limited.code, 'budget-reached');
  assert.equal(limited.partial?.completedClips, 1, 'the first clip stays saveable');
  assert.equal(mock.requests.length - beforeBudget, 1);
  const recorded = await run.options.evaluate(async () => {
    const { usage, settings } = await chrome.storage.local.get(['usage', 'settings']);
    await chrome.storage.local.set({ settings: { ...settings, budget: { monthlyLimit: 0 } } });
    return Object.values(usage.days).flatMap(Object.values);
  });
  assert.equal(recorded.reduce((s, row) => s + row.clips, 0), 1);
  assert.equal(recorded.reduce((s, row) => s + row.heardMs, 0), 0, 'saving audio is not listening');
  await ask(run.options, { type: 'export-release', exportId: quotedBudget.id });
  pass('export: the first clip is counted and saved, and the spending limit blocks the second request');

  // Hold the first mock response until a price increase or a real vault lock has taken effect.
  // The first clip was already sent. The next request must never reach the mock.
  await run.options.bringToFront();
  for (const reason of ['quote-changed', 'key-changed', 'keys-locked']) {
    if (reason === 'key-changed') {
      await run.options.evaluate(() => { location.hash = 'keys'; });
      await run.options.waitForSelector('#key-storage', { visible: true });
      await run.options.$eval('input[name="key-mode"][value="passphrase"]', (el) => el.click());
      await run.options.waitForSelector('#key-new', { visible: true });
      await run.options.type('#key-new', 'synthetic test passphrase');
      await run.options.type('#key-confirm', 'synthetic test passphrase');
      await run.options.$eval('#key-setup-save', (el) => el.click());
      await run.options.waitForFunction(() => document.querySelector('#key-storage').dataset.mode === 'passphrase' && document.querySelector('#key-setup').hidden, { polling: 100 });
    }
    const before = mock.requests.length;
    const sentences = fresh(reason);
    const q = (await ask(run.options, { type: 'export-quote', sentences })).quote;
    assert.equal(q.requests, 2);
    holdFirst = { text: sentences[0].text, arrived: Promise.withResolvers(), released: Promise.withResolvers() };
    await run.options.evaluate((id) => {
      globalThis.exportTerminal = new Promise((resolve) => {
        const timeout = setTimeout(() => resolve({ code: 'no-terminal-event' }), 20_000);
        chrome.runtime.onMessage.addListener(function listen(m) {
          if (m.target !== 'export' || m.exportId !== id || !['export-failed', 'export-done', 'export-partial'].includes(m.type)) return;
          clearTimeout(timeout);
          chrome.runtime.onMessage.removeListener(listen);
          resolve({ code: m.code, partial: m.partial });
        });
      });
    }, q.id);
    try {
      assert.ok((await ask(run.options, { type: 'export-start', quoteId: q.id })).started);
      await Promise.race([holdFirst.arrived.promise, new Promise((_, reject) => {
        setTimeout(() => reject(new Error('first clip never arrived')), 10_000).unref();
      })]);
      if (reason === 'quote-changed') setRate('eleven_flash_v2_5', q.per1kCharacters * 2);
      else {
        await run.options.$eval('#key-lock-now', (el) => el.click());
        await run.options.waitForFunction(() => document.querySelector('#elevenlabs-key').disabled, { polling: 100 });
        if (reason === 'key-changed') {
          await run.options.type('#key-passphrase', 'synthetic test passphrase');
          await run.options.$eval('#key-unlock', (form) => form.requestSubmit());
          await run.options.waitForFunction(() => !document.querySelector('#elevenlabs-key').disabled, { polling: 100 });
        }
      }
    } finally {
      holdFirst.released.resolve();
      holdFirst = null;
    }
    const terminal = await run.options.evaluate(() => globalThis.exportTerminal);
    assert.equal(terminal.code, reason);
    assert.equal(mock.requests.length - before, 1);
    pass(`export: ${reason} during the first clip stops the next provider request`);
  }
} finally {
  await run?.browser.close().catch(() => {});
  await mock.close();
  rmSync(dist, { recursive: true, force: true });
}
console.log(`\n${results.length} checks passed.`);
