// The reading queue's controls. In the popup (popup.html): a row to add the page in the tab, see how
// many pages wait, and play or skip, with the list itself under "Show the queue" to reorder, remove
// or read again. On the settings page (options.html, the Reading queue tab): the same list, with
// Play, Skip and Stop, a page added by its address, the access pages wait for, and clearing.
//
// The queue lives in the service worker (background.js, reading-queue.js): every change comes back
// as a 'queue-changed' message, and both views are drawn from that. Each control is in the page from
// the start, disabled until it's set up, so nothing moves as the page opens.
import { icon } from './ui.js';

/** What to say when a page couldn't be added (`code` from the service worker). */
export const ADD_PROBLEMS = {
  duplicate: 'That page is already waiting in the queue.',
  'invalid-url': 'Tellry can queue web pages only: addresses starting https:// or http://.',
  'queue-full': 'The queue is full. Clear finished pages to make room.',
  'needs-access': "Tellry can't see this tab's address without access to its site. Add the page by its address in Tellry's settings instead.",
  'not-queueable': "A PDF chosen from this computer can't be queued: Tellry opens a file only when you choose it.",
  'not-found': 'That tab has closed.',
};
const addProblem = (result) => ADD_PROBLEMS[result?.code] ?? result?.error ?? "Tellry couldn't add that page.";

const FAILED = {
  'no-text': 'No text to read',
  'other-site': "Went on to a site Tellry can't read",
  unreadable: "Couldn't be read",
};

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

const siteOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

