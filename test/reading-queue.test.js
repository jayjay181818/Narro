import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadingQueue, queueUrl, originPattern, MAX_ITEMS } from '../src/reading-queue.js';
import { memoryValue } from '../src/idb-kv.js';

// A simulated browser: tabs that load when told to, pages that start reading when asked (if Tellry
// may read their site), and a session that ends when the browser restarts. The queue's saved state
// lives in `store`, which outlives any one queue: a new queue over the same store is the service
// worker starting again.
function browser({ access = ['https://news.example/*', 'https://例え.jp/*'] } = {}) {
  const granted = new Set(access.map((pattern) => originPattern(pattern.replace('/*', '/'))));
  const tabs = new Map();
  const log = [];
  const views = [];
  let nextTab = 100;
  let session = false;
  const pdfs = new Set(); // addresses that turn out to be PDFs
  const env = {
    async getTab(id) {
      const tab = tabs.get(id);
      return tab ? { id: tab.id, status: tab.status, active: tab.active, windowId: tab.windowId, url: tab.url } : null;
    },
    async openTab(url, { active, windowId, pdf }) {
      const tab = { id: nextTab++, url, status: 'loading', active, windowId: windowId ?? 1, reading: 0, ...(pdf ? { reader: true } : {}) };
      tabs.set(tab.id, tab);
      log.push(['open', url, active, ...(pdf ? ['in reader view'] : [])]);
      return { id: tab.id, status: tab.status };
    },
    async startReading(id) {
      const tab = tabs.get(id);
      log.push(['read', id]);
      if (!tab || tab.status !== 'complete') return { code: 'unreadable' };
      if (!granted.has(originPattern(tab.url)) && !tab.activeTabGrant) return { code: 'needs-access' };
      if (pdfs.has(tab.url) && !tab.reader) return { code: 'pdf' }; // in Chrome's PDF viewer
      tab.reading++;
      tab.script = true; // Tellry's page script now runs in its document
      return { ok: true };
    },
    async stopReading(id) { log.push(['stop', id]); },
    async pauseReading(id) { log.push(['pause', id]); },
    async pageAlive(id) { return !!tabs.get(id)?.script; },
    async hasAccess(url) { return granted.has(originPattern(url)); },
    async isNewSession() {
      const fresh = !session;
      session = true;
      return fresh;
    },
    broadcast(view) { views.push(view); },
  };
  return {
    env, tabs, log, views, pdfs,
    store: memoryValue(),
    grant(pattern) { granted.add(pattern); },
    load(id) { tabs.get(id).status = 'complete'; },
    // The tab goes to another document (Tellry's script is not in it), or changes its address in place.
    navigate(id, { sameDocument = false } = {}) { if (!sameDocument) tabs.get(id).script = false; },
    tab(url) { return [...tabs.values()].find((tab) => tab.url === url); },
    userTab(url, extra = {}) {
      const tab = { id: nextTab++, url, status: 'complete', active: true, windowId: 1, reading: 0, ...extra };
      tabs.set(tab.id, tab);
      return tab;
    },
    restartBrowser() {
      session = false;
      tabs.clear();
    },
  };
}

let ids = 0;
const newQueue = (b) => createReadingQueue({ store: b.store, env: b.env, newId: () => `item-${++ids}`, now: () => 1_700_000_000_000 });
const page = (tab, documentId = `doc-${tab.id}`) => ({ tabId: tab.id, documentId });
const statuses = async (queue) => (await queue.get()).items.map((item) => item.status);

// The page in `tab` loads, starts reading (its first report), and reads to the end.
async function readThrough(queue, b, tab) {
  b.load(tab.id);
  await queue.tabUpdated(tab.id, { status: 'complete' });
  await queue.readerState(page(tab), 'loading');
  await queue.readerState(page(tab), 'playing');
  await queue.finished(page(tab));
  await queue.readerState(page(tab), 'idle'); // the page stops after reporting it finished
}

