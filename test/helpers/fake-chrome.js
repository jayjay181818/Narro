// A stand-in for the parts of `chrome` the service worker uses, so background.js can be loaded in
// Node and driven by messages and storage changes. Storage areas come from fake-storage.js.
import { fakeArea } from './fake-storage.js';

const ID = 'narrotestextensionid';

function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (listener) => listeners.push(listener),
    removeListener: (listener) => listeners.splice(listeners.indexOf(listener) >>> 0, 1),
    hasListener: (listener) => listeners.includes(listener),
  };
}

/**
 * @param {object} [areas]  { local, session, sync }: fake storage areas, made empty when missing.
 * @returns {{ chrome: object, send: Function, senders: object, sentToTabs: Array, spoken: Array }}
 */
export function fakeChrome({ local = fakeArea({}, { name: 'local' }), session = fakeArea({}, { name: 'session' }), sync = fakeArea({}, { name: 'sync' }) } = {}) {
  const onChanged = event();
  for (const area of [local, session, sync]) {
    area.onChanged?.addListener?.((changes, name) => {
      for (const listener of onChanged.listeners) listener(changes, name);
    });
  }
  const sentToTabs = [];
  const spoken = [];
  // Chrome's speech, paused: a sentence spoken then is held, paused, until resume or stop (Chromium
  // TtsControllerImpl::SpeakOrEnqueue). `held` on a spoken sentence says it would never start.
  let ttsPaused = false;
  const runtimeMessages = [];
  const getURL = (path = '') => `chrome-extension://${ID}/${path}`;
  const chrome = {
    runtime: {
      id: ID,
      getURL,
      onMessage: event(),
      onConnect: event(),
      onInstalled: event(),
      onStartup: event(),
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: async (msg) => {
        runtimeMessages.push(msg);
        return { ok: true };
      },
      openOptionsPage() {},
    },
    storage: { local, session, sync, onChanged },
    // No tabs open: the reading queue (reading-queue.js) finds none to reconcile with.
    tabs: { onRemoved: event(), onUpdated: event(), query: async () => [], get: async (tabId) => ({ id: tabId }), sendMessage: async (tabId, msg) => sentToTabs.push({ tabId, msg }) },
    tts: {
      speak: (text, options) => spoken.push({ text, options, held: ttsPaused }),
      stop() { ttsPaused = false; },
      pause() { ttsPaused = true; },
      resume() { ttsPaused = false; },
      isSpeaking: async () => false,
    },
    // `icons`: what the toolbar icon was set to, in turn (action-icon.js draws it in the theme colour).
    action: {
      icons: [],
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
      async setIcon(details) { this.icons.push(details); },
    },
    commands: { onCommand: event() },
    contextMenus: { create() {}, onClicked: event() },
    permissions: { onAdded: event(), contains: async () => true },
    offscreen: { createDocument: async () => {} },
    scripting: { executeScript: async () => {} },
    // Alarms asked for, by name (cleared ones removed), and onAlarm to fire them.
    alarms: {
      onAlarm: event(),
      scheduled: new Map(),
      create(name, info) { this.scheduled.set(name, info); },
      async clear(name) { return this.scheduled.delete(name); },
    },
  };

  /** Delivers a runtime message as Chrome would, and resolves with the answer (or undefined). */
  function send(msg, sender) {
    return new Promise((resolve) => {
      let async = false;
      let answered = false;
      const sendResponse = (answer) => {
        answered = true;
        resolve(answer);
      };
      for (const listener of chrome.runtime.onMessage.listeners) {
        if (listener(msg, sender, sendResponse) === true) async = true;
      }
      if (!async && !answered) resolve(undefined);
    });
  }

  const senders = {
    offscreen: { id: ID, url: getURL('offscreen.html') },
    options: { id: ID, url: getURL('options.html') },
    tab: (id = 1) => ({ id: ID, url: 'https://example.com/', tab: { id, title: 'A page' }, frameId: 0 }),
    otherExtension: { id: 'someoneelse', url: 'chrome-extension://someoneelse/offscreen.html' },
  };
  // The service worker's own address: secrets.js opens the key store only in Tellry's own contexts.
  const location = new URL(getURL('background.js'));
  return { chrome, location, send, senders, sentToTabs, spoken, runtimeMessages };
}