// A page's name in the list: its title, or its address without the scheme, its path in the
// characters it was written in. (A host stays as Chrome gives it: in punycode for one written in
// other scripts, which is also what tells look-alike sites apart.)
export function itemName(item) {
  if (item.title) return item.title;
  const bare = item.url.replace(/^https?:\/\//, '');
  try {
    return decodeURI(bare);
  } catch {
    return bare;
  }
}

/**
 * How `item` stands, in words. `paused`: the page being read is paused (the queue's own view
 * doesn't say; the reading state does).
 */
export function itemStatus(item, view, paused = false) {
  if (view.current?.id === item.id) {
    if (view.current.phase !== 'reading') return view.active ? 'Opening…' : 'Next';
    return !view.active ? 'Stopped here' : paused ? 'Paused' : 'Reading';
  }
  switch (item.status) {
    case 'queued': return 'Waiting';
    case 'done': return 'Read';
    case 'skipped': return 'Skipped';
    // The site, as Chrome asks for it: access covers every port.
    case 'needs-access': return `Needs access to ${siteOf(item.url)}`;
    default: return FAILED[item.error] ?? "Couldn't be read";
  }
}

/** The summary: how many pages wait, and how many of those need access first. */
export function queueSummary(view) {
  const waiting = view.items.filter((item) => item.status === 'queued' && item.id !== view.current?.id).length;
  const blocked = view.items.filter((item) => item.status === 'needs-access').length;
  if (!view.items.length) return 'The queue is empty';
  const parts = [];
  if (view.current && view.active) parts.push('Reading');
  parts.push(waiting ? `${waiting} waiting` : view.current ? 'none after this' : 'nothing waiting');
  if (blocked) parts.push(`${blocked} need${blocked === 1 ? 's' : ''} access`);
  return parts.join(' · ');
}

// What the play button does: start, pause, or carry on.
function playState(view, paused) {
  if (view.active && view.current) return paused ? 'resume' : 'pause';
  return 'play';
}
const playable = (view) => !!view.current || view.items.some((item) => item.status === 'queued');
const skippable = (view) => !!view.current || view.items.some((item) => item.status === 'queued');

const sitesText = (origins) => {
  const hosts = origins.map((origin) => origin.replace(/^[a-z]+:\/\//, '').replace(/\/\*$/, ''));
  if (hosts.length === 1) return hosts[0];
  if (hosts.length === 2) return `${hosts[0]} and ${hosts[1]}`;
  return `${hosts[0]} and ${hosts.length - 1} other sites`;
};

const ACTION_ICONS = {
  retry: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 12a7 7 0 1 0 2.05-4.95M5 5v4h4"/></svg>',
  up: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 18V6M6.5 11.5 12 6l5.5 5.5"/></svg>',
  down: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 6v12M6.5 12.5 12 18l5.5-5.5"/></svg>',
  remove: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 7l10 10M17 7 7 17"/></svg>',
};

/**
 * Sets up the queue's controls in `root` (the popup's #queue, or the settings page's queue panel).
 * `mode`: 'popup' or 'page'. `canAdd`: whether the popup's tab is one Tellry may queue.
 * `setStatus(text, isError)`: the popup's message line (the settings page has its own beside the
 * list); `openSettings(section)`: the popup's way to the settings page. `send(message)` reaches the service worker; replaceable in tests, as `chrome` is.
 * Resolves once the queue is drawn.
 */
export async function setUpQueue(root, {
  mode = 'page', canAdd = true, setStatus = () => {}, openSettings = () => {},
  send = (message) => chrome.runtime.sendMessage({ type: 'queue', ...message }), readerStateKey = 'readerState',
} = {}) {
  const popup = mode === 'popup';
  const $ = (selector) => root.querySelector(selector);
  const doc = root.ownerDocument;
  let view = { active: false, current: null, items: [] };
  let paused = false;
  let origins = []; // site access the waiting pages need, kept for the Allow button's click

  const ask = (message) => send(message).catch((error) => ({ error: error.message }));

  // A message: the popup's status line, or the line beside the list.
  const say = (text, isError = false) => {
    if (popup) return setStatus(text, isError);
    const line = $('.queue-message');
    line.textContent = text;
    line.classList.toggle('error', isError);
  };

  // --- The list (both) --------------------------------------------------------------------------
  const list = $('.queue-list');
  function itemRow(item, index) {
    const li = doc.createElement('li');
    li.className = 'queue-item';
    li.dataset.id = item.id;
    li.dataset.status = view.current?.id === item.id ? 'current' : item.status;
    if (view.current?.id === item.id) li.setAttribute('aria-current', 'true');
    const name = itemName(item);
    const text = doc.createElement('div');
    text.className = 'queue-text';
    const title = doc.createElement('span');
    title.className = 'queue-title';
    title.dir = 'auto';
    title.textContent = name;
    title.title = item.url;
    const meta = doc.createElement('span');
    meta.className = 'queue-meta';
    const status = doc.createElement('span');
    status.className = 'queue-status';
    status.textContent = itemStatus(item, view, paused);
    meta.append(status, ` · ${hostOf(item.url)}`);
    if (item.pdf) {
      const pdf = doc.createElement('span');
      pdf.className = 'queue-pdf';
      pdf.textContent = 'PDF';
      meta.append(' ', pdf);
    }
    text.append(title, meta);
    const actions = doc.createElement('div');
    actions.className = 'queue-actions';
    const button = (action, label, { disabled = false } = {}) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'queue-action';
      b.dataset.action = action;
      b.setAttribute('aria-label', `${label}: ${name}`);
      b.title = label;
      b.innerHTML = ACTION_ICONS[action];
      b.disabled = disabled;
      actions.append(b);
    };
    if (['skipped', 'failed', 'needs-access'].includes(item.status)) button('retry', 'Read again');
    button('up', 'Move up', { disabled: index === 0 });
    button('down', 'Move down', { disabled: index === view.items.length - 1 });
    button('remove', 'Remove');
    li.append(text, actions);
    return li;
  }

  function drawList() {
    // Drawn afresh each time: the button that had focus gets it back (on its row, or the row now
    // in its place), so moving and removing with the keyboard keeps your place.
    const focused = doc.activeElement?.closest?.('.queue-item');
    const keep = focused && list.contains(focused) && { id: focused.dataset.id, action: doc.activeElement.dataset.action, index: [...list.children].indexOf(focused) };
    list.replaceChildren(...view.items.map(itemRow));
    $('.queue-empty').hidden = view.items.length > 0;
    if (keep) {
      const rows = [...list.children];
      const row = rows.find((li) => li.dataset.id === keep.id) ?? rows[Math.min(keep.index, rows.length - 1)];
      const target = row && ([...row.querySelectorAll('button')].find((b) => b.dataset.action === keep.action && !b.disabled)
        ?? row.querySelector('button:not(:disabled)'));
      target?.focus();
    }
  }

  // --- The popup's row ----------------------------------------------------------------------------
  function drawRow() {
    $('#queue-count').textContent = queueSummary(view);
    const toggle = $('#queue-toggle');
    const state = playState(view, paused);
    toggle.innerHTML = icon(state === 'pause' ? 'pause' : 'play');
    const label = { play: 'Play the queue', pause: 'Pause the queue', resume: 'Resume the queue' }[state];
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.disabled = !playable(view);
    $('#queue-skip').disabled = !skippable(view);
  }

  // --- The settings page's controls ---------------------------------------------------------------
  function drawControls() {
    const state = playState(view, paused);
    const play = $('#queue-play');
    play.textContent = { play: 'Play', pause: 'Pause', resume: 'Resume' }[state];
    play.disabled = !playable(view);
    $('#queue-skip-page').disabled = !skippable(view);
    $('#queue-stop').disabled = !view.active;
    $('#queue-clear-finished').disabled = !view.items.some((item) => ['done', 'skipped', 'failed'].includes(item.status) && item.id !== view.current?.id);
    $('#queue-clear-all').disabled = !view.items.length;
    drawAccess();
  }

  async function drawAccess() {
    const asked = await ask({ action: 'origins' });
    origins = Array.isArray(asked?.origins) ? asked.origins : [];
    $('#queue-access').hidden = !origins.length;
    if (origins.length) $('#queue-access-text').textContent = `Pages waiting on ${sitesText(origins)} need your permission for Tellry to read them.`;
  }

  const draw = () => {
    drawList();
    if (popup) drawRow();
    else drawControls();
  };

  async function control(action) {
    const result = await ask({ action });
    if (result?.error) say(result.error, true);
  }
  const toggle = () => control(playState(view, paused) === 'pause' ? 'pause' : 'play');

  list.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    const id = button?.closest('.queue-item')?.dataset.id;
    if (!id) return;
    const index = view.items.findIndex((item) => item.id === id);
    const result = await ask(
      button.dataset.action === 'up' ? { action: 'move', id, to: index - 1 }
        : button.dataset.action === 'down' ? { action: 'move', id, to: index + 1 }
          : { action: button.dataset.action, id },
    );
    if (result?.error || (result?.code && result.code !== 'not-found')) say(result.error ?? "That didn't work. Try again.", true);
  });

  if (popup) {
    $('#queue-toggle').addEventListener('click', toggle);
    $('#queue-skip').addEventListener('click', () => control('skip'));
    $('#queue-manage').addEventListener('click', () => openSettings('queue'));
    const add = $('#queue-add');
    add.disabled = !canAdd;
    if (!canAdd) add.title = "Chrome doesn't let extensions read this page.";
    add.addEventListener('click', async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      if (!tab) return say(ADD_PROBLEMS['not-found'], true);
      const result = await ask({ action: 'add', tabId: tab.id });
      if (result?.ok) say('Added to the reading queue.');
      else say(addProblem(result), true);
    });
  } else {
    $('#queue-play').addEventListener('click', toggle);
    $('#queue-skip-page').addEventListener('click', () => control('skip'));
    $('#queue-stop').addEventListener('click', () => control('stop'));
    $('#queue-clear-finished').addEventListener('click', () => ask({ action: 'clear', which: 'finished' }));
    $('#queue-clear-all').addEventListener('click', () => ask({ action: 'clear', which: 'all' }));
    $('#queue-add-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('#queue-url');
      const result = await ask({ action: 'add', url: input.value.trim() });
      if (result?.ok) {
        input.value = '';
        say('Added.');
      } else say(addProblem(result), true);
    });
    $('#queue-add-form button[type="submit"]').disabled = false;
    // Asked for on the click itself, before anything is awaited: Chrome allows it only then.
    $('#queue-allow').addEventListener('click', () => {
      if (!origins.length) return;
      chrome.permissions.request({ origins }).then((granted) => {
        if (!granted) say("Tellry wasn't given access, so those pages still wait.", true);
        // Given: the service worker hears it and puts those pages back in the queue.
      }, (error) => say(error.message, true));
    });
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'queue-changed' || !message.queue) return;
    view = message.queue;
    draw();
  });
  // Paused or reading, from the reading state (the queue's own view doesn't say).
  const readPaused = (state) => state?.status === 'paused';
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !(readerStateKey in changes)) return;
    paused = readPaused(changes[readerStateKey].newValue);
    draw();
  });
  paused = readPaused((await chrome.storage.session.get(readerStateKey).catch(() => ({})))[readerStateKey]);
  const got = await ask({ action: 'get' });
  if (got && Array.isArray(got.items)) view = got;
  draw();
}
