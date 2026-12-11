// The preferences that may leave this computer, in a backup file or through Chrome sync, and how
// each is checked when it comes back. Everything is an allowlist: a setting not named here never
// leaves, and a value from a file or from sync that doesn't pass its check is never applied.
//
// Never here, so never in a backup or in sync: API keys (they live in secrets.js, never in the
// settings), reading positions (the pages read), usage counts, and anything not listed. Saved local
// servers are handled apart (servers, below), without keys, and only when chosen; whether a saved
// server costs money (local-profiles.js serverCost) is never in either. Nor is anything about what
// was read or made: the reading queue's pages and addresses (reading-queue.js), the reader view's
// documents and PDF sources (reader-doc.js), and Save as audio's quotes, receipts and files
// (export-flow.js, export-file.js) are kept apart from the settings and never listed here. How the
// page looks while it's read (highlightWords, display.*) travels: each is one of reading-display.js's
// own choices, never a colour, a font name or an address as typed.
//
// Some preferences are agreements to spend: previews of paid voices playing by themselves, backups
// that may cost money reading without a question, the spending limit. Those never sync, and a restore
// changes them in the direction that spends more only when the person agrees on this computer
// (looserPreferences, below; backup.js restoreBackup's `allowLooser`).
//
// Preferences travel flat, as { 'path.to.setting': value }, so checking one means looking its path
// up in PREFERENCES; nothing from outside is ever used as an object key on its own.
//
// Everything here works on a settings object in memory and is synchronous, so backup.js and
// pref-sync.js can apply it inside updateSettingsAndKeys, where the settings and the keys of the
// servers they move change in one hold.

import { ENGINES, SUPERTONIC_LANGUAGES, KITTEN2_MODEL_IDS } from './settings.js';
import { serverAddress, declaredCost } from './local-profiles.js';
import { MODEL_IDLE_MAX_MINUTES } from './model-idle.js';
import { GO_BACK, costTier, fallbackPrefs, normaliseFallbacks } from './fallback.js';
import { normaliseTarget } from './voice-targets.js';
import { previewPrefs } from './previews.js';
import { budgetSettings, stopsAtLimit, BUDGET_ACTIONS } from './spending.js';
import { SENTENCE_STYLES, PARAGRAPH_STYLES, WORD_STYLES, READER_FONTS, READER_WIDTHS, READER_TINTS, READER_SIZE, READER_SPACING, READER_LETTERS } from './reading-display.js';
import { ACCENTS } from './accent-colours.js';
import { MAX_SPEECH_RULES, normalizeReplacements } from './speech-rules.js';
import { MAX_SITE_OVERRIDES, normalizeHost } from './site-prefs.js';

// --- Checks -------------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f]/;
// Free text (style instructions): line breaks and tabs are fine, other control characters aren't.
const CONTROL_IN_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** A name or id: a model, a voice. One line, 1 to `max` characters. */
const name = (max = 200) => (value) => (typeof value === 'string' && value.length >= 1 && value.length <= max && !CONTROL.test(value) ? value : undefined);
/** Free text, possibly empty. */
const text = (max) => (value) => (typeof value === 'string' && value.length <= max && !CONTROL_IN_TEXT.test(value) ? value : undefined);
const bool = () => (value) => (typeof value === 'boolean' ? value : undefined);
const oneOf = (values) => (value) => (typeof value === 'string' && values.includes(value) ? value : undefined);
const number = (min, max, step) => (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return undefined;
  if (!step) return value;
  const per = Math.round(1 / step); // a tenth: × 10 ÷ 10, so 1.4 stays 1.4, not 1.4000000000000001
  return Math.round(value * per) / per;
};
// A language code, as Kitten TTS 2 names its languages ('en', 'ja'); one its model can't speak reads
// as English when used (kitten2.js kittenUpToDate), so only the form is checked here.
const language = () => (value) => (typeof value === 'string' && /^[a-z]{2,3}$/.test(value) ? value : undefined);
// One of a range's own steps ({ min, max, step }, as reading-display.js has them): the reader
// view's text size, line spacing and letter spacing.
const onStep = ({ min, max, step }) => (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return undefined;
  const steps = (value - min) / step;
  return Math.abs(steps - Math.round(steps)) < 1e-6 ? Math.round((min + Math.round(steps) * step) * 100) / 100 : undefined;
};