test('only web pages are queued, once each, with their titles tidied', async () => {
  const b = browser();
  const queue = newQueue(b);
  for (const url of ['javascript:alert(1)', 'file:///home/me/notes.html', 'chrome://settings', 'https://user:pw@news.example/', 'not a url', '']) {
    assert.deepEqual(await queue.add({ url }), { code: 'invalid-url' }, url);
  }
  const first = await queue.add({ url: 'https://news.example/story#comments', title: '  Rain\n in   the\tnorth ' });
  assert.ok(first.ok);
  assert.deepEqual(await queue.add({ url: 'https://news.example/story#top' }), { code: 'duplicate', id: first.id }, 'the same page, another anchor');
  // An international address is kept in the form Chrome opens; a title mixing scripts is kept as it is.
  assert.ok((await queue.add({ url: 'https://例え.jp/記事?id=7', title: '東京の天気 — Weather in Tokyo · الطقس' })).ok);
  const { items } = await queue.get();
  assert.deepEqual(items.map((item) => [item.url, item.title]), [
    ['https://news.example/story#comments', 'Rain in the north'],
    ['https://xn--r8jz45g.jp/%E8%A8%98%E4%BA%8B?id=7', '東京の天気 — Weather in Tokyo · الطقس'],
  ]);
  assert.equal(queueUrl('HTTPS://News.Example'), 'https://news.example/');
  assert.equal(originPattern('http://127.0.0.1:8080/a'), 'http://127.0.0.1/*', 'any port: a match pattern cannot name one');
});

test('a full queue makes room by dropping the oldest finished pages', async () => {
  const b = browser();
  const queue = newQueue(b);
  for (let i = 0; i < MAX_ITEMS; i++) assert.ok((await queue.add({ url: `https://news.example/${i}` })).ok);
  assert.deepEqual(await queue.add({ url: 'https://news.example/more' }), { code: 'queue-full' });
  await queue.skip(); // the first page, marked skipped without being read
  assert.ok((await queue.add({ url: 'https://news.example/more' })).ok);
  const { items } = await queue.get();
  assert.equal(items.length, MAX_ITEMS);
  assert.equal(items[0].url, 'https://news.example/1', 'the skipped page made room');
});

test('pages are read one after another, each in a tab of its own', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  assert.ok(one, 'the first page opened');
  assert.deepEqual(b.log, [['open', 'https://news.example/one', true]], 'nothing is asked of the page until it loads');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  assert.equal(one.reading, 1, 'it was asked to read once loaded');
  await queue.readerState(page(one), 'loading', 'Page one');
  assert.equal((await queue.get()).current.phase, 'reading');
  assert.equal((await queue.get()).items[0].title, 'Page one', 'the title the tab had');
  // Reading to the end opens the next page beside it, in front as the last one was.
  await queue.finished(page(one));
  await queue.readerState(page(one), 'idle');
  const two = b.tab('https://news.example/two');
  assert.ok(two);
  assert.equal(two.active, true);
  assert.equal((await queue.get()).active, true, "the first page's own stop did not pause the queue");
  await readThrough(queue, b, two);
  const done = await queue.get();
  assert.deepEqual(done.items.map((item) => item.status), ['done', 'done']);
  assert.equal(done.active, false);
  assert.equal(done.current, null);
  assert.ok(b.views.length > 0, 'pages were told of each change');
  assert.ok(b.views.every((view) => !JSON.stringify(view).includes('tabId')), 'without tab ids');
});

test('a page opened in the background keeps the next one in the background', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  one.active = false; // the user went back to another tab
  await readThrough(queue, b, one);
  assert.equal(b.tab('https://news.example/two').active, false);
});

