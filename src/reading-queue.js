// The reading queue: pages to read one after another, each opened in a tab of its own (or read in
// the tab it was added from) so the page's own highlighting works as usual.
//
// The service worker can stop at any time, so nothing waits in memory: the queue's state is saved
// after every change, and everything that moves it on is an event that wakes the worker (a page
// reports it finished, a tab finishes loading or closes). On waking, recover() reconciles the saved
// state with the tabs that are actually open. After the browser itself restarts, reading never
// resumes on its own; the queue waits for Play.
//
// Kept free of Chrome: `env` does the browser's part (see background.js), so this can be tested
// with a simulated browser, restarts included.

export const MAX_ITEMS = 200;
const MAX_TITLE = 300;
// queued: waiting (the one being read is also `current`); done; skipped; failed: it couldn't be
// read (`error` says why); needs-access: Tellry may not read pages on its site until access is given.
export const ITEM_STATUSES = Object.freeze(['queued', 'done', 'skipped', 'failed', 'needs-access']);
const FINISHED = new Set(['done', 'skipped', 'failed']);

/** The address to keep for `value`, or null: only http(s) pages, never with a user name or password in them. */
export function queueUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  return url.href;
}

/** The host permission reading `url` needs, as a match pattern (any port: a pattern can't name one). */
export function originPattern(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? `${protocol}//${hostname}/*` : null;
  } catch {
    return null;
  }
}

