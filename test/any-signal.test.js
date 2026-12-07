import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anySignal } from '../src/any-signal.js';

// Chrome 116 to 123 have no AbortSignal.any(): the stand-in must work without it.
function withoutAny(fn) {
  const original = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    return fn();
  } finally {
    AbortSignal.any = original;
  }
}

test('without AbortSignal.any, the combined signal aborts with the first signal to abort, and its reason', () => withoutAny(() => {
  const a = new AbortController();
  const b = new AbortController();
  const combined = anySignal([a.signal, null, b.signal]);
  assert.equal(combined.aborted, false);
  b.abort(new Error('stop'));
  assert.equal(combined.aborted, true);
  assert.equal(combined.reason.message, 'stop');
  a.abort(new Error('later'));
  assert.equal(combined.reason.message, 'stop');
}));

test('without AbortSignal.any, a signal already aborted aborts the combined one at once', () => withoutAny(() => {
  const a = new AbortController();
  a.abort(new Error('already'));
  const combined = anySignal([new AbortController().signal, a.signal]);
  assert.equal(combined.aborted, true);
  assert.equal(combined.reason.message, 'already');
}));

test('one signal is returned as it is; with AbortSignal.any available, it is used', () => {
  const a = new AbortController();
  assert.equal(anySignal([a.signal, undefined]), a.signal);
  const b = new AbortController();
  const combined = anySignal([a.signal, b.signal]);
  a.abort();
  assert.equal(combined.aborted, true);
});
