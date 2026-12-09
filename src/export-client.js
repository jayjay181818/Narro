// How Tellry's pages talk to the MP3 export backend (export-ui.js uses nothing else): the
// export-quote / export-start / … messages of export-flow.js, answered by the offscreen document's
// export-runner.js. This turns their answers into the shapes the page works with, in its words, so
// the page doesn't change if the backend's messages do.
//
// A quote, as the page sees it:
//   { id, expiresAt, supported, problem, problemText, title, engine, model, characters, clips,
//     minutes: { low, likely, high } | null, cost, nextPrice: { from } | null, remainderOf }
//   cost: { kind: 'free' | 'exact' | 'estimate' | 'unknown', usd: { low, likely, high } | null,
//           basis: 'free' | 'per-1k-characters' | 'per-minute' | 'unknown', rate }
//   A price Tellry doesn't have is `unknown` with usd null: never shown as nothing to pay.
// An export (a file being made, or made):
//   { id, state: 'running' | 'done' | 'stopped' | 'gone', completed, total, seconds, bytes,
//     code, message, failedClip, file: { url, bytes, partial, clips } | null, remainder }
//   'stopped' is cancelled, refused or failed (code says which); `file` is set only when there is a
//   file to save. A partial file's `clips` is the number of clips in it (the backend's
//   partial.completedClips), which can be fewer than `completed` when the last ones couldn't be
//   written. 'gone': the backend no longer has it. `remainder`: the unfinished clips can be quoted
//   (quote({ remainderOf })), until the export is released or an hour old.
// Refusals: { code, message? , quote? }, with these codes:
//   quote-expired, no-quote (replaced by a newer quote, or already used), voice-changed,
//   price-changed (with the revised `quote`), keys-locked, no-key, busy, cancelled, needs-access,
//   unreadable, pdf (a PDF in Chrome's viewer: reader view reads it), kindle, google-docs (Docs didn't
//   send a document's text: its message says why), no-remainder, failed.

export const EXPORT_QUOTE_KEY = 'exportQuote'; // export-flow.js keeps its one quote under this session key

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const range = (value) => ({ low: value, likely: value, high: value });
const failed = (error) => ({ code: 'failed', message: error?.message || String(error || 'The export backend did not answer.') });

