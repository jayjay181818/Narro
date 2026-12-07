// The background's side of exporting as MP3: a quote first, then the export of exactly what was
// quoted. Nothing is synthesized for a quote; an export starts only on the quote kept for it, once,
// and only while the voice and the price are still the ones quoted.
//
//   export-quote { tabId } or { sentences }: the clips that would be spoken and what they'd cost
//   export-quote { remainderOf }: a fresh quote for the unfinished clips of an interrupted export
//   export-start { quoteId }: hands the quoted clips to the offscreen document (audio-export.js)
//   export-dismiss { quoteId }: forgets a quote that won't be used
//   export-cancel / export-status / export-release { exportId }: passed on to it
//
// One quote is kept at a time, in chrome.storage.session (the newest; a quote asked for in another
// tab replaces it). Every read or change of it runs one at a time (`serially`), so two Start
// presses, in one tab or two, can't both use it: the first takes it, the other finds none.
//
// At Start the quote is worked out again, with the settings and price table and the date then: a
// voice that changed refuses the export ('stale-quote'), and a price that changed, or went, replaces
// the quote with the new one, which has to be accepted in its turn ('quote-changed'). Only then is
// the voice's API key looked up (`hydrate`), and only then is the quote used up, before the clips go
// to the offscreen document. A key lookup that finds the keys locked refuses with 'keys-locked' and
// keeps the quote, so Start works once they're unlocked.
//
// A quote holds the whole text it's for, so it doesn't stay: it expires QUOTE_TTL_MS after it's
// made (at that time, not that long after the worker last woke), is forgotten when dismissed, and
// is cleared by an alarm when it expires, at the worker's start, and on any export message. The
// service worker may stop between a quote and its Start; the quote is in session storage and the
// expiry is a time, so neither notices. Chrome's closing clears session storage, and the quote.
// If the worker stops while starting an export, after the quote is used up but before the
// offscreen document has it, the quote is gone and nothing was spoken: a new quote is needed. The
// quote's id is the export's id, so a page that missed the reply can ask export-status.
//
// The parts it needs are passed in (see background.js), so the tests can check it without Chrome.
import { chunkLimits, readingClips } from './chunks.js';
import { quoteExport, checkQuote, quoteTerms } from './export-quote.js';
import { exportReceipt } from './export-authority.js';

export const EXPORT_QUOTE_KEY = 'exportQuote';
export const EXPORT_QUOTE_ALARM = 'narro-export-quote';
/** How long a quote can be accepted for, from when it's made. */
export const QUOTE_TTL_MS = 10 * 60 * 1000;

const exportError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

/**
 * getSettings(): the current settings, without API keys where they're kept apart (Tellry 1.6).
 * session: chrome.storage.session. sentencesFrom(msg): the reading list a quote is for.
 * priceTable(): models.json "cost". toOffscreen(msg, options): sends to the offscreen document.
 * prepareStart(): opens the audio document. sendStart(msg): dispatches immediately once ready.
 * hydrate(settings): the settings with the API key of their engine, looked up when an accepted
 *   export starts and at no other time (Tellry 1.6: secrets.js withEngineKey; it throws an error
 *   with code 'locked' while the keys are locked). Without it the settings are used as they are.
 * alarms: chrome.alarms, to clear an expired quote. now(), newId(): the clock (for expiry and for
 *   the prices in force) and a quote id; for the tests.
 */
