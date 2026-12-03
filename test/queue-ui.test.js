import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { setUpQueue, itemStatus, itemName, queueSummary } from '../src/queue-ui.js';

const ITEMS = [
  { id: 'a', url: 'https://news.example/rivers', title: 'Rivers of the North', status: 'queued', addedAt: 1 },
  { id: 'b', url: 'https://news.example/second', title: '', status: 'queued', addedAt: 2 },
  { id: 'c', url: 'https://blog.example.org/empty', title: 'Empty page', status: 'failed', error: 'no-text', addedAt: 3 },
  { id: 'd', url: 'https://例え.jp/記事', title: 'مقالة', status: 'needs-access', error: 'needs-access', addedAt: 4 },
  { id: 'e', url: 'https://papers.example/report.pdf', title: 'Report', status: 'done', pdf: true, addedAt: 5 },
];
const VIEW = { active: true, current: { id: 'a', phase: 'reading' }, items: ITEMS };

// popup.html or the settings page's queue panel (options.html), with the extension faked: what's
// sent to the service worker is recorded, answered by `answer`, and the queue's changes delivered as
// Chrome would.
async function page({ popup = false, view = VIEW, paused = false, canAdd = true, answer = () => ({ ok: true }) } = {}) {
  const file = popup ? 'popup.html' : 'options.html';
  const html = readFileSync(`src/${file}`, 'utf8').replace(/<script[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { url: `chrome-extension://narro/${file}`, pretendToBeVisual: true });
  const { window } = dom;
  const sent = [];
  const listeners = [];
  const storageListeners = [];
  const asked = [];
  const created = [];
  const chrome = {
    runtime: { onMessage: { addListener: (fn) => listeners.push(fn) }, getURL: (path) => `chrome-extension://narro/${path}` },
    storage: {
      session: { get: async () => ({ readerState: paused ? { tabId: 7, status: 'paused' } : { tabId: 7, status: 'playing' } }) },
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
    tabs: { query: async () => [{ id: 42, index: 0 }], create: async (info) => { created.push(info); return { id: 99 }; } },
    permissions: { request: (info) => { asked.push(info); return Promise.resolve(true); } },
  };
  Object.assign(globalThis, { document: window.document, window, chrome });
  const send = async (message) => {
    sent.push(message);
    if (message.action === 'get') return structuredClone(view);
    if (message.action === 'origins') return { origins: ['https://xn--r8jz45g.jp/*'] };
    return answer(message);
  };
  const said = [];
  const opened = [];
  const root = window.document.querySelector(popup ? '#queue' : '#section-queue');
  // Before it's set up: every control in place, and the ones that do something disabled.
  const before = [...root.querySelectorAll('button')].filter((b) => !b.closest('.queue-list') && b.id !== 'queue-allow')
    .map((b) => [b.id || b.textContent.trim(), b.disabled]);
  await setUpQueue(root, { mode: popup ? 'popup' : 'page', canAdd, send, setStatus: (text, error) => said.push([text, error]), openSettings: (section) => opened.push(section) });
  const $ = (selector) => root.querySelector(selector);
  const rows = () => [...root.querySelectorAll('.queue-list .queue-item')].map((li) => ({
    title: li.querySelector('.queue-title').textContent,
    status: li.querySelector('.queue-status').textContent,
    buttons: [...li.querySelectorAll('button')].map((b) => `${b.getAttribute('aria-label')}${b.disabled ? ' (disabled)' : ''}`),
  }));
  const changed = (next) => { for (const fn of listeners) fn({ type: 'queue-changed', queue: structuredClone(next) }); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { window, $, sent, said, asked, created, opened, before, rows, changed, settle, storageListeners };
}

test('how each page in the queue stands, in words', () => {
  assert.equal(itemStatus(ITEMS[0], VIEW), 'Reading');
  assert.equal(itemStatus(ITEMS[0], VIEW, true), 'Paused');
  assert.equal(itemStatus(ITEMS[0], { ...VIEW, active: false }), 'Stopped here');
  assert.equal(itemStatus(ITEMS[0], { ...VIEW, current: { id: 'a', phase: 'opening' } }), 'Opening…');
  assert.equal(itemStatus(ITEMS[1], VIEW), 'Waiting');
  assert.equal(itemStatus(ITEMS[2], VIEW), 'No text to read');
  assert.equal(itemStatus(ITEMS[3], VIEW), 'Needs access to xn--r8jz45g.jp');
  assert.equal(itemStatus(ITEMS[4], VIEW), 'Read');
  assert.equal(itemStatus({ ...ITEMS[2], error: 'other-site' }, VIEW), "Went on to a site Narro can't read");
  assert.equal(itemName({ url: 'https://xn--r8jz45g.jp/%E8%A8%98%E4%BA%8B', title: '' }), 'xn--r8jz45g.jp/記事');
  assert.equal(itemName({ url: 'https://news.example/a%2Fb', title: '' }), 'news.example/a%2Fb', 'an escaped slash stays escaped');
  assert.equal(queueSummary(VIEW), 'Reading · 1 waiting · 1 needs access');
  assert.equal(queueSummary({ active: false, current: null, items: [] }), 'The queue is empty');
  assert.equal(queueSummary({ active: false, current: null, items: [ITEMS[4]] }), 'nothing waiting');
});

test("the settings page lists the queue: each page's title, how it stands, and its buttons named for it", async () => {
  const p = await page();
  await p.settle();
  assert.deepEqual(p.rows(), [
    { title: 'Rivers of the North', status: 'Reading', buttons: ['Move up: Rivers of the North (disabled)', 'Move down: Rivers of the North', 'Remove: Rivers of the North'] },
    { title: 'news.example/second', status: 'Waiting', buttons: ['Move up: news.example/second', 'Move down: news.example/second', 'Remove: news.example/second'] },
    { title: 'Empty page', status: 'No text to read', buttons: ['Read again: Empty page', 'Move up: Empty page', 'Move down: Empty page', 'Remove: Empty page'] },
    { title: 'مقالة', status: 'Needs access to xn--r8jz45g.jp', buttons: ['Read again: مقالة', 'Move up: مقالة', 'Move down: مقالة', 'Remove: مقالة'] },
    { title: 'Report', status: 'Read', buttons: ['Move up: Report', 'Move down: Report (disabled)', 'Remove: Report'] },
  ]);
  const current = p.$('.queue-list .queue-item');
  assert.equal(current.getAttribute('aria-current'), 'true');
  assert.equal(p.$('.queue-list .queue-item:nth-child(4) .queue-title').dir, 'auto', 'each title runs in its own direction');
  assert.equal(p.$('.queue-list .queue-item:last-child .queue-pdf').textContent, 'PDF');
  assert.equal(p.$('.queue-list').innerHTML.includes('<script'), false);
  assert.deepEqual([p.$('#queue-play').textContent, p.$('#queue-stop').disabled, p.$('.queue-empty').hidden], ['Pause', false, true]);
  assert.equal(p.$('#queue-access').hidden, false);
  assert.equal(p.$('#queue-access-text').textContent, 'Pages waiting on xn--r8jz45g.jp need your permission for Narro to read them.');
  // Paused on the page: the button carries on.
  for (const fn of p.storageListeners) fn({ readerState: { newValue: { tabId: 7, status: 'paused' } } }, 'session');
  assert.equal(p.$('#queue-play').textContent, 'Resume');
  assert.equal(p.rows()[0].status, 'Paused');
  p.$('#queue-play').click();
  await p.settle();
  assert.deepEqual(p.sent.at(-1), { action: 'play' });
});

test('moving and removing with the keyboard keeps your place in the list', async () => {
  const p = await page();
  await p.settle();
  const button = (id, action) => p.$(`.queue-list .queue-item[data-id="${id}"] button[data-action="${action}"]`);
  button('b', 'down').focus();
  button('b', 'down').click();
  await p.settle();
  assert.deepEqual(p.sent.at(-1), { action: 'move', id: 'b', to: 2 });
  const order = (ids) => ({ ...VIEW, items: ids.map((id) => ITEMS.find((item) => item.id === id)) });
  p.changed(order(['a', 'c', 'b', 'd', 'e']));
  assert.equal(p.window.document.activeElement, button('b', 'down'), 'still on the moved page, to move it again');
  p.changed(order(['a', 'c', 'd', 'e', 'b']));
  assert.equal(p.window.document.activeElement, button('b', 'up'), 'at the end it can only go up');
  button('b', 'remove').focus();
  p.changed(order(['a', 'c', 'd', 'e']));
  assert.equal(p.window.document.activeElement, button('e', 'remove'), 'removed: on the page now in its place');
  button('a', 'up').click(); // disabled: nothing happens
  await p.settle();
  assert.notDeepEqual(p.sent.at(-1), { action: 'move', id: 'a', to: -1 });
});

test("access for the waiting pages is asked for on the click itself, before anything's awaited", async () => {
  const p = await page();
  await p.settle();
  p.$('#queue-allow').click();
  assert.deepEqual(p.asked, [{ origins: ['https://xn--r8jz45g.jp/*'] }], 'asked synchronously');
});

test('adding a page by its address says how it went', async () => {
  const codes = ['duplicate', 'invalid-url'];
  const p = await page({ answer: (message) => (message.action === 'add' ? (codes.length ? { code: codes.shift() } : { ok: true, id: 'f' }) : { ok: true }) });
  const add = async (value) => {
    p.$('#queue-url').value = value;
    p.$('#queue-add-form').dispatchEvent(new p.window.Event('submit', { cancelable: true }));
    await p.settle();
    await p.settle();
    return p.$('.queue-message').textContent;
  };
  assert.equal(await add('https://news.example/rivers'), 'That page is already waiting in the queue.');
  assert.equal(await add('ftp://files.example/x'), 'Narro can queue web pages only: addresses starting https:// or http://.');
  assert.equal(await add('https://news.example/third'), 'Added.');
  assert.equal(p.$('#queue-url').value, '', 'cleared for the next');
  assert.deepEqual(p.sent.filter((m) => m.action === 'add').at(-1), { action: 'add', url: 'https://news.example/third' });
});

test("the popup's row adds the page in the tab, and plays or skips the queue", async () => {
  const p = await page({ popup: true, view: { active: false, current: null, items: ITEMS.slice(1) }, answer: (message) => (message.action === 'add' ? { code: 'not-queueable' } : { ok: true }) });
  await p.settle();
  assert.deepEqual(p.before, [['queue-add', true], ['queue-toggle', true], ['queue-skip', true], ['queue-manage', false]], 'in place, disabled until set up');
  assert.equal(p.$('#queue-count').textContent, '1 waiting · 1 needs access');
  assert.deepEqual([p.$('#queue-toggle').getAttribute('aria-label'), p.$('#queue-toggle').disabled, p.$('#queue-skip').disabled, p.$('#queue-add').disabled], ['Play the queue', false, false, false]);
  // The list is in the popup too, to reorder and remove.
  assert.deepEqual(p.rows().map((row) => row.buttons.at(-1)), ITEMS.slice(1).map((item) => `Remove: ${item.title || item.url.replace('https://', '')}`).map((label) => label.replace('xn--r8jz45g.jp/記事', 'مقالة')));
  p.$('.queue-list .queue-item[data-id="c"] button[data-action="up"]').click();
  await p.settle();
  assert.deepEqual(p.sent.at(-1), { action: 'move', id: 'c', to: 0 });
  p.$('#queue-add').click();
  await p.settle();
  await p.settle();
  assert.deepEqual(p.sent.find((m) => m.action === 'add'), { action: 'add', tabId: 42 });
  assert.deepEqual(p.said.at(-1), ["A PDF chosen from this computer can't be queued: Narro opens a file only when you choose it.", true]);
  p.$('#queue-toggle').click();
  await p.settle();
  assert.deepEqual(p.sent.at(-1), { action: 'play' });
  p.changed({ active: true, current: { id: 'b', phase: 'reading' }, items: ITEMS.slice(1) });
  assert.equal(p.$('#queue-toggle').getAttribute('aria-label'), 'Pause the queue');
  assert.equal(p.$('#queue-count').textContent, 'Reading · none after this · 1 needs access');
  p.$('#queue-toggle').click();
  await p.settle();
  assert.deepEqual(p.sent.at(-1), { action: 'pause' });
  p.$('#queue-manage').click();
  await p.settle();
  assert.deepEqual(p.opened, ['queue'], "to the settings page's Reading queue tab");
});

test("on a page Chrome keeps extensions out of, the popup's Add to queue stays in place, disabled", async () => {
  const p = await page({ popup: true, canAdd: false, view: { active: false, current: null, items: [] } });
  await p.settle();
  assert.equal(p.$('#queue-add').disabled, true);
  assert.equal(p.$('#queue-count').textContent, 'The queue is empty');
  assert.deepEqual([p.$('#queue-toggle').disabled, p.$('#queue-skip').disabled], [true, true], 'nothing to play or skip');
  assert.equal(p.$('.queue-empty').hidden, false);
});

test("the settings page's controls are in place and disabled until set up", async () => {
  const p = await page();
  assert.deepEqual(p.before.map(([id, disabled]) => `${id}${disabled ? ' (disabled)' : ''}`), [
    'queue-play (disabled)', 'queue-skip-page (disabled)', 'queue-stop (disabled)', 'Add (disabled)', 'queue-clear-finished (disabled)', 'queue-clear-all (disabled)',
  ]);
  assert.equal(p.$('#queue-add-form button[type="submit"]').disabled, false);
});