const PROFILE_ID = /^[A-Za-z0-9_.-]{1,128}$/;
// A local server's model and voice in a backup voice: as a saved server's (checkServer), so either
// may be empty.
const emptyOr = (check) => (value) => (value === '' ? '' : check(value));
const SERVER_OPTION = { model: emptyOr(name()), voice: emptyOr(name()) };

/**
 * Validates a single voice target against PREFERENCES (never keeping API keys or unknown options).
 */
function checkedTarget(raw) {
  const target = normaliseTarget(raw);
  if (!target) return null;
  if (target.profile !== undefined && !PROFILE_ID.test(target.profile)) return null;
  const rawOptions = raw.options && typeof raw.options === 'object' ? Object.keys(raw.options) : [];
  if (rawOptions.some((option) => option !== 'apiKey' && !Object.hasOwn(target.options, option))) return null;
  const options = {};
  for (const [option, v] of Object.entries(target.options)) {
    const check = target.engine === 'localServer' ? SERVER_OPTION[option] : PREFERENCES[`${target.engine}.${option}`]?.check;
    const checked = check?.(v);
    if (checked === undefined) return null;
    options[option] = checked;
  }
  return { ...target, options };
}

/**
 * The backup voices (settings.fallbacks), checked as a whole list, or undefined if it isn't one. Each
 * voice is checked as its engine's own preferences are (an option without a check here is never
 * taken); one with any value that doesn't pass is left out entirely, so a voice is never read with
 * another voice's defaults. A local server is named by a saved server's id, never an address.
 */
function fallbackList(value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const raw of value.slice(0, 20)) {
    const target = checkedTarget(raw);
    if (target) out.push(target);
  }
  return normaliseFallbacks(out);
}

/** Pronunciation replacement rules, checked as a list, or undefined if not an array. */
function replacementList(value) {
  if (!Array.isArray(value)) return undefined;
  return normalizeReplacements(value.slice(0, MAX_SPEECH_RULES));
}

const rateCheck = number(0.5, 3, 0.1);
const isSpendingVoice = (voice) => !!voice && (voice.engine === 'localServer' || costTier(voice) !== 'free');

/** Per-site voice & speed overrides, checked as a list, never keeping API keys. */
function siteOverrideList(value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  const seen = new Set();
  for (const raw of value.slice(0, MAX_SITE_OVERRIDES)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const host = normalizeHost(raw.host);
    if (!host || seen.has(host)) continue;
    const entry = { host };
    if (raw.rate !== undefined) {
      const rate = rateCheck(raw.rate);
      if (rate === undefined) continue;
      entry.rate = rate;
    }
    if (raw.voice !== undefined) {
      const voice = checkedTarget(raw.voice);
      if (!voice) continue;
      entry.voice = voice;
    }
    if (entry.rate === undefined && !entry.voice) continue;
    seen.add(host);
    out.push(entry);
  }
  return out;
}

function siteOverridesLooser(now, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return false;
  const existing = new Map();
  for (const entry of siteOverrideList(now?.siteOverrides) ?? []) {
    if (entry.voice) existing.set(entry.host, targetText(entry.voice));
  }
  return incoming.some((entry) => isSpendingVoice(entry.voice) && existing.get(entry.host) !== targetText(entry.voice));
}

// --- The list -----------------------------------------------------------------------------------

/**
 * Each preference: its check, and where it may go. `sync: false` keeps it out of Chrome sync:
 * - engine: whether a voice works depends on this computer's keys and the access Chrome has given;
 * - device (WebGPU or not), how long a model stays loaded, and system voices belong to this
 *   computer's hardware and system;
 * - the spending limit, because usage is counted per computer, so a synced limit would multiply;
 * - agreements to spend (previews of paid and unknown-cost voices by themselves, backups that cost
 *   money reading without asking), which are made on each computer;
 * - the backup voices, as they may name a saved server, and Kitten TTS 2's weights (a download size).
 * `looser(now, incoming)`: whether restoring `incoming` over `now` (as read on this computer) would
 * spend where this computer didn't agree to; such a change waits for the person's yes.
 */