test('the service worker can stop at any point and the queue carries on', async () => {
  const b = browser();
  let queue = newQueue(b);
  await queue.recover(); // the first start of the session
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.add({ url: 'https://news.example/three' });
  await queue.play();
  const one = b.tab('https://news.example/one');

  // Stopped while the first page loads: once it has loaded, starting again asks it to read.
  b.load(one.id);
  queue = newQueue(b);
  await queue.recover();
  assert.equal(one.reading, 1, 'reading started after the restart');
  // Stopped again before the page reported anything: asked again (the page ignores a repeat).
  queue = newQueue(b);
  await queue.recover();
  assert.equal(one.reading, 2);
  await queue.readerState(page(one), 'playing');
  // Stopped while the page reads: nothing to do; the page drives.
  queue = newQueue(b);
  await queue.recover();
  assert.equal(one.reading, 2);
  // The page's "finished" wakes a new worker, which moves on.
  queue = newQueue(b);
  await queue.recover();
  await queue.finished(page(one));
  const two = b.tab('https://news.example/two');
  assert.ok(two, 'the next page opened after the restart');

  // Stopped between saving "opening" and the tab existing: the page is opened (not skipped).
  const saved = await b.store.get();
  saved.current = { id: saved.items[2].id, tabId: null, phase: 'opening' };
  saved.items[1].status = 'done';
  await b.store.set(saved);
  queue = newQueue(b);
  await queue.recover();
  const three = b.tab('https://news.example/three');
  assert.ok(three, 'the page whose tab had not opened yet opened now');
  await readThrough(queue, b, three);
  assert.deepEqual(await statuses(queue), ['done', 'done', 'done']);
});

test('Chrome restarting leaves the queue waiting for Play, then it reopens the page it was on', async () => {
  const b = browser();
  let queue = newQueue(b);
  await queue.recover();
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  await queue.readerState(page(one), 'playing');

  b.restartBrowser();
  queue = newQueue(b);
  await queue.recover();
  let view = await queue.get();
  assert.equal(view.active, false, 'reading never starts by itself after a restart');
  assert.equal(view.current, null);
  assert.deepEqual(view.items.map((item) => item.status), ['queued', 'queued']);
  assert.equal(b.tabs.size, 0, 'no tab was opened');

  await queue.play();
  const reopened = b.tab('https://news.example/one');
  assert.ok(reopened, 'Play opens the page it was reading (which resumes where it stopped)');
  view = await queue.get();
  assert.equal(view.active, true);
});

test('closing the tab being read pauses the queue; Play opens the page again', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  await queue.readerState(page(one), 'playing');
  b.tabs.delete(one.id);
  await queue.tabRemoved(one.id);
  let view = await queue.get();
  assert.equal(view.active, false);
  assert.equal(view.current, null);
  assert.deepEqual(view.items.map((item) => item.status), ['queued', 'queued'], 'the page stays first in line');
  await queue.play();
  const again = b.tab('https://news.example/one');
  assert.ok(again && again.id !== one.id, 'opened in a new tab');
  view = await queue.get();
  assert.equal(view.current.id, view.items[0].id);
});