// Calls `send(message)`, turning a thrown error (no backend, or one that didn't answer) into a refusal.
async function ask(send, message) {
  try {
    return (await send(message)) ?? {};
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

function messageCost(q) {
  const usd = q.usd && typeof q.usd === 'object' ? { low: finite(q.usd.low), likely: finite(q.usd.likely), high: finite(q.usd.high) } : null;
  const known = usd && usd.low !== null && usd.likely !== null && usd.high !== null;
  if (q.billing === 'none') return { kind: 'free', usd: range(0), basis: 'free', rate: null };
  if (q.billing === 'per-character' && known) return { kind: 'exact', usd, basis: 'per-1k-characters', rate: finite(q.per1kCharacters) };
  if (q.billing === 'per-minute' && known) return { kind: 'estimate', usd, basis: 'per-minute', rate: finite(q.perMinute) };
  return { kind: 'unknown', usd: null, basis: 'unknown', rate: null };
}

export function pageQuote(q, remainderOf = null) {
  const minutes = q.minutes && typeof q.minutes === 'object'
    ? { low: finite(q.minutes.low), likely: finite(q.minutes.likely), high: finite(q.minutes.high) } : null;
  return {
    id: q.supported ? q.id ?? null : null, expiresAt: q.supported ? finite(q.expiresAt) : null,
    supported: q.supported === true, problem: q.supported ? null : q.code ?? 'unsupported', problemText: q.supported ? null : q.reason ?? null,
    title: '', engine: q.engine ?? null, model: q.model || null,
    // What ElevenLabs bills (code points) when it's counted; otherwise the text's length.
    characters: finite(q.billedCharacters) ?? finite(q.characters), clips: finite(q.requests), minutes,
    cost: messageCost(q), nextPrice: q.nextPrice?.from ? { from: q.nextPrice.from } : null, remainderOf,
  };
}

export function pageExport(status, exportId) {
  if (!status || status.unknown) return { id: exportId, state: 'gone' };
  const counts = { completed: status.completedClips ?? 0, total: status.totalClips ?? 0, seconds: status.seconds ?? 0 };
  const id = status.exportId ?? exportId;
  if (status.running || status.type === 'export-progress') {
    return { id, state: 'running', ...counts, bytes: 0, code: null, message: null, failedClip: null, file: null, remainder: false };
  }
  if (status.done || status.type === 'export-done') {
    return {
      id, state: 'done', ...counts, bytes: status.bytes ?? 0, code: null, message: null, failedClip: null,
      file: status.url ? { url: status.url, bytes: status.bytes ?? 0, partial: false, clips: counts.completed } : null, remainder: false,
    };
  }
  // Only the clips the partial file holds are saved; any after them are part of the rest.
  const partial = status.partial && typeof status.partial === 'object' && status.partial.url ? status.partial : null;
  return {
    id, state: 'stopped', ...counts, bytes: partial?.bytes ?? 0, code: status.code ?? 'failed', message: status.error ?? null,
    failedClip: status.failedClip ?? null,
    file: partial ? { url: partial.url, bytes: partial.bytes ?? 0, partial: true, clips: Number.isInteger(partial.completedClips) ? partial.completedClips : 0 } : null,
    remainder: true,
  };
}

const START_CODES = {
  'stale-quote': 'voice-changed', 'keys-locked': 'keys-locked', 'no-key': 'no-key', 'quote-expired': 'quote-expired',
  'no-quote': 'no-quote', busy: 'busy', cancelled: 'cancelled',
};
// Why a quote couldn't be made, as the background says it (a thrown error's code).
const QUOTE_CODES = new Set(['needs-access', 'unreadable', 'pdf', 'kindle', 'google-docs', 'no-remainder', 'no-source']);

/**
 * The client. Its file is a blob: URL the offscreen document keeps for an hour (or until it's
 * released); an export that stops early keeps a playable file of the clips it finished, and the
 * clips it didn't, to quote on request (remainderOf). A quote can be dismissed, and a start
 * cancelled before it answers.
 */
export function createMessageExportClient({ runtime = globalThis.chrome?.runtime, storage = globalThis.chrome?.storage } = {}) {
  const send = (message) => runtime.sendMessage(message);
  return {
    async quote(source = {}) {
      let message;
      if (Object.hasOwn(source, 'remainderOf')) message = { type: 'export-quote', remainderOf: source.remainderOf };
      else if (Array.isArray(source.sentences)) {
        message = { type: 'export-quote', sentences: source.sentences.map((s) => ({ text: s.text, blockIndex: Number.isInteger(s.block) ? s.block : s.blockIndex ?? 0 })) };
      } else message = { type: 'export-quote', tabId: source.tabId };
      const reply = await ask(send, message);
      if (reply.quote) return { quote: pageQuote(reply.quote, source.remainderOf ?? null) };
      if (QUOTE_CODES.has(reply.code)) return { code: reply.code, message: reply.error ?? null };
      return failed(reply.error ? { message: reply.error } : null);
    },

    async start(quote) {
      const reply = await ask(send, { type: 'export-start', quoteId: quote.id });
      if (reply.started) return { ok: true, exportId: reply.exportId ?? quote.id };
      // A price that changed (or went) since the quote: a revised quote to accept, even when it
      // can't be exported any more (`error` says why).
      if (reply.code === 'quote-changed' && reply.quote) {
        return { code: 'price-changed', quote: pageQuote(reply.quote, quote.remainderOf), message: reply.error ?? null };
      }
      const code = START_CODES[reply.code];
      if (code) return { code, message: reply.error ?? null };
      return failed(reply.error ? { message: reply.error } : null);
    },

    // Marks a start still in progress as cancelled (the quote's id is the export's).
    async cancelStart(quote) {
      await ask(send, { type: 'export-cancel', exportId: quote.id });
    },

    async dismiss(quote) {
      const reply = await ask(send, { type: 'export-dismiss', quoteId: quote.id });
      return reply.error ? failed({ message: reply.error }) : { ok: true };
    },

    async cancel(exportId) {
      const reply = await ask(send, { type: 'export-cancel', exportId });
      return reply.error ? failed({ message: reply.error }) : { ok: true };
    },

    async status(exportId) {
      const reply = await ask(send, { type: 'export-status', exportId });
      // A stopped export's status has its own `error` (why it stopped); an error without `failed`
      // is the asking that went wrong.
      if (reply.error && !reply.failed) return failed({ message: reply.error });
      return pageExport(reply, exportId);
    },

    async release(exportId) {
      const reply = await ask(send, { type: 'export-release', exportId });
      return reply.error ? failed({ message: reply.error }) : { ok: true };
    },

    // The offscreen document's URL for the file; it revokes it when the export is released.
    fileUrl: (exported) => exported.file.url,

    onProgress(fn) {
      const listener = (msg) => {
        if (msg?.target === 'export' && ['export-progress', 'export-done', 'export-failed'].includes(msg.type)) fn(pageExport(msg, msg.exportId));
      };
      runtime.onMessage.addListener(listener);
      return () => runtime.onMessage.removeListener(listener);
    },

    // The id of the quote the backend now keeps, whenever it changes; null once there's none.
    watchQuote(fn) {
      const listener = (changes, area) => {
        if (area === 'session' && changes[EXPORT_QUOTE_KEY]) fn(changes[EXPORT_QUOTE_KEY].newValue?.id ?? null);
      };
      storage?.onChanged?.addListener(listener);
      return () => storage?.onChanged?.removeListener(listener);
    },
  };
}
