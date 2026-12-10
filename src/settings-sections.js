// The settings page's sections. The page draws its own (Voices, Reading, API keys, Shortcuts) from
// options.html; a feature that needs a section of its own (usage and spend, fallbacks, how the page
// looks while reading, backups) adds an entry to EXTRA_SECTIONS, and the page gives it a tab and a
// panel. Nothing is listed until the feature it belongs to exists, so the page never shows a
// section with nothing working in it.
//
// An entry: {
//   id: 'usage',                  // the panel's id is `section-usage`; options.html#usage opens it
//   label: 'Usage & spend',       // the tab's name
//   icon: 'coin',                 // an icon name from ui.js
//   before: 'voices',             // optional: the built-in section it goes before (else at the end)
//   mount(panel, context) {},     // called once, the first time the section is shown
// }
// `context` is { getSettings, updateSettings, setStatus(text, isError), page, openSection(id), focusUnlock() }:
// `page` is the page's own settings ({ settings(), save(), sources() }), for a section whose changes
// are saved with the page's others.

import { FALLBACK_SECTION } from './fallback-section.js';
import { LISTENING_SECTION } from './listening-section.js';
import { setUpReadingDisplay } from './display-settings.js';
import { setUpQueue } from './queue-ui.js';
import { setUpExport } from './export-ui.js';
import { requestEngineAccess } from './engine-access.js';

/** @type {Array<{ id: string, label: string, icon: string, before?: string, mount: (panel: HTMLElement, context: object) => void }>} */
export const EXTRA_SECTIONS = [
  FALLBACK_SECTION,
  // How the page looks while it's read: highlight colours, fading, the ruler (options.html has its
  // fields; display-settings.js draws the preview).
  { id: 'display', label: 'Display', icon: 'eye', before: 'keys', mount: (panel, context) => setUpReadingDisplay(panel, context) },
  // Pronunciation & skip rules, per-site voice/speed overrides, sleep timer defaults (before Display).
  LISTENING_SECTION,
  // Pages to read one after another (options.html has its controls; queue-ui.js binds them).
  { id: 'queue', label: 'Reading queue', icon: 'queue', before: 'keys', mount: (panel) => setUpQueue(panel, { mode: 'page' }) },
  // A page as an MP3 file (options.html has its fields; export-ui.js binds them and draws the files).
  { id: 'export', label: 'Save as audio', icon: 'download', before: 'keys', mount: (panel, context) => setUpExport({
    section: panel,
    // On the Make the MP3 click: the voice's server or service may need Chrome's permission.
    beforeStart: async () => (await requestEngineAccess(await context.getSettings())).granted,
    unlockKeys: () => {
      context.openSection('keys');
      context.focusUnlock();
    },
    // A stop or a start refused at the month's spending limit: the limit is in Usage & spend.
    openSpending: () => context.openSection('usage'),
  }) },
];

/** The page's own sections, in order: [id, label, icon]. */
export const BUILT_IN_SECTIONS = [
  ['voices', 'Voices', 'voice'],
  ['reading', 'Reading', 'book'],
  ['keys', 'API keys', 'key'],
  ['shortcuts', 'Shortcuts & help', 'keyboard'],
];

/**
 * The sections in the order their tabs show: the built-in ones, with each extra one placed before the
 * section it names (or at the end). An extra section with a missing or repeated id is left out.
 */
export function orderSections(builtIn = BUILT_IN_SECTIONS.map(([id, label, icon]) => ({ id, label, icon })), extra = EXTRA_SECTIONS) {
  const order = [...builtIn];
  const seen = new Set(order.map((section) => section.id));
  for (const section of extra) {
    if (!section || typeof section.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(section.id) || seen.has(section.id)) continue;
    if (typeof section.mount !== 'function') continue;
    seen.add(section.id);
    const at = order.findIndex((other) => other.id === section.before);
    if (at < 0) order.push(section);
    else order.splice(at, 0, section);
  }
  return order;
}

/** The section to open for a link such as options.html#keys, or the first. */
export function sectionFromHash(hash, sections) {
  const id = String(hash ?? '').replace(/^#/, '');
  return sections.find((section) => section.id === id)?.id ?? sections[0]?.id;
}

/** Set by the popup before it opens the settings page, so the page shows that section. */
export const OPEN_SECTION_KEY = 'openSettingsSection'; // chrome.storage.session