test('a tab closed while the service worker was stopped is noticed when it starts', async () => {
  const b = browser();
  let queue = newQueue(b);
  await queue.recover();
  await queue.add({ url: 'https://news.example/one' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  b.tabs.delete(one.id);
  queue = newQueue(b);
  await queue.recover();
  const view = await queue.get();
  assert.equal(view.current, null);
  assert.equal(view.active, false);
  assert.deepEqual(view.items.map((item) => item.status), ['queued']);
});

test('Skip stops the page being read and moves on; its late reports change nothing', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.add({ url: 'https://news.example/three' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  await queue.readerState(page(one), 'playing');
  await queue.skip();
  assert.deepEqual(b.log.at(-2), ['stop', one.id]);
  assert.ok(b.tab('https://news.example/two'));
  await queue.readerState(page(one), 'idle'); // the skipped page reports it stopped
  await queue.finished(page(one)); // or a stray "finished" from it
  let view = await queue.get();
  assert.equal(view.active, true);
  assert.deepEqual(view.items.map((item) => item.status), ['skipped', 'queued', 'queued']);
  // Skipping with nothing being read skips the next page.
  await queue.stop();
  await queue.remove(view.items[1].id);
  view = await queue.get();
  assert.deepEqual(view.items.map((item) => item.status), ['skipped', 'queued']);
});

test('stopping on the page pauses the queue; Play reads that page on in the same tab', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  await queue.readerState(page(one), 'playing');
  await queue.readerState(page(one), 'idle'); // the player's Stop, or another tab started reading
  let view = await queue.get();
  assert.equal(view.active, false);
  assert.ok(view.current, 'the page stays current');
  await queue.play();
  assert.equal(one.reading, 2, 'asked to read again, in the same tab');
  assert.equal(b.tabs.size, 1);
  // Pause pauses the page; the queue stays on.
  await queue.pause();
  assert.deepEqual(b.log.at(-1), ['pause', one.id]);
  view = await queue.get();
  assert.equal(view.active, true);
  // A site changing its address as you read (history.pushState) keeps its page: nothing changes.
  b.navigate(one.id, { sameDocument: true });
  await queue.tabUpdated(one.id, { status: 'loading' });
  await queue.tabUpdated(one.id, { status: 'complete' });
  view = await queue.get();
  assert.equal(view.current?.id, view.items[0].id);
  assert.equal(view.active, true);
  // Navigating the tab elsewhere hands it back to the user.
  b.navigate(one.id);
  await queue.tabUpdated(one.id, { status: 'loading' });
  assert.ok((await queue.get()).current, 'not until the new page has loaded');
  await queue.tabUpdated(one.id, { status: 'complete' });
  view = await queue.get();
  assert.equal(view.current, null);
  assert.equal(view.active, false);
});

test('reports from another page in the same tab, or of reading a selection, are ignored', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'https://news.example/two' });
  await queue.play();
  const one = b.tab('https://news.example/one');
  b.load(one.id);
  await queue.tabUpdated(one.id, { status: 'complete' });
  await queue.readerState(page(one, 'doc-a'), 'playing');
  await queue.finished(page(one, 'doc-b'));
  await queue.finished(page(one, 'doc-a'), { selection: true });
  await queue.finished({ tabId: 999, documentId: 'x' });
  assert.deepEqual(await statuses(queue), ['queued', 'queued']);
  await queue.finished(page(one, 'doc-a'));
  assert.deepEqual(await statuses(queue), ['done', 'queued']);
});

test('pages on sites Tellry may not read wait for access while the rest are read', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://blog.example.org/post' });
  await queue.add({ url: 'https://news.example/one' });
  await queue.add({ url: 'http://blog.example.org/other' });
  assert.deepEqual(await queue.neededOrigins(), ['https://blog.example.org/*', 'http://blog.example.org/*']);
  await queue.play();
  assert.deepEqual(b.log, [['open', 'https://news.example/one', true]], 'no tab opened for a page that cannot be read');
  assert.deepEqual(await statuses(queue), ['needs-access', 'queued', 'queued']);
  await readThrough(queue, b, b.tab('https://news.example/one'));
  assert.deepEqual(await statuses(queue), ['needs-access', 'done', 'needs-access'], 'passed over when its turn came');
  assert.equal((await queue.get()).active, false, 'the queue ended');
  // Access granted (from a page, on a click): those pages go back in line.
  b.grant('https://blog.example.org/*');
  await queue.accessChanged();
  assert.deepEqual(await statuses(queue), ['queued', 'done', 'needs-access']);
  assert.deepEqual(await queue.neededOrigins(), ['http://blog.example.org/*']);
});

