import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

// Pausing once a clip has been heard to the end (in the silence between paragraphs, or just as the
// clip ends) and pressing Play reads on from the next clip: the player would only play the ended
// clip again from its start, and a system voice would read its sentence again.

const bundle = (await build({ entryPoints: ['src/content.js'], bundle: true, write: false, format: 'iife', platform: 'browser', target: 'chrome116' })).outputFiles[0].text;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function page(engine) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><article><p>The copper bridge crosses the river.</p><p>Wild swans return to the valley.</p></article></body></html>', { url: 'https://example.com/a', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const listeners = new Set();
  const messages = [];
  window.structuredClone = structuredClone;
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  window.Range.prototype.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 10, right: 200, width: 190, height: 20 });
  window.Range.prototype.getClientRects = () => [window.Range.prototype.getBoundingClientRect()];
  window.chrome = {
    runtime: {
      id: 'narro',
      onMessage: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
      connect: () => ({ onDisconnect: { addListener() {} } }),
      sendMessage: async (message) => {
        messages.push(message);
        if (message.type === 'cached') return { index: -1 };
        // The offscreen player still holds an ended clip and plays it again; a system voice has nothing to resume.
        if (message.type === 'resume') return { resumed: engine !== 'system' };
        return { ok: true };
      },
    },
    storage: { local: { get: async (key) => (key === 'settings' ? { settings: { engine } } : {}), set: async () => {} }, onChanged: { addListener() {} } },
  };
  window.eval(bundle);
  const message = (value) => { for (const listener of listeners) listener(value, {}, () => {}); };
  const speaks = () => messages.filter((m) => m.type === 'speak');
  return {
    close: () => dom.window.close(),
    control: (action) => message({ type: 'control', action }),
    event: (event, seq) => message({ type: 'tts-event', event, seq }),
    speaks,
    sentSince: (count) => messages.slice(count).filter((m) => m.type === 'speak' || m.type === 'resume').map(({ type, seq, text }) => ({ type, seq, text })),
    count: () => messages.length,
  };
}

for (const engine of ['kokoro', 'system']) {
  test(`${engine}: Play after pausing in the silence between paragraphs reads the next paragraph`, async () => {
    const p = page(engine);
    try {
      p.control('toggle');
      await wait(50);
      const [first] = p.speaks();
      assert.equal(first.text, 'The copper bridge crosses the river.');
      p.event('started', first.seq);
      p.event('ended', first.seq); // the pause between paragraphs starts
      await wait(50);
      p.control('toggle'); // pause, in that silence
      await wait(400);
      const before = p.count();
      p.control('toggle'); // Play
      await wait(50);
      const sent = p.sentSince(before);
      assert.deepEqual(sent.map((m) => m.type), ['speak'], JSON.stringify(sent));
      assert.equal(sent[0].text, 'Wild swans return to the valley.');
    } finally {
      p.close();
    }
  });

  test(`${engine}: a clip that ends just after Pause is pressed isn't read again on Play`, async () => {
    const p = page(engine);
    try {
      p.control('toggle');
      await wait(50);
      const [first] = p.speaks();
      p.event('started', first.seq);
      p.control('toggle'); // pause
      p.event('ended', first.seq); // the clip had ended before the pause reached the player
      await wait(10);
      const before = p.count();
      p.control('toggle'); // Play
      await wait(50);
      const sent = p.sentSince(before);
      assert.deepEqual(sent.map((m) => m.type), ['speak'], JSON.stringify(sent));
      assert.equal(sent[0].text, 'Wild swans return to the valley.');
    } finally {
      p.close();
    }
  });

  test(`${engine}: Play after pausing mid-clip still resumes that clip`, async () => {
    const p = page(engine);
    try {
      p.control('toggle');
      await wait(50);
      const [first] = p.speaks();
      p.event('started', first.seq);
      p.control('toggle'); // pause, mid-clip
      await wait(10);
      const before = p.count();
      p.control('toggle'); // Play
      await wait(50);
      const sent = p.sentSince(before);
      assert.deepEqual(sent[0], { type: 'resume', seq: first.seq, text: undefined });
      // A system voice has nothing to resume: it reads the same sentence again, as before.
      if (engine === 'system') assert.equal(sent[1]?.text, 'The copper bridge crosses the river.');
      else assert.equal(sent.length, 1);
    } finally {
      p.close();
    }
  });
}