const withoutHash = (url) => url.replace(/#.*$/, '');
const cleanTitle = (title) => (typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : '');

function emptyState() {
  return { version: 1, active: false, items: [], current: null };
}

// The saved state, checked: it's ours, but a bad write shouldn't wedge the queue for good.
function loadState(raw) {
  if (!raw || raw.version !== 1 || !Array.isArray(raw.items)) return emptyState();
  const items = raw.items.filter((item) => item && typeof item.id === 'string' && queueUrl(item.url) && ITEM_STATUSES.includes(item.status));
  const current = raw.current && items.some((item) => item.id === raw.current.id) ? raw.current : null;
  return { version: 1, active: !!raw.active && !!current, items, current };
}

/** What pages and the popup are shown: no tab ids. */
export function queueView(state) {
  return {
    active: state.active,
    current: state.current ? { id: state.current.id, phase: state.current.phase } : null,
    items: state.items.map(({ id, url, title, status, error, addedAt, pdf }) => ({ id, url, title, status, ...(error ? { error } : {}), ...(pdf ? { pdf } : {}), addedAt })),
  };
}

/** Runs async functions one at a time, in the order asked (navigator.locks in the browser). */
export function chainLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

/**
 * `store`: { get(), set(state) }. `env`:
 *   getTab(tabId) -> { id, status, active, windowId } | null
 *   openTab(url, { active, windowId, pdf }) -> { id, status }; `pdf`: open the PDF at `url` in
 *     Tellry's reader view
 *   startReading(tabId) -> { ok: true } | { code: 'needs-access' | 'unreadable' | 'pdf' }, 'pdf'
 *     when the tab shows a PDF in Chrome's viewer (read in reader view instead); must be safe to repeat
 *   stopReading(tabId), pauseReading(tabId)
 *   pageAlive(tabId, documentId?) -> whether Tellry's page script still runs there (in that document)
 *   hasAccess(url) -> boolean
 *   isNewSession() -> true the first time it's asked after the browser (or Tellry) starts
 *   broadcast(view)
 */
export function createReadingQueue({ store, env, lock = chainLock(), now = () => Date.now(), newId = () => crypto.randomUUID() }) {
  // Every change happens under the lock, on the freshly loaded state, and is saved before the next.
  function transact(change) {
    return lock(async () => {
      const state = loadState(await store.get());
      const before = JSON.stringify(state);
      const save = async () => store.set(state);
      const result = await change(state, save);
      if (JSON.stringify(state) !== before) {
        await save();
        env.broadcast?.(queueView(state));
      }
      return result;
    });
  }

  const itemOf = (state, id) => state.items.find((item) => item.id === id);

  // Where the next page's tab goes: beside the last one, in front if that one was.
  async function placementAfter(tabId) {
    const tab = tabId == null ? null : await env.getTab(tabId);
    return tab ? { active: !!tab.active, windowId: tab.windowId } : { active: true };
  }

  // Asks the page in the current tab to read; marks the item if it can't.
  async function begin(state, item) {
    const current = state.current;
    const result = await env.startReading(current.tabId);
    if (result?.ok) {
      if (current.phase !== 'reading') current.phase = 'starting';
      return true;
    }
    let code = result?.code || 'unreadable';
    // A PDF after all (an address that didn't say so): read in reader view, opened next.
    if (code === 'pdf' && !item.pdf) {
      item.pdf = true;
      delete item.tabHint;
      state.current = null;
      return false;
    }
    // Refused on a site Tellry may read: the address led somewhere else (a redirect to another site).
    if (code === 'needs-access' && (await env.hasAccess(item.url))) code = 'other-site';
    item.status = code === 'needs-access' ? 'needs-access' : 'failed';
    item.error = code;
    state.current = null;
    return false;
  }

  async function open(state, item, placement, save) {
    let hint = item.tabHint == null ? null : await env.getTab(item.tabHint);
    delete item.tabHint;
    // Only while that tab still shows the page (Chrome hides the address of a tab Tellry can't read).
    if (hint && (!hint.url || withoutHash(hint.url) !== withoutHash(item.url))) hint = null;
    if (hint) {
      // The tab it was added from: read it there (Chrome may allow that tab even without site access).
      state.current = { id: item.id, tabId: hint.id, phase: 'starting' };
      await begin(state, item);
      return;
    }
    if (!(await env.hasAccess(item.url))) {
      item.status = 'needs-access';
      item.error = 'needs-access';
      return;
    }
    // Saved before the tab exists, so a worker that stops right after opening it doesn't lose track
    // of what it was doing (it opens the page again rather than skipping it).
    state.current = { id: item.id, tabId: null, phase: 'opening' };
    await save();
    const tab = await env.openTab(item.url, { ...placement, pdf: !!item.pdf });
    state.current.tabId = tab.id;
    if (tab.status === 'complete') await begin(state, item);
  }

  // Moves on to the next queued page, or ends the queue. The lock is held and nothing is current.
  async function advance(state, save, placement = { active: true }) {
    for (;;) {
      const item = state.items.find((entry) => entry.status === 'queued');
      if (!item) {
        state.active = false;
        state.current = null;
        return;
      }
      await open(state, item, placement, save);
      if (state.current) return;
    }
  }

  // The current page is finished with (done, skipped, failed): on to the next while playing.
  async function moveOn(state, save, status, error) {
    const { current } = state;
    const item = itemOf(state, current.id);
    if (item) {
      item.status = status;
      if (error) item.error = error;
      else delete item.error;
    }
    const placement = await placementAfter(current.tabId);
    state.current = null;
    if (state.active) await advance(state, save, placement);
  }

  const fromCurrentPage = (state, { tabId, documentId }) => {
    const { current } = state;
    if (!current || current.tabId == null || current.tabId !== tabId) return false;
    return !current.documentId || !documentId || current.documentId === documentId;
  };

  const api = {
    get: () => transact((state) => queueView(state)),

    /**
     * Adds a page: { url, title, tabId, pdf }. `pdf`: a PDF, read in reader view (not in its tab).
     * Resolves { ok, id } or { code }.
     */
    add: ({ url, title, tabId, pdf = false } = {}) => transact((state) => {
      const href = queueUrl(url);
      if (!href) return { code: 'invalid-url' };
      const duplicate = state.items.find((item) => item.status === 'queued' && withoutHash(item.url) === withoutHash(href));
      if (duplicate) return { code: 'duplicate', id: duplicate.id };
      // A full queue makes room by dropping the oldest finished pages.
      while (state.items.length >= MAX_ITEMS) {
        const old = state.items.findIndex((item) => FINISHED.has(item.status));
        if (old < 0) return { code: 'queue-full' };
        state.items.splice(old, 1);
      }
      const item = { id: newId(), url: href, title: cleanTitle(title), status: 'queued', addedAt: now() };
      if (pdf === true) item.pdf = true;
      else if (Number.isInteger(tabId)) item.tabHint = tabId;
      state.items.push(item);
      return { ok: true, id: item.id };
    }),

    remove: (id) => transact(async (state, save) => {
      const index = state.items.findIndex((item) => item.id === id);
      if (index < 0) return { code: 'not-found' };
      if (state.current?.id === id) {
        const { tabId } = state.current;
        if (tabId != null) await env.stopReading(tabId);
        const placement = await placementAfter(tabId);
        state.items.splice(index, 1);
        state.current = null;
        if (state.active) await advance(state, save, placement);
      } else {
        state.items.splice(index, 1);
      }
      return { ok: true };
    }),

    /** Moves an item to position `to` (0 first), within the list. */
    move: (id, to) => transact((state) => {
      const index = state.items.findIndex((item) => item.id === id);
      if (index < 0 || !Number.isInteger(to)) return { code: 'not-found' };
      const [item] = state.items.splice(index, 1);
      state.items.splice(Math.max(0, Math.min(state.items.length, to)), 0, item);
      return { ok: true };
    }),

    /** Back in the queue: a skipped or failed page, or one waiting for site access. */
    retry: (id) => transact((state) => {
      const item = itemOf(state, id);
      if (!item) return { code: 'not-found' };
      item.status = 'queued';
      delete item.error;
      return { ok: true };
    }),

    /** 'finished' removes done, skipped and failed pages; 'all' empties the queue and stops it. */
    clear: (which = 'finished') => transact(async (state) => {
      if (which === 'all') {
        if (state.current?.tabId != null) await env.stopReading(state.current.tabId);
        Object.assign(state, emptyState());
      } else {
        state.items = state.items.filter((item) => !FINISHED.has(item.status) || item.id === state.current?.id);
      }
      return { ok: true };
    }),

    /** Starts or resumes the queue: the current page if there is one, else the next. */
    play: () => transact(async (state, save) => {
      state.active = true;
      const { current } = state;
      if (!current) {
        await advance(state, save);
        return { ok: true };
      }
      const tab = current.tabId == null ? null : await env.getTab(current.tabId);
      if (!tab) {
        // Its tab was closed: open the page again (reading resumes where it stopped there).
        state.current = null;
        await advance(state, save);
      } else if (current.phase !== 'opening' || tab.status === 'complete') {
        const item = itemOf(state, current.id);
        if (!(await begin(state, item))) await advance(state, save, await placementAfter(tab.id));
      }
      return { ok: true };
    }),

    pause: () => transact(async (state) => {
      if (state.current?.tabId != null) await env.pauseReading(state.current.tabId);
      return { ok: true };
    }),

    /** Stops reading; the page being read stays first in the queue. */
    stop: () => transact(async (state) => {
      state.active = false;
      if (state.current?.tabId != null) await env.stopReading(state.current.tabId);
      return { ok: true };
    }),

    /** Skips the page being read (or, when none is, the next one), and reads on if playing. */
    skip: () => transact(async (state, save) => {
      if (!state.current) {
        const next = state.items.find((item) => item.status === 'queued');
        if (!next) return { code: 'not-found' };
        next.status = 'skipped';
        return { ok: true };
      }
      if (state.current.tabId != null) await env.stopReading(state.current.tabId);
      await moveOn(state, save, 'skipped');
      return { ok: true };
    }),

    /** Site access the queued pages still need, as match patterns, for one permission request. */
    neededOrigins: () => transact(async (state) => {
      const origins = new Set();
      for (const item of state.items) {
        if (item.status !== 'queued' && item.status !== 'needs-access') continue;
        const pattern = originPattern(item.url);
        if (pattern && !(await env.hasAccess(item.url))) origins.add(pattern);
      }
      return [...origins];
    }),

    // --- Events -----------------------------------------------------------------------------------

    /** The page reports it read to the end (`outcome` 'finished') or found nothing to read ('no-text'). */
    finished: (sender, { outcome = 'finished', selection = false } = {}) => transact(async (state, save) => {
      if (selection || !fromCurrentPage(state, sender)) return;
      if (outcome === 'no-text') await moveOn(state, save, 'failed', 'no-text');
      else await moveOn(state, save, 'done');
    }),

    /** The page's reading status ('loading' | 'playing' | 'paused' | 'idle'), as the toolbar badge gets it. */
    readerState: (sender, status, title) => transact((state) => {
      if (!fromCurrentPage(state, sender)) return;
      const { current } = state;
      if (status !== 'idle') {
        if (current.phase !== 'reading') Object.assign(current, { phase: 'reading', documentId: sender.documentId || null });
        const item = itemOf(state, current.id);
        if (item && !item.title && title) item.title = cleanTitle(title);
      } else if (current.phase !== 'opening') {
        // Stopped on the page, or another tab started reading: the queue waits for Play.
        state.active = false;
      }
    }),

    /** Site access was granted: pages that waited for it go back in the queue (and play on, if playing). */
    accessChanged: () => transact(async (state, save) => {
      for (const item of state.items) {
        if (item.status === 'needs-access' && (await env.hasAccess(item.url))) {
          item.status = 'queued';
          delete item.error;
        }
      }
      if (state.active && !state.current) await advance(state, save);
    }),

    tabUpdated: (tabId, change) => transact(async (state, save) => {
      const { current } = state;
      if (current?.tabId !== tabId || change.status !== 'complete') return;
      if (current.phase === 'opening') {
        // Stopped while the page opened: it waits, first in the queue, for Play.
        if (!state.active) return;
        const item = itemOf(state, current.id);
        if (!(await begin(state, item)) && state.active) await advance(state, save, await placementAfter(tabId));
      } else if (!(await env.pageAlive(tabId, current.documentId))) {
        // Navigated away or reloaded: this page is no longer the queue's to drive. (Sites that
        // change their address as you read report loading too, but keep their page: not this.)
        state.current = null;
        state.active = false;
      }
    }),

    tabRemoved: (tabId) => transact((state) => {
      for (const item of state.items) if (item.tabHint === tabId) delete item.tabHint;
      if (state.current?.tabId !== tabId) return;
      // Closing the tab pauses the queue; Play opens the page again, where reading stopped.
      state.current = null;
      state.active = false;
    }),

    /** Reconciles the saved state with the browser; called when the service worker starts. */
    recover: () => transact(async (state, save) => {
      if (await env.isNewSession()) {
        state.current = null;
        state.active = false;
        for (const item of state.items) delete item.tabHint;
        return;
      }
      const { current } = state;
      if (!current) {
        if (state.active) await advance(state, save); // stopped between one page and the next
        return;
      }
      const tab = current.tabId == null ? null : await env.getTab(current.tabId);
      if (!tab) {
        // Stopped while opening the page (open it again), or its tab was closed meanwhile.
        const opening = current.tabId == null;
        state.current = null;
        if (opening && state.active) await advance(state, save);
        else state.active = false;
        return;
      }
      // Only a queue that's playing starts its page: a stopped one waits for Play.
      if (state.active && (current.phase === 'starting' || (current.phase === 'opening' && tab.status === 'complete'))) {
        if (!(await begin(state, itemOf(state, current.id))) && state.active) await advance(state, save, await placementAfter(tab.id));
      }
    }),
  };
  return api;
}