test('a page that turns out unreadable, empty or elsewhere is marked and the queue moves on', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.add({ url: 'https://news.example/empty' });
  await queue.add({ url: 'https://news.example/moved' });
  await queue.add({ url: 'https://news.example/fine' });
  await queue.play();
  const empty = b.tab('https://news.example/empty');
  b.load(empty.id);
  await queue.tabUpdated(empty.id, { status: 'complete' });
  await queue.readerState(page(empty), 'loading');
  await queue.finished(page(empty), { outcome: 'no-text' });
  // The next address redirects to a site without access: Chrome refuses the script.
  const moved = b.tab('https://news.example/moved');
  moved.url = 'https://elsewhere.example/landing';
  b.load(moved.id);
  await queue.tabUpdated(moved.id, { status: 'complete' });
  const view = await queue.get();
  assert.deepEqual(view.items.map((item) => [item.status, item.error]), [['failed', 'no-text'], ['failed', 'other-site'], ['queued', undefined]]);
  assert.ok(b.tab('https://news.example/fine'), 'and the next one opened');
  // Retry puts a page back in line.
  await queue.retry(view.items[0].id);
  assert.deepEqual(await statuses(queue), ['queued', 'failed', 'queued']);
});

test('a page added from its tab is read there while that tab still shows it', async () => {
  const b = browser();
  const queue = newQueue(b);
  // A tab Tellry may read only because the popup was opened on it (no site access).
  const here = b.userTab('https://blog.example.org/post', { activeTabGrant: true });
  const moved = b.userTab('https://news.example/a');
  await queue.add({ url: here.url, title: 'Here', tabId: here.id });
  await queue.add({ url: moved.url, tabId: moved.id });
  moved.url = 'https://news.example/b'; // that tab went on to another page
  await queue.play();
  assert.equal(here.reading, 1, 'read in its own tab, without opening another');
  await queue.readerState(page(here), 'playing');
  await queue.finished(page(here));
  assert.ok(b.tab('https://news.example/a'), 'the page whose tab moved on was opened anew');
  assert.equal(moved.reading, 0);
});

test('closing a tab forgets it as the place to read its page', async () => {
  const b = browser();
  const queue = newQueue(b);
  const tab = b.userTab('https://news.example/a');
  await queue.add({ url: tab.url, tabId: tab.id });
  b.tabs.delete(tab.id);
  await queue.tabRemoved(tab.id);
  const reused = b.userTab('https://news.example/a'); // a new tab, maybe with the same id one day
  await queue.play();
  assert.ok([...b.tabs.values()].some((t) => t.id !== reused.id && t.url === 'https://news.example/a'));
});

test('removing, moving and clearing', async () => {
  const b = browser();
  const queue = newQueue(b);
  const a = await queue.add({ url: 'https://news.example/a' });
  const c = await queue.add({ url: 'https://news.example/c' });
  const d = await queue.add({ url: 'https://news.example/d' });
  await queue.move(d.id, 0);
  assert.deepEqual((await queue.get()).items.map((item) => item.id), [d.id, a.id, c.id]);
  await queue.play();
  const first = b.tab('https://news.example/d');
  b.load(first.id);
  await queue.tabUpdated(first.id, { status: 'complete' });
  // Removing the page being read stops it and goes on to the next.
  await queue.remove(d.id);
  assert.deepEqual(b.log.find(([what]) => what === 'stop'), ['stop', first.id]);
  assert.ok(b.tab('https://news.example/a'));
  await queue.skip();
  assert.deepEqual(await statuses(queue), ['skipped', 'queued']);
  await queue.clear('finished');
  assert.deepEqual((await queue.get()).items.map((item) => item.id), [c.id], 'the page being read stays');
  await queue.clear('all');
  const view = await queue.get();
  assert.deepEqual(view, { active: false, current: null, items: [] });
  assert.deepEqual(await queue.remove('nope'), { code: 'not-found' });
});

