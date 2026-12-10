// Sleep timer helpers: pure normalization, remaining-time calculation, and human-readable
// formatting for time-based, end-of-paragraph, and end-of-page sleep timers.

export const SLEEP_TIMER_KEY = 'sleepTimer';
export const SLEEP_TIMER_ALARM = 'tellry-sleep-timer';
export const SLEEP_PRESETS = Object.freeze([15, 30, 45, 60]);
export const SLEEP_MODES = Object.freeze(['minutes', 'paragraph', 'page']);
export const SLEEP_EXTEND_MINUTES = 5;
export const SLEEP_FADE_MS = 5000;
export const MAX_SLEEP_MINUTES = 480;

/** Clamps a minute count into Tellry's supported sleep-timer range (1..480), or returns null. */
export function clampSleepMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_SLEEP_MINUTES, Math.max(1, Math.round(n)));
}

/**
 * Validates and normalizes a stored sleep timer object, or returns null if invalid.
 * Shapes:
 *   - { mode: 'minutes', minutes, endsAt, fadeOut: boolean }
 *   - { mode: 'paragraph' }
 *   - { mode: 'page' }
 */
export function normalizeSleepTimer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.mode === 'paragraph') return { mode: 'paragraph' };
  if (raw.mode === 'page') return { mode: 'page' };
  if (raw.mode === 'minutes') {
    const minutes = clampSleepMinutes(raw.minutes);
    const endsAt = Number(raw.endsAt);
    if (!minutes || !Number.isFinite(endsAt) || endsAt <= 0) return null;
    return {
      mode: 'minutes',
      minutes,
      endsAt: Math.round(endsAt),
      fadeOut: raw.fadeOut !== false,
    };
  }
  return null;
}

/**
 * Creates a new sleep timer from a user/message request `{ mode, minutes?, fadeOut? }`.
 */
export function createSleepTimer(spec, { now = Date.now(), defaultFadeOut = true } = {}) {
  if (!spec || typeof spec !== 'object') return null;
  if (spec.mode === 'paragraph') return { mode: 'paragraph' };
  if (spec.mode === 'page') return { mode: 'page' };
  if (spec.mode === 'minutes') {
    const minutes = clampSleepMinutes(spec.minutes);
    if (!minutes) return null;
    return {
      mode: 'minutes',
      minutes,
      endsAt: Math.round(now + minutes * 60_000),
      fadeOut: typeof spec.fadeOut === 'boolean' ? spec.fadeOut : defaultFadeOut !== false,
    };
  }
  return null;
}

/**
 * Extends an active time-based sleep timer by `extraMinutes` (default +5 min), or starts a fresh
 * timer of `extraMinutes` if none (or a non-minute mode) is active.
 */
export function extendSleepTimer(current, extraMinutes = SLEEP_EXTEND_MINUTES, { now = Date.now(), defaultFadeOut = true } = {}) {
  const add = clampSleepMinutes(extraMinutes) ?? SLEEP_EXTEND_MINUTES;
  const normalized = normalizeSleepTimer(current);
  if (normalized?.mode === 'minutes') {
    const base = Math.max(now, normalized.endsAt);
    const maxEnd = now + MAX_SLEEP_MINUTES * 60_000;
    const endsAt = Math.min(maxEnd, Math.round(base + add * 60_000));
    const minutes = clampSleepMinutes(Math.ceil((endsAt - now) / 60_000)) ?? add;
    return {
      mode: 'minutes',
      minutes,
      endsAt,
      fadeOut: normalized.fadeOut,
    };
  }
  return createSleepTimer({ mode: 'minutes', minutes: add, fadeOut: defaultFadeOut }, { now, defaultFadeOut });
}

/**
 * Remaining milliseconds for a `'minutes'` sleep timer (clamped >= 0), or null for other modes /
 * inactive timers.
 */
export function remainingMs(timer, now = Date.now()) {
  const normalized = normalizeSleepTimer(timer);
  if (!normalized || normalized.mode !== 'minutes') return null;
  return Math.max(0, normalized.endsAt - now);
}

/** True when `timer` is a `'minutes'` timer whose deadline has passed. */
export function isSleepTimerExpired(timer, now = Date.now()) {
  const left = remainingMs(timer, now);
  return left !== null && left <= 0;
}

/**
 * Human-readable label for a sleep timer: `"14:32"`, `"1:05:00"`, `"End of paragraph"`,
 * `"End of page"`, or `""` when inactive.
 */
export function formatSleepTimer(timer, now = Date.now()) {
  const normalized = normalizeSleepTimer(timer);
  if (!normalized) return '';
  if (normalized.mode === 'paragraph') return 'End of paragraph';
  if (normalized.mode === 'page') return 'End of page';
  const totalSeconds = Math.ceil(remainingMs(normalized, now) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${minutes}:${pad(seconds)}`;
}

/**
 * Short label for compact pill badges (e.g. `"14:32"`, `"End ¶"`, `"End page"`).
 */
export function formatSleepTimerBadge(timer, now = Date.now()) {
  const normalized = normalizeSleepTimer(timer);
  if (!normalized) return '';
  if (normalized.mode === 'paragraph') return 'End ¶';
  if (normalized.mode === 'page') return 'End page';
  return formatSleepTimer(normalized, now);
}
