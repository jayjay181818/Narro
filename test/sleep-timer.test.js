import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SLEEP_TIMER_KEY,
  SLEEP_TIMER_ALARM,
  SLEEP_PRESETS,
  SLEEP_EXTEND_MINUTES,
  MAX_SLEEP_MINUTES,
  clampSleepMinutes,
  normalizeSleepTimer,
  createSleepTimer,
  extendSleepTimer,
  remainingMs,
  isSleepTimerExpired,
  formatSleepTimer,
  formatSleepTimerBadge,
} from '../src/sleep-timer.js';

const T0 = 1_700_000_000_000;

test('constants match expected sleep timer contract', () => {
  assert.equal(SLEEP_TIMER_KEY, 'sleepTimer');
  assert.equal(SLEEP_TIMER_ALARM, 'tellry-sleep-timer');
  assert.deepEqual(SLEEP_PRESETS, [15, 30, 45, 60]);
  assert.equal(SLEEP_EXTEND_MINUTES, 5);
});

test('clampSleepMinutes enforces valid positive range', () => {
  assert.equal(clampSleepMinutes(15), 15);
  assert.equal(clampSleepMinutes(0.4), 1);
  assert.equal(clampSleepMinutes(999), MAX_SLEEP_MINUTES);
  assert.equal(clampSleepMinutes(0), null);
  assert.equal(clampSleepMinutes(-5), null);
  assert.equal(clampSleepMinutes('abc'), null);
});

test('createSleepTimer and normalizeSleepTimer handle minutes, paragraph, page, and invalid inputs', () => {
  const timed = createSleepTimer({ mode: 'minutes', minutes: 15 }, { now: T0, defaultFadeOut: true });
  assert.deepEqual(timed, { mode: 'minutes', minutes: 15, endsAt: T0 + 15 * 60_000, fadeOut: true });
  assert.deepEqual(normalizeSleepTimer(timed), timed);

  const noFade = createSleepTimer({ mode: 'minutes', minutes: 30, fadeOut: false }, { now: T0, defaultFadeOut: true });
  assert.equal(noFade.fadeOut, false);

  const defaultOff = createSleepTimer({ mode: 'minutes', minutes: 10 }, { now: T0, defaultFadeOut: false });
  assert.equal(defaultOff.fadeOut, false);

  assert.deepEqual(createSleepTimer({ mode: 'paragraph' }), { mode: 'paragraph' });
  assert.deepEqual(createSleepTimer({ mode: 'page' }), { mode: 'page' });
  assert.equal(createSleepTimer({ mode: 'unknown' }), null);
  assert.equal(createSleepTimer({ mode: 'minutes', minutes: 0 }), null);
  assert.equal(normalizeSleepTimer(null), null);
  assert.equal(normalizeSleepTimer({ mode: 'minutes', minutes: 10 }), null);
  assert.equal(normalizeSleepTimer([]), null);
});

test('extendSleepTimer adds minutes to active timer, caps at max, or starts fresh when inactive', () => {
  const initial = createSleepTimer({ mode: 'minutes', minutes: 15, fadeOut: false }, { now: T0 });
  const extended = extendSleepTimer(initial, 5, { now: T0 + 60_000 });
  assert.equal(extended.mode, 'minutes');
  assert.equal(extended.endsAt, initial.endsAt + 5 * 60_000);
  assert.equal(extended.fadeOut, false, 'preserves fadeOut preference');

  // Extending an already-expired timer extends from `now`.
  const expiredExtended = extendSleepTimer(initial, 5, { now: initial.endsAt + 10_000 });
  assert.equal(expiredExtended.endsAt, initial.endsAt + 10_000 + 5 * 60_000);

  // Extending from inactive or paragraph mode starts a fresh minutes timer.
  const fresh = extendSleepTimer(null, 5, { now: T0, defaultFadeOut: true });
  assert.deepEqual(fresh, { mode: 'minutes', minutes: 5, endsAt: T0 + 5 * 60_000, fadeOut: true });

  const fromPara = extendSleepTimer({ mode: 'paragraph' }, 5, { now: T0, defaultFadeOut: false });
  assert.deepEqual(fromPara, { mode: 'minutes', minutes: 5, endsAt: T0 + 5 * 60_000, fadeOut: false });

  // Capped at MAX_SLEEP_MINUTES.
  const nearMax = createSleepTimer({ mode: 'minutes', minutes: MAX_SLEEP_MINUTES }, { now: T0 });
  const capped = extendSleepTimer(nearMax, 60, { now: T0 });
  assert.equal(capped.endsAt, T0 + MAX_SLEEP_MINUTES * 60_000);
});

test('remainingMs, isSleepTimerExpired, formatSleepTimer, and formatSleepTimerBadge', () => {
  const timer = createSleepTimer({ mode: 'minutes', minutes: 15 }, { now: T0 });
  assert.equal(remainingMs(timer, T0 + 28_000), 15 * 60_000 - 28_000);
  assert.equal(formatSleepTimer(timer, T0 + 28_000), '14:32');
  assert.equal(formatSleepTimerBadge(timer, T0 + 28_000), '14:32');
  assert.equal(isSleepTimerExpired(timer, T0 + 28_000), false);

  assert.equal(remainingMs(timer, timer.endsAt + 5000), 0);
  assert.equal(isSleepTimerExpired(timer, timer.endsAt), true);
  assert.equal(formatSleepTimer(timer, timer.endsAt + 5000), '0:00');

  const longTimer = createSleepTimer({ mode: 'minutes', minutes: 65 }, { now: T0 });
  assert.equal(formatSleepTimer(longTimer, T0), '1:05:00');

  assert.equal(remainingMs({ mode: 'paragraph' }, T0), null);
  assert.equal(isSleepTimerExpired({ mode: 'paragraph' }, T0), false);
  assert.equal(formatSleepTimer({ mode: 'paragraph' }), 'End of paragraph');
  assert.equal(formatSleepTimerBadge({ mode: 'paragraph' }), 'End ¶');

  assert.equal(formatSleepTimer({ mode: 'page' }), 'End of page');
  assert.equal(formatSleepTimerBadge({ mode: 'page' }), 'End page');

  assert.equal(formatSleepTimer(null), '');
  assert.equal(formatSleepTimerBadge(null), '');
});