test('events arriving together are handled one at a time, in order', async () => {
  const b = browser();
  const queue = newQueue(b);
  await Promise.all(['a', 'b', 'c', 'd'].map((name) => queue.add({ url: `https://news.example/${name}` })));
  assert.deepEqual((await queue.get()).items.map((item) => item.url.at(-1)), ['a', 'b', 'c', 'd']);
  await queue.play();
  const a = b.tab('https://news.example/a');
  b.load(a.id);
  // "finished" and the page's own stop arrive together with a second Play from the popup.
  await Promise.all([queue.tabUpdated(a.id, { status: 'complete' }), queue.readerState(page(a), 'playing'), queue.finished(page(a)), queue.readerState(page(a), 'idle'), queue.play()]);
  const view = await queue.get();
  assert.deepEqual(view.items.map((item) => item.status), ['done', 'queued', 'queued', 'queued']);
  assert.equal(view.active, true);
  assert.equal(view.current.id, view.items[1].id);
  assert.equal([...b.tabs.values()].filter((tab) => tab.url.endsWith('/b')).length, 1, 'opened once');
});

test('a damaged saved state is set aside rather than wedging the queue', async () => {
  const b = browser();
  await b.store.set({ version: 1, active: true, items: [{ id: 'x', url: 'javascript:1', status: 'queued' }, null, { id: 'y', url: 'https://news.example/y', status: 'weird' }], current: { id: 'x', tabId: 5 } });
  const queue = newQueue(b);
  await queue.recover();
  assert.deepEqual(await queue.get(), { active: false, current: null, items: [] });
  await b.store.set('garbage');
  assert.deepEqual(await queue.get(), { active: false, current: null, items: [] });
});

test('a PDF is read in reader view, whether it was known to be one or turns out to be', async () => {
  const b = browser();
  const queue = newQueue(b);
  // Added from its own tab, in Chrome's viewer: read in a reader view tab, not there.
  const viewer = b.userTab('https://news.example/report.pdf');
  b.pdfs.add(viewer.url);
  await queue.add({ url: viewer.url, title: 'Report', tabId: viewer.id, pdf: true });
  // At an address that doesn't say so (as arXiv's): opened as a page, found to be a PDF.
  b.pdfs.add('https://news.example/pdf/2401.12345');
  await queue.add({ url: 'https://news.example/pdf/2401.12345' });
  assert.deepEqual((await queue.get()).items.map((item) => item.pdf ?? false), [true, false]);
  await queue.play();
  assert.equal(viewer.reading, 0, "not read in Chrome's viewer");
  assert.deepEqual(b.log.at(-1), ['open', 'https://news.example/report.pdf', true, 'in reader view']);
  const inReader = (url) => [...b.tabs.values()].find((tab) => tab.url === url && tab.reader);
  await readThrough(queue, b, inReader('https://news.example/report.pdf'));
  const page = b.tab('https://news.example/pdf/2401.12345');
  b.load(page.id);
  await queue.tabUpdated(page.id, { status: 'complete' });
  const reader = inReader('https://news.example/pdf/2401.12345');
  assert.ok(reader && reader !== page, 'opened again, in reader view');
  assert.deepEqual((await queue.get()).items.map((item) => [item.status, item.pdf ?? false]), [['done', true], ['queued', true]]);
  await readThrough(queue, b, reader);
  assert.deepEqual(await statuses(queue), ['done', 'done']);
  assert.equal(b.log.filter(([what]) => what === 'open').length, 3, 'one page opened twice, once');
});

test('Stop while a page is still opening: it never starts reading when it loads, or when the worker restarts; Play reads it', async () => {
  const b = browser();
  const queue = newQueue(b);
  await queue.recover(); // the first start of the session
  await queue.add({ url: 'https://news.example/slow' });
  await queue.play();
  const slow = b.tab('https://news.example/slow');
  await queue.stop();
  b.load(slow.id);
  await queue.tabUpdated(slow.id, { status: 'complete' });
  assert.equal(slow.reading, 0, 'loading after Stop starts nothing');
  // The service worker starting again in the same session doesn't start it either.
  const again = newQueue(b);
  await again.recover();
  assert.equal(slow.reading, 0, 'nor does the worker restarting');
  assert.equal((await again.get()).active, false);
  // Play reads it, in the same tab.
  await again.play();
  assert.equal(slow.reading, 1);
  assert.equal(b.tabs.size, 1, 'no second tab');
});