export function createExportHandler({
  getSettings, session, sentencesFrom, priceTable, toOffscreen,
  hydrate = async (settings) => settings, alarms = null,
  prepareStart = async () => {}, sendStart = toOffscreen,
  now = () => Date.now(), newId = () => crypto.randomUUID(),
}) {
  let turn = Promise.resolve();
  const pendingStarts = new Map();
  function serially(task) {
    const run = turn.then(() => task());
    turn = run.catch(() => {});
    return run;
  }

  // Keeps `record` as the quote, or forgets the quote when it's null; the alarm follows.
  async function keep(record) {
    if (record) {
      await session.set({ [EXPORT_QUOTE_KEY]: record });
      try { await alarms?.create(EXPORT_QUOTE_ALARM, { when: record.expiresAt }); } catch {}
    } else {
      await session.remove(EXPORT_QUOTE_KEY);
      try { await alarms?.clear(EXPORT_QUOTE_ALARM); } catch {}
    }
  }

  // The kept quote, if it hasn't expired; an expired one is forgotten. Run serially.
  async function current() {
    const { [EXPORT_QUOTE_KEY]: kept } = await session.get(EXPORT_QUOTE_KEY);
    if (!kept) return { kept: null };
    if (!(kept.expiresAt > now())) {
      await keep(null);
      return { kept: null, expired: kept.id };
    }
    return { kept };
  }

  function priced(settings, texts, table) {
    return quoteExport(settings, texts, table, { today: new Date(now()) });
  }

  // Keeps a quote for `clips` under a new id, and returns it with that id and its expiry. A quote
  // that can't be exported isn't kept, and the one kept before it goes.
  async function offer(quote, clips) {
    if (!quote.supported) {
      await keep(null);
      return { ...quote, id: null, expiresAt: null };
    }
    const record = { id: newId(), contentId: quote.contentId, terms: quoteTerms(quote), clips, expiresAt: now() + QUOTE_TTL_MS };
    await keep(record);
    return { ...quote, id: record.id, expiresAt: record.expiresAt };
  }

  async function forget(quoteId) {
    const { kept } = await current();
    if (!kept || kept.id !== quoteId) return false;
    await keep(null);
    return true;
  }

  async function start(quoteId, attempt) {
    const { kept, expired } = await current();
    if (!kept || typeof quoteId !== 'string' || kept.id !== quoteId) {
      if (expired && expired === quoteId) throw exportError('quote-expired', 'The quote has expired: get a new one.');
      throw exportError('no-quote', 'An export needs an accepted cost quote first.');
    }
    const checkStart = () => {
      if (attempt.cancelled) throw exportError('cancelled', 'The export was cancelled.');
      if (now() >= kept.expiresAt) throw exportError('quote-expired', 'The quote has expired: get a new one.');
    };
    checkStart();
    const settings = await getSettings();
    const texts = kept.clips.map((clip) => clip.text);
    checkQuote(settings, texts, kept.contentId); // 'stale-quote': the voice changed; the quote stays
    const table = await priceTable();
    const pricedOn = new Date(now()).toDateString();
    const fresh = priced(settings, texts, table);
    const revised = async (changed) => {
      checkStart();
      const quote = await offer(changed, kept.clips);
      if (attempt.cancelled) {
        await keep(null);
        throw exportError('cancelled', 'The export was cancelled.');
      }
      return {
        error: changed.supported ? 'The price changed since the quote: accept the new quote to export.' : (changed.reason ?? 'This text can no longer be exported.'),
        code: 'quote-changed', quote,
      };
    };
    if (quoteTerms(fresh) !== kept.terms) return revised(fresh);
    checkStart();
    await prepareStart();
    checkStart();
    let receipt;
    try {
      const speech = await hydrate(settings);
      checkStart();
      receipt = await exportReceipt(speech, fresh, kept.id);
    } catch (error) {
      if (error?.code === 'locked' || error?.name === 'SecretsLockedError') {
        throw exportError('keys-locked', 'Your API keys are locked: unlock them, then start the export again.');
      }
      throw error;
    }
    await keep(null); // used up, before anything can be spoken
    // Opening the audio document, unlocking the vault and writing session storage can all yield.
    // Check the original deadline and price right before dispatch. sendStart sends to the ready
    // document directly, so Cancel cannot land in another document-creation wait.
    checkStart();
    if (new Date(now()).toDateString() !== pricedOn) {
      const latest = priced(settings, texts, table);
      if (quoteTerms(latest) !== kept.terms) return revised(latest);
    }
    const reply = await sendStart({ cmd: 'export-start', exportId: kept.id, clips: kept.clips, receipt });
    // Only this explicit refusal guarantees that the player did no work. An unknown delivery
    // result must leave the quote consumed, even if the response was lost.
    if (reply?.code === 'busy' && !attempt.cancelled && now() < kept.expiresAt) await keep(kept);
    return reply;
  }

  async function handleExport(msg) {
    switch (msg.type) {
      case 'export-quote': {
        // Reading the page can take a while; only keeping the quote waits its turn.
        const settings = await getSettings();
        let clips;
        if (Object.hasOwn(msg, 'remainderOf')) {
          if (typeof msg.remainderOf !== 'string' || !msg.remainderOf || msg.remainderOf.length > 128) {
            throw exportError('no-remainder', 'The unfinished part of this export is unavailable.');
          }
          const reply = await toOffscreen({ cmd: 'export-remaining', exportId: msg.remainderOf }, { create: false });
          const remaining = reply?.remaining;
          if (remaining?.exportId !== msg.remainderOf || !Array.isArray(remaining.clips) || !remaining.clips.length) {
            throw exportError('no-remainder', 'The unfinished part of this export is unavailable.');
          }
          clips = remaining.clips.map(({ text, newBlock }, i) => ({ text, newBlock: i > 0 && !!newBlock }));
        } else {
          const sentences = (await sentencesFrom(msg))
            .filter((s) => typeof s?.text === 'string' && s.text.trim())
            .map((s) => ({ text: s.text, blockIndex: Number.isInteger(s.blockIndex) ? s.blockIndex : 0 }));
          clips = readingClips(sentences, chunkLimits(settings)).map(({ text, newBlock }) => ({ text, newBlock }));
        }
        const quote = priced(settings, clips.map((clip) => clip.text), await priceTable());
        return { quote: await serially(() => offer(quote, clips)) };
      }
      case 'export-start': {
        const id = msg.quoteId;
        if (typeof id !== 'string' || !id || pendingStarts.has(id)) {
          throw exportError('no-quote', 'An export needs an unused cost quote.');
        }
        const attempt = { cancelled: false };
        pendingStarts.set(id, attempt);
        try {
          return await serially(async () => {
            try {
              return await start(id, attempt);
            } catch (error) {
              if (error.code === 'quote-expired') await forget(id);
              throw error;
            }
          });
        } finally {
          pendingStarts.delete(id);
        }
      }
      case 'export-dismiss':
        if (pendingStarts.has(msg.quoteId)) pendingStarts.get(msg.quoteId).cancelled = true;
        return { dismissed: await serially(() => forget(msg.quoteId)) };
      case 'export-cancel': {
        for (const [id, attempt] of pendingStarts) {
          if (!msg.exportId || id === msg.exportId) {
            attempt.cancelled = true;
            serially(() => forget(id)).catch(() => {});
          }
        }
        return (await toOffscreen({ cmd: msg.type, exportId: msg.exportId }, { create: false })) ?? { unknown: true };
      }
      case 'export-status':
      case 'export-release':
        // Quote housekeeping doesn't hold up status or releasing a completed file.
        serially(current).catch(() => {});
        return (await toOffscreen({ cmd: msg.type, exportId: msg.exportId }, { create: false })) ?? { unknown: true };
    }
    return { error: 'Unknown export request.' };
  }

  /** Forgets the kept quote if it has expired: for the alarm, and the worker's start. */
  handleExport.expire = () => serially(current).then(() => {});
  return handleExport;
}