export const PREFERENCES = Object.freeze({
  engine: { check: oneOf(Object.keys(ENGINES)), sync: false },
  rate: { check: number(0.5, 3, 0.1), sync: true },
  skipIncompleteLast: { check: bool(), sync: true },
  autoScroll: { check: bool(), sync: true },
  autoTurnPages: { check: bool(), sync: true },
  earlyPageTurn: { check: bool(), sync: true },
  // How the page looks while it's read, and the reader view's text (reading-display.js).
  highlightWords: { check: bool(), sync: true },
  'display.sentence': { check: oneOf(Object.keys(SENTENCE_STYLES)), sync: true },
  'display.paragraph': { check: oneOf(Object.keys(PARAGRAPH_STYLES)), sync: true },
  'display.word': { check: oneOf(Object.keys(WORD_STYLES)), sync: true },
  'display.dim': { check: bool(), sync: true },
  'display.ruler': { check: bool(), sync: true },
  'display.reader.font': { check: oneOf(Object.keys(READER_FONTS)), sync: true },
  'display.reader.size': { check: onStep(READER_SIZE), sync: true },
  'display.reader.spacing': { check: onStep(READER_SPACING), sync: true },
  'display.reader.letters': { check: onStep(READER_LETTERS), sync: true },
  'display.reader.width': { check: oneOf(Object.keys(READER_WIDTHS)), sync: true },
  'display.reader.tint': { check: oneOf(Object.keys(READER_TINTS)), sync: true },
  // Tellry's theme colour: one of its own named colours (accent-colours.js), never a colour as typed.
  'display.accent': { check: oneOf(Object.keys(ACCENTS)), sync: true },
  modelIdleMinutes: { check: number(0, MODEL_IDLE_MAX_MINUTES, 1), sync: false },
  'openai.model': { check: name(), sync: true },
  'openai.voice': { check: name(), sync: true },
  'openai.instructions': { check: text(4000), sync: true },
  'elevenlabs.model': { check: name(), sync: true },
  'elevenlabs.voiceId': { check: name(), sync: true },
  'gemini.model': { check: name(), sync: true },
  'gemini.voice': { check: name(), sync: true },
  'openrouter.model': { check: name(), sync: true },
  'openrouter.voice': { check: name(), sync: true },
  'openrouter.instructions': { check: text(4000), sync: true },
  'kokoro.voice': { check: name(), sync: true },
  'kokoro.device': { check: oneOf(['auto', 'webgpu', 'wasm']), sync: false },
  'supertonic.voice': { check: name(), sync: true },
  'supertonic.language': { check: oneOf(Object.keys(SUPERTONIC_LANGUAGES)), sync: true },
  'supertonic.device': { check: oneOf(['auto', 'webgpu', 'wasm']), sync: false },
  'piper.voice': { check: name(), sync: true },
  'kitten.model': { check: oneOf(['nano-0.8', ...KITTEN2_MODEL_IDS]), sync: true },
  'kitten.voice': { check: name(), sync: true },
  'kitten.language': { check: language(), sync: true },
  'kitten.weights': { check: oneOf(['int8', 'int4']), sync: false },
  'system.voiceName': { check: text(200), sync: false },
  'previews.autoFree': { check: bool(), sync: true },
  'previews.autoPaid': { check: bool(), sync: false, looser: (now, v) => v === true && previewPrefs(now).autoPaid !== true },
  'previews.autoUnknown': { check: bool(), sync: false, looser: (now, v) => v === true && previewPrefs(now).autoUnknown !== true },
  fallbacks: { check: fallbackList, sync: false },
  'fallbackPrefs.goBack': { check: oneOf(GO_BACK), sync: true },
  'fallbackPrefs.notify': { check: bool(), sync: true },
  'fallbackPrefs.askPaid': { check: bool(), sync: false, looser: (now, v) => v === false && fallbackPrefs(now).askPaid !== false },
  'budget.monthlyLimit': {
    check: number(0, 100_000),
    sync: false,
    looser: (now, v) => {
      const limit = budgetSettings(now).monthlyLimit;
      return limit > 0 && (v === 0 || v > limit);
    },
  },
  'budget.warnAt': { check: number(0.1, 1), sync: false },
  'budget.whenReached': {
    check: oneOf(BUDGET_ACTIONS),
    sync: false,
    looser: (now, v) => {
      const budget = budgetSettings(now);
      return budget.monthlyLimit > 0 && stopsAtLimit(budget.whenReached) && !stopsAtLimit(v);
    },
  },
  // Whether Tellry asks GitHub, once a day, for the latest version (update-check.js): the person's
  // choice, the same on every computer. What it found is kept apart and never leaves.
  notifyUpdates: { check: bool(), sync: true },
  // Pronunciation & skip rules (speech-rules.js).
  'speechRules.skipUrls': { check: bool(), sync: true },
  'speechRules.skipCitations': { check: bool(), sync: true },
  'speechRules.skipParentheses': { check: bool(), sync: true },
  'speechRules.replacements': { check: replacementList, sync: true },
  // Per-site voice & speed overrides (site-prefs.js): kept per-computer (never synced via Chrome
  // sync, matching engine & fallbacks, because entries can select paid voices or local servers);
  // restoring paid/localServer overrides from a backup waits for explicit consent on this computer.
  siteOverrides: { check: siteOverrideList, sync: false, looser: siteOverridesLooser },
  // Sleep timer fade-out default (sleep-timer.js).
  sleepFadeOut: { check: bool(), sync: true },
});

