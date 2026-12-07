// One abort signal for several: aborted as soon as any of them is, with that one's reason.
// AbortSignal.any() does this, but only from Chrome 124, and Tellry supports Chrome 116, where a
// request given AbortSignal.any() would throw before it was sent.

/** @param {Array<AbortSignal | null | undefined>} signals */
export function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  const done = list.find((signal) => signal.aborted);
  if (done) {
    controller.abort(done.reason);
    return controller.signal;
  }
  const abort = (event) => {
    for (const signal of list) signal.removeEventListener('abort', abort);
    controller.abort(event.target.reason);
  };
  for (const signal of list) signal.addEventListener('abort', abort);
  return controller.signal;
}
