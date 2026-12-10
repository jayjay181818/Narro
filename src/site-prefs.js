// Per-site voice & speed overrides: lets a reader use a different playback rate and/or voice on
// specific hostnames (e.g. docs.google.com, en.wikipedia.org) without mutating base settings.
// Voice targets are always validated key-free snapshots (voice-targets.js) and still go through
// Tellry's normal key lookup, host-permission, and spending checks.

import { normaliseTarget, targetSettings } from './voice-targets.js';

export const MAX_SITE_OVERRIDES = 200;

const MAX_HOST_LENGTH = 253;
const VALID_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

function clampRate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.round(Math.min(3, Math.max(0.5, value)) * 10) / 10;
}

/**
 * Normalizes a hostname or URL-like input into a lowercase hostname, or `''` if invalid.
 */
export function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return siteHostOf(trimmed);
  // Reject strings with paths, queries, credentials, ports, or whitespace.
  if (/[/?#@:\s]/.test(trimmed)) return '';
  const host = trimmed.toLowerCase().replace(/\.$/, '');
  if (!host || host.length > MAX_HOST_LENGTH || !VALID_HOST.test(host)) return '';
  return host;
}

/**
 * Extracts a normalized lowercase hostname from an `http:` or `https:` URL, or returns `''`.
 */
export function siteHostOf(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host.length > MAX_HOST_LENGTH || !VALID_HOST.test(host)) return '';
    return host;
  } catch {
    return '';
  }
}

/**
 * Normalizes a single site override entry `{ host, rate?, voice? }`, or returns null if invalid or
 * empty (neither a valid `rate` nor a valid `voice`).
 */
export function normalizeSiteOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const host = normalizeHost(raw.host);
  if (!host) return null;
  const entry = { host };
  const rate = clampRate(raw.rate);
  if (rate !== undefined) entry.rate = rate;
  const voice = raw.voice !== undefined && raw.voice !== null ? normaliseTarget(raw.voice) : null;
  if (voice) entry.voice = voice;
  if (entry.rate === undefined && !entry.voice) return null;
  return entry;
}

/**
 * Normalizes `settings.siteOverrides`: valid entries only, deduplicated by host, capped at
 * MAX_SITE_OVERRIDES (200). Never retains API keys.
 */
export function normalizeSiteOverrides(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= MAX_SITE_OVERRIDES) break;
    const entry = normalizeSiteOverride(raw);
    if (!entry || seen.has(entry.host)) continue;
    seen.add(entry.host);
    out.push(entry);
  }
  return out;
}

/**
 * Looks up the override for `host` (normalized hostname or URL), or returns null.
 */
export function overrideForHost(overrides, host) {
  const key = normalizeHost(host);
  if (!key || !Array.isArray(overrides)) return null;
  for (const raw of overrides) {
    const entry = normalizeSiteOverride(raw);
    if (entry?.host === key) return entry;
  }
  return null;
}

/**
 * Returns the effective settings for `host`, applying any matching rate and/or voice override
 * without mutating `settings`. If no override matches (or `host` is empty), returns `settings`.
 */
export function resolveSettingsForHost(settings, host, today = new Date()) {
  if (!settings || typeof settings !== 'object') return settings;
  const override = overrideForHost(settings.siteOverrides, host);
  if (!override) return settings;

  let resolved = settings;
  if (override.voice) {
    const withVoice = targetSettings(settings, override.voice, today);
    if (withVoice) resolved = withVoice;
  }
  if (override.rate !== undefined) {
    resolved = resolved === settings ? { ...settings, rate: override.rate } : { ...resolved, rate: override.rate };
  }
  return resolved;
}

/**
 * Pure update: sets or merges `patch` (`{ rate?, voice? }`, pass `null` to clear a field) for
 * `host` in `overrides`. Removes the entry if neither `rate` nor `voice` remains.
 */
export function setSiteOverride(overrides, host, patch) {
  const key = normalizeHost(host);
  const list = normalizeSiteOverrides(overrides);
  if (!key || !patch || typeof patch !== 'object') return list;

  const index = list.findIndex((item) => item.host === key);
  const existing = index >= 0 ? list[index] : { host: key };
  const merged = { host: key };

  if (patch.rate === null) {
    // explicitly cleared
  } else if (patch.rate !== undefined) {
    const rate = clampRate(patch.rate);
    if (rate !== undefined) merged.rate = rate;
  } else if (existing.rate !== undefined) {
    merged.rate = existing.rate;
  }

  if (patch.voice === null) {
    // explicitly cleared
  } else if (patch.voice !== undefined) {
    const voice = normaliseTarget(patch.voice);
    if (voice) merged.voice = voice;
  } else if (existing.voice) {
    merged.voice = existing.voice;
  }

  const next = list.filter((item) => item.host !== key);
  if (merged.rate === undefined && !merged.voice) return next;

  if (index >= 0) {
    next.splice(index, 0, merged);
  } else {
    if (next.length >= MAX_SITE_OVERRIDES) next.pop();
    next.unshift(merged);
  }
  return next;
}

/**
 * Pure removal: returns a new normalized override list without `host`.
 */
export function removeSiteOverride(overrides, host) {
  const key = normalizeHost(host);
  const list = normalizeSiteOverrides(overrides);
  if (!key) return list;
  return list.filter((item) => item.host !== key);
}
