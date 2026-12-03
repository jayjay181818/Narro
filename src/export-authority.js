import { withinBudget } from './spending.js';
import { serverCost } from './local-profiles.js';
import { priceEntryInForce } from './cost.js';
import { contentId } from './export-quote.js';
import { ENGINES, speechFields } from './settings.js';
import { secrets, secretIdFor } from './secrets.js';

const failure = (code, message) => Object.assign(new Error(message), { code });

export async function exportCredentials(settings) {
  const id = secretIdFor(settings);
  if (!id) return settings;
  const { value, unlockId } = await secrets.use(id, { includeUnlockId: true });
  return { ...settings, unlockId, [settings.engine]: { ...settings[settings.engine], apiKey: value } };
}

// Only the offscreen document holds this receipt, for the lifetime of one accepted export.
// A job-specific digest binds it to the account without handing the renderer a reusable API key.
async function accountId(jobId, settings) {
  const key = settings[settings.engine]?.apiKey || '';
  if (!key) {
    if (ENGINES[settings.engine]?.kind === 'cloud') throw failure('no-key', 'The voice needs an API key.');
    return null;
  }
  const bytes = new TextEncoder().encode(JSON.stringify([jobId, settings.unlockId ?? null, key]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
}

export async function exportReceipt(settings, quote, jobId) {
  return {
    jobId, voice: contentId(settings, []), account: await accountId(jobId, settings),
    engine: quote.engine, model: quote.model, billing: quote.billing,
    rate: quote.per1kCharacters ?? quote.perMinute ?? null,
  };
}

// Check the time after asynchronous storage and key access. A price decrease is within the
// accepted terms. A newly known price, or losing a previously known rate, needs a fresh quote.
export async function authorizeClip(receipt, {
  getSettings, hydrate, priceTable, today = () => new Date(),
  forSynthesis = true, checkBudget, countUsage, pendingUsage = [],
}) {
  const settings = await getSettings();
  if (receipt.voice !== contentId(settings, []) || receipt.engine !== settings.engine) {
    throw failure('stale-quote', 'The voice or saved server changed during the export.');
  }
  if (settings.engine === 'localServer' && receipt.billing === 'none' && serverCost(settings) !== 'free') {
    throw failure('quote-changed', 'This server is no longer marked free. Get a new quote to continue.');
  }
  if (forSynthesis) {
    // Earlier clips may already be encoded while their usage writes are in transit. Under a
    // hard limit we need those writes acknowledged before admitting another provider request.
    await withinBudget(settings, () => {}, { check: async ({ engine }) => {
      for (const record of pendingUsage) {
        const saved = await countUsage(record);
        if (!saved?.ok && !saved?.duplicate) return null;
      }
      return checkBudget(engine, { quiet: true });
    } });
  }
  const table = await priceTable();
  let speech;
  try {
    speech = await hydrate(settings);
  } catch (e) {
    if (e.code === 'locked') throw failure('keys-locked', 'The API keys are locked.');
    throw e;
  }
  if (receipt.account !== await accountId(receipt.jobId, speech)) {
    throw failure('key-changed', 'The key for this voice changed during the export.');
  }
  const { price } = priceEntryInForce(table?.[receipt.engine]?.[receipt.model], today());
  const rate = receipt.engine === 'elevenlabs' ? price?.per1kCharacters
    : ['openai', 'gemini'].includes(receipt.engine) ? price?.perMinute : null;
  const current = Number.isFinite(rate) && rate > 0 ? rate : null;
  if (current !== receipt.rate && (current === null || receipt.rate === null || current > receipt.rate)) {
    throw failure('quote-changed', 'The price changed during the export. Get a new quote to continue.');
  }
  const { engine, modelIdleMinutes } = speech;
  return { engine, [engine]: { ...speechFields(speech), apiKey: speech[engine]?.apiKey }, modelIdleMinutes };
}
