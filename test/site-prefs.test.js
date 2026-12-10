import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import {
  MAX_SITE_OVERRIDES,
  normalizeHost,
  siteHostOf,
  normalizeSiteOverrides,
  overrideForHost,
  resolveSettingsForHost,
  setSiteOverride,
  removeSiteOverride,
} from '../src/site-prefs.js';

test('siteHostOf and normalizeHost extract lowercase hostnames and reject invalid or non-web URLs', () => {
  assert.equal(siteHostOf('https://Docs.Google.com/document/d/123'), 'docs.google.com');
  assert.equal(siteHostOf('http://en.wikipedia.org:8080/wiki/Test'), 'en.wikipedia.org');
  assert.equal(siteHostOf('chrome://settings/'), '');
  assert.equal(siteHostOf('chrome-extension://abc/reader.html'), '');
  assert.equal(siteHostOf('file:///C:/paper.pdf'), '');
  assert.equal(siteHostOf('not a url'), '');

  assert.equal(normalizeHost('  EN.Wikipedia.ORG. '), 'en.wikipedia.org');
  assert.equal(normalizeHost('https://News.Example.com/story'), 'news.example.com');
  assert.equal(normalizeHost('example.com/path'), '');
  assert.equal(normalizeHost('user@example.com'), '');
  assert.equal(normalizeHost(''), '');
});

test('normalizeSiteOverrides validates, clamps rate, strips API keys, deduplicates hosts, and caps at 200', () => {
  const list = normalizeSiteOverrides([
    null,
    { host: 'invalid host', rate: 1.5 },
    { host: 'empty.example.com' },
    {
      host: 'Docs.Google.com',
      rate: 4.5,
      voice: { engine: 'openai', options: { model: 'gpt-realtime-2.1-mini', voice: 'cedar', apiKey: 'sk-LEAK' } },
    },
    { host: 'docs.google.com', rate: 0.8 }, // duplicate host ignored
    { host: 'wiki.example.org', rate: 0.2 }, // clamped to 0.5
  ]);
  assert.equal(list.length, 2);
  assert.equal(list[0].host, 'docs.google.com');
  assert.equal(list[0].rate, 3);
  assert.equal(list[0].voice.engine, 'openai');
  assert.equal(list[0].voice.options.voice, 'cedar');
  assert.equal('apiKey' in list[0].voice.options, false, 'API key is stripped from voice snapshot');
  assert.equal(list[1].host, 'wiki.example.org');
  assert.equal(list[1].rate, 0.5);

  const many = Array.from({ length: 220 }, (_, i) => ({ host: `site${i}.example.com`, rate: 1.2 }));
  assert.equal(normalizeSiteOverrides(many).length, MAX_SITE_OVERRIDES);
});

test('resolveSettingsForHost merges rate and voice without mutating base settings', () => {
  const base = {
    ...structuredClone(DEFAULT_SETTINGS),
    engine: 'kokoro',
    rate: 1.0,
    kokoro: { voice: 'af_heart', device: 'auto' },
    siteOverrides: [
      { host: 'en.wikipedia.org', rate: 1.4 },
      {
        host: 'docs.google.com',
        rate: 1.2,
        voice: { engine: 'gemini', options: { model: 'gemini-3.8-flash-tts', voice: 'Puck' } },
      },
      {
        host: 'missing-server.example.com',
        rate: 1.6,
        voice: { engine: 'localServer', profile: 'deleted-profile', options: { voice: 'x' } },
      },
    ],
  };
  const snapshot = structuredClone(base);

  // Non-matching host returns base untouched.
  assert.equal(resolveSettingsForHost(base, 'unmatched.example.com'), base);
  assert.equal(resolveSettingsForHost(base, ''), base);

  // Rate-only override.
  const wiki = resolveSettingsForHost(base, 'EN.WIKIPEDIA.ORG');
  assert.equal(wiki.rate, 1.4);
  assert.equal(wiki.engine, 'kokoro');
  assert.deepEqual(base, snapshot, 'base settings not mutated');

  // Voice + rate override.
  const docs = resolveSettingsForHost(base, 'docs.google.com');
  assert.equal(docs.rate, 1.2);
  assert.equal(docs.engine, 'gemini');
  assert.equal(docs.gemini.voice, 'Puck');
  assert.deepEqual(base, snapshot, 'base settings not mutated');

  // Deleted local server profile falls back to base voice while keeping valid rate override.
  const missing = resolveSettingsForHost(base, 'missing-server.example.com');
  assert.equal(missing.rate, 1.6);
  assert.equal(missing.engine, 'kokoro');
});

test('setSiteOverride and removeSiteOverride perform pure updates, partial patches, and cleanup', () => {
  let overrides = [];
  overrides = setSiteOverride(overrides, 'en.wikipedia.org', { rate: 1.5 });
  assert.deepEqual(overrideForHost(overrides, 'en.wikipedia.org'), { host: 'en.wikipedia.org', rate: 1.5 });

  // Merge voice while keeping existing rate.
  overrides = setSiteOverride(overrides, 'en.wikipedia.org', {
    voice: { engine: 'kokoro', options: { voice: 'bm_george', device: 'auto' } },
  });
  const entry = overrideForHost(overrides, 'en.wikipedia.org');
  assert.equal(entry.rate, 1.5);
  assert.equal(entry.voice.options.voice, 'bm_george');

  // Clear rate explicitly with null; voice stays.
  overrides = setSiteOverride(overrides, 'en.wikipedia.org', { rate: null });
  assert.equal(overrideForHost(overrides, 'en.wikipedia.org').rate, undefined);
  assert.equal(overrideForHost(overrides, 'en.wikipedia.org').voice.options.voice, 'bm_george');

  // Clear voice too; entry is removed automatically.
  overrides = setSiteOverride(overrides, 'en.wikipedia.org', { voice: null });
  assert.equal(overrides.length, 0);

  // removeSiteOverride removes matching host.
  overrides = setSiteOverride([], 'a.example.com', { rate: 1.3 });
  overrides = setSiteOverride(overrides, 'b.example.com', { rate: 1.7 });
  overrides = removeSiteOverride(overrides, 'A.EXAMPLE.COM');
  assert.deepEqual(overrides.map((o) => o.host), ['b.example.com']);
});
