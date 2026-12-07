// What exporting a text as audio would cost, worked out before anything is synthesized, and the
// check that an export goes ahead only on a quote someone accepted for that same text and voice.
import { priceInForce, priceEntryInForce } from './cost.js';
import { speechFields, isRealtimeModel } from './settings.js';
import { activeProfile, serverCost } from './local-profiles.js';

// Speech runs at about 150 words a minute, about 900 characters with spaces and punctuation. Voices
// differ, so the quote gives a range from 1,050 characters a minute (brisk) to 750 (slow).
export const CHARS_PER_MINUTE = 900;
const BRISK = 1050;
const SLOW = 750;
// An export holds at most this much text: about 37 hours of speech.
export const MAX_EXPORT_CHARS = 2_000_000;

const IN_BROWSER = new Set(['kokoro', 'supertonic', 'piper', 'kitten']);
const PER_MINUTE = new Set(['openai', 'gemini']); // priced per minute in models.json "cost"

/**
 * The characters a text-billed service (ElevenLabs) counts for `text`: one per Unicode code point,
 * so a character outside the Basic Multilingual Plane (most emoji) is one, not two. How ElevenLabs
 * counts these is not published; this is the one place to change if it counts otherwise.
 */
export function billedCharacters(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** The model an engine's settings use, for the quote. */
function modelOf(settings) {
  const fields = settings[settings.engine] || {};
  return fields.model || fields.voice || '';
}

/**
 * What an export would speak, as a fingerprint: the same text with the same voice has the same one,
 * and any change to either gives another. API keys aren't part of it. A quote carries it (contentId)
 * beside its own id, which is new for every quote (see export-flow.js).
 */
export function contentId(settings, texts) {
  // Two saved servers can share a URL, voice and model but bill different accounts.
  const profileId = settings.engine === 'localServer'
    ? (activeProfile(settings)?.id ?? settings.localServerProfiles?.[0]?.id ?? 'default')
    : null;
  const source = JSON.stringify([settings.engine, profileId, speechFields(settings), texts]);
  // Two 32-bit FNV-1a hashes over the text, with different offsets: 64 bits, as hex.
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 15);
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}-${source.length.toString(36)}`;
}

/**
 * The quote for speaking `texts` (the clips of an export, in order) with `settings`, from the price
 * table (models.json "cost"). Every figure is an estimate.
 *
 * { contentId, supported, code?, reason?, engine, model, characters, requests, minutes: { low, likely, high },
 *   billing, perMinute, per1kCharacters?, billedCharacters?, usd: { low, likely, high } | null,
 *   nextPrice, estimated: true }
 *
 * billing:
 * - 'per-minute' (OpenAI, Gemini): priced from the table's perMinute over the minutes range.
 * - 'per-character' (ElevenLabs bills the text sent): billedCharacters is counted from the exact
 *   clip texts that will be sent, and usd is that times the table's per1kCharacters / 1,000, the
 *   same for low, likely and high. A model without a rate in the table has usd null.
 * - 'none' (in-browser voices and explicitly free server endpoints): usd is 0.
 * - 'unknown' (OpenRouter's models and servers with no known rate): Tellry has no price for them, so usd is null,
 *   never 0.
 * These estimates assume every clip needs synthesis. Cached clips can lower the cost, and actual
 * spoken duration can differ from the reading speeds used here.
 */
export function quoteExport(settings, texts, costTable = {}, { today = new Date() } = {}) {
  const engine = settings?.engine;
  const list = Array.isArray(texts) ? texts.filter((t) => typeof t === 'string' && t.trim()) : [];
  const characters = list.reduce((sum, t) => sum + t.length, 0);
  const minutes = {
    low: round(characters / BRISK, 2),
    likely: round(characters / CHARS_PER_MINUTE, 2),
    high: round(characters / SLOW, 2),
  };
  const base = {
    contentId: contentId(settings, list), supported: true, engine, model: modelOf(settings || {}),
    characters, requests: list.length, minutes, billing: 'unknown', perMinute: null, usd: null, nextPrice: null, estimated: true,
  };
  // `code` is for the page to word; `reason` explains it to a developer.
  if (engine === 'system') return { ...base, supported: false, code: 'system-voice', reason: "System voices play through the computer's speech service, which hands Tellry no audio to save." };
  if (!list.length) return { ...base, supported: false, code: 'no-text', reason: 'There is no text to export.' };
  if (characters > MAX_EXPORT_CHARS) return { ...base, supported: false, code: 'too-long', reason: `More text than one export takes (${MAX_EXPORT_CHARS} characters).` };
  if (IN_BROWSER.has(engine) || (engine === 'localServer' && serverCost(settings) === 'free')) return { ...base, billing: 'none', usd: { low: 0, likely: 0, high: 0 } };
  if (engine === 'elevenlabs') {
    const billed = list.reduce((sum, t) => sum + billedCharacters(t), 0);
    const { price, next } = priceEntryInForce(costTable?.elevenlabs?.[base.model], today);
    const per1k = positive(price?.per1kCharacters);
    const quote = { ...base, billing: 'per-character', billedCharacters: billed, per1kCharacters: per1k ?? null, nextPrice: next ?? null };
    if (per1k === undefined) return quote;
    // Six places: a short text at $0.04 a thousand costs a fraction of a cent, which isn't free.
    const usd = round((billed * per1k) / 1000, 6);
    return { ...quote, usd: { low: usd, likely: usd, high: usd } };
  }
  if (PER_MINUTE.has(engine)) {
    const entry = costTable?.[engine]?.[base.model];
    const { perMinute, next } = entry ? priceInForce(entry, today) : {};
    if (positive(perMinute)) {
      // Price the actual text length before rounding anything for display. Even a one-character
      // clip on a paid voice has a positive estimate.
      const usd = { low: characters / BRISK * perMinute, likely: characters / CHARS_PER_MINUTE * perMinute, high: characters / SLOW * perMinute };
      return {
        ...base, billing: 'per-minute', perMinute, usd, nextPrice: next ?? null,
        realtime: engine === 'openai' && isRealtimeModel(base.model),
      };
    }
  }
  return base;
}

/**
 * What a quote commits to paying: whether it can be made, how it's billed, at what rate and for how
 * much. Two quotes with the same terms cost the same; the dates of later prices don't count until
 * they're in force.
 */
export function quoteTerms(quote) {
  const { supported, code = null, engine, model, billing, perMinute = null, per1kCharacters = null, usd = null, realtime = null } = quote || {};
  return JSON.stringify({ supported, code, engine, model, billing, perMinute, per1kCharacters, usd, realtime });
}

/**
 * Whether an export of `texts` with `settings` is what a quote with `quotedContentId` was for.
 * Throws when it isn't: no quote, or a quote for other text or another voice.
 */
export function checkQuote(settings, texts, quotedContentId) {
  if (typeof quotedContentId !== 'string' || !quotedContentId) throw Object.assign(new Error('An export needs an accepted cost quote first.'), { code: 'no-quote' });
  if (quotedContentId !== contentId(settings, texts.filter((t) => typeof t === 'string' && t.trim()))) {
    throw Object.assign(new Error('The text or the voice changed since the quote: get a new quote.'), { code: 'stale-quote' });
  }
}

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : undefined);

function round(value, places) {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}