/** The preference paths for a backup ('backup') or for Chrome sync ('sync'). */
export function preferencePaths(scope = 'backup') {
  return Object.keys(PREFERENCES).filter((path) => scope === 'backup' || PREFERENCES[path].sync);
}

/** The value at a dotted path of an object, or undefined. Own properties only. */
export function getPath(object, path) {
  let value = object;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

/** Sets a dotted path from PREFERENCES on an object, making its group if needed. */
function setPath(object, path, value) {
  const parts = path.split('.');
  let target = object;
  for (const part of parts.slice(0, -1)) {
    if (!target[part] || typeof target[part] !== 'object' || Array.isArray(target[part])) target[part] = {};
    target = target[part];
  }
  target[parts.at(-1)] = value;
}

/**
 * The preferences in a settings object, flat, each one that passes its check. With `defaults`, a
 * preference not saved yet reads as its default, as getSettings would give it.
 */
export function readPreferences(settings, scope = 'backup', { defaults } = {}) {
  const out = {};
  for (const path of preferencePaths(scope)) {
    let raw = getPath(settings, path);
    if (raw === undefined && defaults) raw = getPath(defaults, path);
    const value = PREFERENCES[path].check(raw);
    if (value !== undefined) out[path] = value;
  }
  return out;
}

/**
 * Preferences from outside (a file, sync), checked: `values` holds those that pass; `skipped` the
 * number that don't, or aren't allowed in this scope. Values that pass may be normalised (speed to
 * a tenth).
 */
export function checkPreferences(raw, scope = 'backup') {
  const values = {};
  let skipped = 0;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { values, skipped };
  const allowed = new Set(preferencePaths(scope));
  for (const [path, value] of Object.entries(raw)) {
    const checked = allowed.has(path) ? PREFERENCES[path].check(value) : undefined;
    if (checked === undefined) skipped++;
    else values[path] = checked;
  }
  return { values, skipped };
}

/**
 * Writes checked preferences into a settings object (changing it) and returns the paths whose value
 * changed. Only paths in PREFERENCES are ever written.
 */
export function applyPreferences(settings, values) {
  const changed = [];
  for (const [path, value] of Object.entries(values)) {
    if (!Object.hasOwn(PREFERENCES, path)) continue;
    const now = getPath(settings, path);
    if (Array.isArray(value) ? JSON.stringify(now) === JSON.stringify(value) : now === value) continue;
    setPath(settings, path, Array.isArray(value) ? structuredClone(value) : value);
    changed.push(path);
  }
  return changed;
}

// The canonical text of a backup voice, to tell a new one from one already listed.
const targetText = (target) => JSON.stringify(normaliseFallbacks([target])[0] ?? null, (_k, v) => (
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

/**
 * The checked preferences in `values` that would spend more on this computer than `settings` (as
 * they are here) agreed to: each preference's own `looser` test, and backup voices that may cost
 * money (costTier: not 'free'; every server counts, as whether one costs is never restored) not
 * listed here yet, while backups would read them without asking. That last is judged on the
 * outcome: askPaid as it is here, or as `values` set it unless that is itself held back. `agreed`:
 * the paths the person said yes to (true: all), so `agreed: true` gives everything a yes would
 * allow; a restore holds back the looser paths not agreed. Returns the paths, in PREFERENCES order.
 */
export function looserPreferences(settings, values, { agreed = [] } = {}) {
  const yes = (path) => agreed === true || (Array.isArray(agreed) && agreed.includes(path));
  const looser = Object.keys(PREFERENCES).filter((path) => Object.hasOwn(values, path) && PREFERENCES[path].looser?.(settings, values[path]));
  if (Array.isArray(values.fallbacks)) {
    const takesAskPaid = Object.hasOwn(values, 'fallbackPrefs.askPaid') && (yes('fallbackPrefs.askPaid') || !looser.includes('fallbackPrefs.askPaid'));
    const askPaid = takesAskPaid ? values['fallbackPrefs.askPaid'] : fallbackPrefs(settings).askPaid;
    const listed = new Set(normaliseFallbacks(settings?.fallbacks).map(targetText));
    const spends = values.fallbacks.some((target) => (target.engine === 'localServer' || costTier(target) !== 'free') && !listed.has(targetText(target)));
    if (!askPaid && spends) looser.push('fallbacks');
  }
  return looser;
}

// --- Saved local servers -------------------------------------------------------------------------

export const MAX_SERVERS = 50;

/**
 * A saved server, checked, without its key: { id, name, baseUrl, model, voice, voices, blend? }, or
 * null. `blend` only when set; an unknown style (from a newer Tellry, say) is left out, so blends go
 * as written.
 * The address is as serverAddress gives it (local-profiles.js): no user name, password, query or
 * fragment. `changed` (the second value) says the address lost some of those on the way.
 */
export function checkServer(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !PROFILE_ID.test(raw.id)) return [null, false];
  const address = raw.baseUrl === '' ? '' : serverAddress(raw.baseUrl);
  if (address === undefined) return [null, false];
  const field = (value, check) => (value === '' || value === undefined ? '' : check(value));
  const server = {
    id: raw.id,
    name: field(raw.name, text(100)),
    baseUrl: address,
    model: field(raw.model, name()),
    voice: field(raw.voice, name()),
    voices: field(raw.voices, text(4000)),
    ...(raw.blend === 'plus' || raw.blend === 'comma' ? { blend: raw.blend } : {}),
  };
  if (Object.values(server).some((value) => value === undefined)) return [null, false];
  return [server, address !== '' && hasSecretParts(raw.baseUrl)];
}

// Whether an address had a user name, password, query or fragment that serverAddress left out.
function hasSecretParts(address) {
  try {
    const url = new URL(address.trim());
    return !!(url.username || url.password || url.search || url.hash);
  } catch {
    return false;
  }
}

/**
 * The saved servers in a settings object, fit to leave it: { profiles, active, changed, leftOut }.
 * `leftOut`: the saved servers, as saved, that can't leave as they are (checkServer: an address
 * without http://, say), and any past MAX_SERVERS; they stay here, and whoever sends the rest says
 * so. The settings should have had syncProfiles applied, so the server in use is among them.
 */
export function readServers(settings) {
  const saved = Array.isArray(settings?.localServerProfiles) ? settings.localServerProfiles : [];
  const profiles = [];
  const leftOut = [];
  let changed = false;
  for (const raw of saved) {
    if (!raw || typeof raw !== 'object') continue;
    const [server, cleaned] = checkServer(raw);
    if (server && profiles.some((p) => p.id === server.id)) continue; // the same server again
    if (!server || profiles.length === MAX_SERVERS) {
      leftOut.push(raw);
      continue;
    }
    profiles.push(server);
    changed ||= cleaned;
  }
  const active = profiles.some((p) => p.id === settings?.activeLocalProfile) ? settings.activeLocalProfile : profiles[0]?.id ?? '';
  return { profiles, active, changed, leftOut };
}

/** Saved servers from outside, checked: { profiles, active, skipped }. */
export function checkServers(raw) {
  const list = Array.isArray(raw?.profiles) ? raw.profiles : [];
  const profiles = [];
  let skipped = 0;
  for (const item of list.slice(0, MAX_SERVERS)) {
    const [server] = checkServer(item);
    if (!server || profiles.some((p) => p.id === server.id)) skipped++;
    else profiles.push(server);
  }
  skipped += Math.max(0, list.length - MAX_SERVERS);
  const active = typeof raw?.active === 'string' && profiles.some((p) => p.id === raw.active) ? raw.active : profiles[0]?.id ?? '';
  return { profiles, active, skipped };
}

/**
 * Puts restored (or synced) servers into a settings object, changing it. Each replaces the saved
 * server with its id, or is added; saved servers not in the list stay, unless `replace` (sync, where
 * the list is the whole set, in its order: a server not in it was deleted elsewhere). `active`
 * becomes the server in use (settings.localServer), as the settings page shows it. An empty list
 * changes nothing. Returns whether anything changed.
 *
 * Keys aren't here at all: they're kept by server id in secrets.js, and a caller that moves servers
 * passes bindServerKeys to updateSettingsAndKeys, so a server whose endpoint changes, a server new
 * here and a server removed lose their keys in the same hold.
 *
 * A saved address whose portable form (serverAddress) is the one restored is kept as it is written
 * here, user name and all: restoring a backup of these very servers changes nothing. So is whether
 * the server costs money (see fromOutside).
 *
 * The settings should have had syncProfiles applied, so the server in use is a saved server.
 */
export function applyServers(settings, { profiles, active }, { replace = false } = {}) {
  if (!profiles.length) return false;
  const before = JSON.stringify([settings.localServerProfiles, settings.activeLocalProfile, settings.localServer]);
  const saved = Array.isArray(settings.localServerProfiles) ? settings.localServerProfiles.filter((p) => p && typeof p === 'object') : [];
  const fromOutside = (restored) => {
    const existing = saved.find((p) => p.id === restored.id);
    const keep = existing && typeof existing.baseUrl === 'string' && restored.baseUrl !== '' && serverAddress(existing.baseUrl) === restored.baseUrl;
    // Whether the server costs money was said here, and never comes from outside (checkServer keeps no
    // cost): "paid" stays whatever the address (the safe side); "free" stays only while the server is
    // at the endpoint it was said for (local-profiles.js declaredCost), and goes with an address that
    // changed, as it was said of another server.
    const said = declaredCost(existing);
    const cost = said === 'paid' ? { cost: 'paid' } : keep && said === 'free' ? { cost: 'free', costAt: existing.costAt } : {};
    return { ...restored, baseUrl: keep ? existing.baseUrl : restored.baseUrl, ...cost };
  };
  const merged = replace
    ? profiles.map(fromOutside)
    : saved.map((p) => {
      const restored = profiles.find((r) => r.id === p.id);
      return restored ? fromOutside(restored) : p;
    });
  for (const restored of profiles) if (!merged.some((p) => p.id === restored.id)) merged.push(fromOutside(restored));
  const chosen = merged.find((p) => p.id === active) ?? merged.find((p) => p.id === settings.activeLocalProfile) ?? merged[0];
  settings.localServerProfiles = merged;
  settings.activeLocalProfile = chosen.id;
  // Voice blends only when set, or when the server in use already had one: settings saved before it
  // existed, restored as they were, are unchanged.
  const hadBlend = Object.hasOwn(settings.localServer ?? {}, 'blend');
  settings.localServer = {
    baseUrl: chosen.baseUrl, model: chosen.model, voices: chosen.voices, voice: chosen.voice,
    ...(chosen.blend || hadBlend ? { blend: chosen.blend || '' } : {}),
  };
  return JSON.stringify([settings.localServerProfiles, settings.activeLocalProfile, settings.localServer]) !== before;
}
