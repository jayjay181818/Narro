// Offscreen document: synthesizes and plays audio. Driven by the background service worker.
import { synthesize, cacheKey, providerWordTimings, clipAlignment, cancelLocalSpeech, hideKey } from './engines.js';
import { previewText, previewKey, safeSampleUrl } from './previews.js';
import { failureReason } from './fallback.js';
import { recognizeKindle, cancelKindle } from './kindle-ocr.js';
import { recognizeOcrImage, cancelOcr } from './ocr-engine.js';
import { LEVEL_BANDS, bandLevels, quietestTime } from './levels.js';
import { errorCode, httpStatus } from './diagnostics.js';
import { synthesizeCounted, wavDurationMs, estimateMs, playedMilliseconds, newRecordId, usageModel } from './usage.js';
import { withinBudget, budgetSettings } from './spending.js';
import { estimateWordTimings, speechSpan } from './word-timing.js';
import { decodeToMono, workerEncoder, untilAborted, EXPORT_SAMPLE_RATE, EXPORT_KBPS } from './audio-export.js';
import { createExportRunner } from './export-runner.js';
import { exportDirectory, createExportFile, removeExportFile, clearExportFiles } from './export-file.js';

// Clips kept so going back (or reading on after a jump) replays them instead of synthesizing
// again: a few pages' worth, and at most CACHE_BYTES of audio (in-browser voices make WAV, about
// 3 MB a minute). The least recently played go first.
const CACHE_LIMIT = 80;
const CACHE_BYTES = 64 * 1024 * 1024;
// Seconds of audio (at the current speed) left when 'nearly-ended' is sent, so the reader can
// prepare what comes next (e.g. turn a Kindle page) while the sentence finishes.
const NEARLY_ENDED_LEAD = 1.5;
const cache = new Map(); // key -> Promise<Blob>, least recently used first
const sizes = new Map(); // key -> bytes, once the clip is ready
const durations = new Map(); // key -> seconds, once the clip is decoded
const keyOf = (settings, text) => `${cacheKey(settings)}|${text}`;

const audio = new Audio();
audio.preservesPitch = true;

// Chrome gives the media keys only to audio at least 5 s long, and a one-sentence clip is often
// shorter. A silent loop that plays and pauses with the speech keeps the keys with Tellry.
const keysHolder = new Audio(URL.createObjectURL(silence(10)));
keysHolder.loop = true;

function silence(seconds, sampleRate = 8000) {
  const length = seconds * sampleRate;
  const wav = new DataView(new ArrayBuffer(44 + length));
  const text = (offset, value) => [...value].forEach((c, i) => wav.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  wav.setUint32(4, 36 + length, true);
  text(8, 'WAVEfmt ');
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, sampleRate, true);
  wav.setUint32(28, sampleRate, true); // bytes per second
  wav.setUint16(32, 1, true); // bytes per frame
  wav.setUint16(34, 8, true); // bits per sample
  text(36, 'data');
  wav.setUint32(40, length, true);
  for (let i = 0; i < length; i++) wav.setUint8(44 + i, 128); // 8-bit silence
  return new Blob([wav], { type: 'audio/wav' });
}

// Chrome takes artwork only from http(s), data and blob URLs, not chrome-extension:// ones.
let artwork = null;
fetch('icons/icon-128.png')
  .then((response) => response.blob())
  .then((blob) => (artwork = URL.createObjectURL(blob)), () => {});

// What macOS's Now Playing (and other system media controls) show: the page being read, rather
// than this document's address and the silent loop's progress.
function showNowPlaying(title) {
  navigator.mediaSession.metadata = new MediaMetadata({
    title: title ? `Tellry: ${title}` : 'Tellry',
    artist: 'Tellry',
    artwork: artwork ? [{ src: artwork, sizes: '128x128', type: 'image/png' }] : [],
  });
}

function showPosition() {
  if (!Number.isFinite(audio.duration)) return;
  try {
    navigator.mediaSession.setPositionState({ duration: audio.duration, playbackRate: audio.playbackRate, position: Math.min(audio.currentTime, audio.duration) });
  } catch {}
}

let current = null; // { tabId, seq, url, ahead: keys of the clips that follow }
let rate = 1;
// Stop warming queued clips when a reading stops or its credentials change.
let prefetchGeneration = 0;

function emit(tabId, seq, event, extra = {}) {
  chrome.runtime.sendMessage({ target: 'background', type: 'tts-event', tabId, seq, event, ...extra });
}

// Media keys (and Chrome's media controls) act on this document's audio. Left to Chrome they'd
// pause it behind the reader's back, so hand them to the reading tab like its own buttons.
const MEDIA_ACTIONS = { play: 'toggle', pause: 'toggle', stop: 'stop', previoustrack: 'prev', nexttrack: 'next' };
for (const [key, action] of Object.entries(MEDIA_ACTIONS)) {
  navigator.mediaSession?.setActionHandler(key, () => {
    if (current) chrome.runtime.sendMessage({ type: 'remote-control', action });
  });
}

// The voice being read with, and a way to cancel everything synthesizing for it: stopping, or
// switching to another voice (a settings change, another tab taking over), cancels its requests,
// unanswered ones and those waiting to retry included, so none is paid for or retried after.
let session = newSession(null);

function newSession(voice) {
  return { voice, controller: new AbortController(), pending: new Set() };
}

function endSession() {
  const ended = session;
  session = newSession(null);
  ended.controller.abort();
  // Their clips are going: drop them now, so a new request for the same text starts afresh
  // instead of being handed the cancelled one.
  for (const key of ended.pending) forget(key);
}

/** The session for reading with `settings`: the current one, or a new one if the voice changed. */
function sessionFor(settings) {
  const voice = cacheKey(settings);
  if (session.voice !== voice) {
    endSession();
    session.voice = voice;
  }
  return session;
}

// --- Usage: each clip synthesized, reported to the service worker (see usage.js) -------------------
// This document can't reach chrome.storage, so records go by message. One that isn't answered is sent
// again a few times; the service worker applies each record id once.

const outbox = new Map(); // record id -> record, until the service worker has it
const REPORT_RETRIES = [1000, 4000, 15_000, 60_000];

function report(record) {
  outbox.set(record.id, record);
  deliver(record.id, 0);
}

function deliver(id, tries) {
  const record = outbox.get(id);
  if (!record) return;
  const retry = () => {
    if (tries >= REPORT_RETRIES.length) outbox.delete(id);
    else setTimeout(() => deliver(id, tries + 1), REPORT_RETRIES[tries]);
  };
  chrome.runtime.sendMessage({ target: 'background', type: 'usage-record', record }).then((answer) => {
    // Kept, kept before, or refused for good: either way, done.
    if (answer?.ok || answer?.duplicate || answer?.rejected) outbox.delete(id);
    else retry();
  }, retry);
}

// Each speak gets its own blob URL, even on a cache hit. A pause reports playback so far;
// ending or replacing that same clip reports only the part heard since its last pause.
function reportHeard(token) {
  if (!token?.ready || audio.currentSrc !== token.url) return;
  const playedMs = playedMilliseconds(audio.played);
  const heardMs = playedMs - token.reportedMs;
  if (heardMs <= 0) return;
  token.reportedMs = playedMs;
  report({ id: newRecordId(), kind: 'heard', engine: token.engine, model: token.model, startedAt: Date.now(), heardMs });
}

// The clip's length: from a WAV header when it has one, else from the decoded audio, else guessed
// from its characters.
async function clipMs(blob, chars) {
  try {
    const fromHeader = wavDurationMs(await blob.arrayBuffer());
    if (fromHeader !== null) return { ms: fromHeader, estimated: false };
  } catch {}
  try {
    const levels = await clipLevels(blob);
    return { ms: Math.round((levels.data.length / levels.bands / levels.fps) * 1000), estimated: false };
  } catch {
    return { ms: estimateMs(chars), estimated: true };
  }
}

// --- The monthly spending limit (see spending.js) ------------------------------------------------
// An unanswered check times out. withinBudget applies the chosen stop or warning policy.

const BUDGET_CHECK_TIMEOUT = 3000;

// `quiet`: a preview's check, which never takes the month's notice (the player shows it, and a
// settings page has no player), so the next reading still tells it.
function askBudget({ engine }, { quiet = false } = {}) {
  return Promise.race([
    chrome.runtime.sendMessage({ target: 'background', type: 'budget-check', engine, quiet }),
    new Promise((resolve) => setTimeout(() => resolve(null), BUDGET_CHECK_TIMEOUT)),
  ]);
}

// Shown on the player of the reading in progress, like the other status lines.
function tellBudget(text) {
  if (current) emit(current.tabId, current.seq, 'status', { status: text });
}

// The cache key leaves out whether word timings were asked for: a clip is the same audio either way,
// so one made without them plays (with estimated timings) rather than being bought again with them.
//
// A request that failed but may have been billed (error.mayHaveBeenBilled) is never sent again by
// itself: the failure stays in the cache, so a prefetch doesn't ask again and the next speak of
// that text gets the error rather than another request. Once a speak has reported it to the page
// it's forgotten (failureReported), so playing that text again on purpose asks afresh.
const unreportedFailures = new Set(); // keys
function getAudio(settings, text, onStatus, lang = 'en') {
  const key = keyOf(settings, text);
  let p = cache.get(key);
  if (p && unreportedFailures.has(key)) return p;
  if (p) {
    cache.delete(key); // move to the most recent end
  } else {
    const owner = sessionFor(settings);
    // Word timings come with the clip when the voice can send them (ElevenLabs), in its language.
    const speech = (voice, said, options) => synthesize(voice, said, { ...options, alignment: !!voice.highlightWords, lang });
    p = withinBudget(settings, () => synthesizeCounted(speech, settings, text, { onStatus, signal: owner.controller.signal, measure: clipMs, report }), {
      check: askBudget,
      onNotice: tellBudget,
    });
    owner.pending.add(key);
    p.finally(() => owner.pending.delete(key)).catch(() => {});
    p.then((blob) => {
      if (cache.get(key) !== p) return;
      sizes.set(key, blob.size);
      trimCache();
      reportBuffer();
      // Its length, for the buffer gauge; the levels are kept for when it plays.
      clipLevels(blob).then((levels) => {
        if (cache.get(key) !== p) return;
        durations.set(key, levels.data.length / levels.bands / levels.fps);
        reportBuffer();
      }, () => {});
    }, (error) => {
      if (cache.get(key) !== p) return;
      if (error?.mayHaveBeenBilled) unreportedFailures.add(key);
      else forget(key);
    });
  }
  cache.set(key, p);
  trimCache();
  return p;
}

function failureReported(key) {
  if (unreportedFailures.has(key)) forget(key);
}

function forget(key) {
  unreportedFailures.delete(key);
  cache.delete(key);
  sizes.delete(key);
  durations.delete(key);
}

// Tells the reader how much of what follows the playing clip is ready: clips in a row from the
// next one, and their seconds of speech.
function reportBuffer() {
  const token = current;
  if (!token?.ahead) return;
  let ready = 0;
  let seconds = 0;
  for (const key of token.ahead) {
    if (!sizes.has(key)) break;
    ready++;
    seconds += durations.get(key) || 0;
  }
  emit(token.tabId, token.seq, 'buffer', { ready, total: token.ahead.length, seconds });
}

function trimCache() {
  let bytes = 0;
  for (const size of sizes.values()) bytes += size;
  for (const key of cache.keys()) {
    if (cache.size <= CACHE_LIMIT && bytes <= CACHE_BYTES) break;
    if (cache.size === 1) break; // the clip just asked for stays, however large
    bytes -= sizes.get(key) || 0;
    forget(key);
  }
}

/** Index of the first of `texts` that is cached (or being synthesized), or -1. */
function firstCached(settings, texts) {
  return texts.findIndex((text) => cache.has(keyOf(settings, text)));
}

// The visualizer's levels for a clip: decoded and band-pass filtered offline, so the audio element
// plays as before. Kept per clip, since cached clips are played again (previous sentence, resume).
const levelCache = new WeakMap(); // Blob -> Promise<levels>
function clipLevels(blob) {
  let p = levelCache.get(blob);
  if (!p) {
    p = (async () => {
      const decoded = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await blob.arrayBuffer());
      const context = new OfflineAudioContext(LEVEL_BANDS.length, decoded.length, decoded.sampleRate);
      const source = context.createBufferSource();
      source.buffer = decoded;
      const merger = context.createChannelMerger(LEVEL_BANDS.length);
      LEVEL_BANDS.forEach((frequency, band) => {
        const filter = context.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = Math.min(frequency, decoded.sampleRate / 2 - 100);
        filter.Q.value = 1.2;
        source.connect(filter).connect(merger, 0, band);
      });
      merger.connect(context.destination);
      source.start();
      const rendered = await context.startRendering();
      return bandLevels(LEVEL_BANDS.map((_, band) => rendered.getChannelData(band)), rendered.sampleRate);
    })();
    p.catch(() => levelCache.delete(blob));
    levelCache.set(blob, p);
  }
  return p;
}

// When each word of a clip is spoken (see word-timing.js): what the voice service sent with it, or
// else an estimate spread over the part of the clip that holds speech.
// An estimate made for a clip that was asked for timings and came without them says why
// (`fallback: 'alignment-unavailable'`), as does one for a clip made before they were asked for
// ('not-requested'), so a page can tell those from a voice that never sends them.
// The estimate is kept per clip; the note is added per call, since the same clip can be played
// with word following off and then on.
const timingCache = new WeakMap(); // Blob -> Promise<estimated timings>
function clipWordTimings(blob, text, { lang = 'en', wanted = false } = {}) {
  const provided = providerWordTimings(blob);
  if (provided) return Promise.resolve(provided);
  let p = timingCache.get(blob);
  if (!p) {
    p = clipLevels(blob).then((levels) => {
      const duration = levels.data.length / levels.bands / levels.fps;
      return estimateWordTimings(text, duration, { lang, speech: speechSpan(levels) });
    });
    p.catch(() => timingCache.delete(blob));
    timingCache.set(blob, p);
  }
  const status = clipAlignment(blob);
  const fallback = status === 'unavailable' ? 'alignment-unavailable' : wanted && status === undefined ? 'not-requested' : null;
  return fallback ? p.then((timings) => ({ ...timings, fallback })) : p;
}

let activeFade = null; // { timer, resolve }

function cancelFade() {
  if (!activeFade) return;
  clearInterval(activeFade.timer);
  const { resolve } = activeFade;
  activeFade = null;
  audio.volume = 1;
  resolve({ faded: false, cancelled: true });
}

function fadePause(durationMs = 5000) {
  cancelFade();
  if (!current || audio.paused) {
    audio.volume = 1;
    return Promise.resolve({ faded: false });
  }
  const token = current;
  const ms = Math.max(200, Math.min(15_000, Number(durationMs) || 5000));
  const startVolume = Number.isFinite(audio.volume) ? audio.volume : 1;
  const startedAt = performance.now();
  return new Promise((resolve) => {
    const step = () => {
      if (current !== token || audio.paused) {
        cancelFade();
        return;
      }
      const progress = Math.min(1, (performance.now() - startedAt) / ms);
      audio.volume = Math.max(0, startVolume * (1 - progress));
      if (progress >= 1) {
        clearInterval(timer);
        activeFade = null;
        token.paused = true;
        token.fadedPause = true;
        token.startAttempt = null;
        audio.pause();
        keysHolder.pause();
        reportHeard(token);
        audio.volume = 1;
        resolve({ faded: true });
      }
    };
    const timer = setInterval(step, 50);
    activeFade = { timer, resolve };
  });
}

function stopAudio() {
  cancelFade();
  audio.volume = 1;
  audio.onended = null;
  audio.onerror = null;
  audio.ontimeupdate = null;
  audio.pause();
  keysHolder.pause();
  reportHeard(current);
  if (current?.url) URL.revokeObjectURL(current.url);
  current = null;
}

// A pause or a different clip can arrive while either native play() promise is pending.
// Only the latest start of the current clip can publish playback state.
async function startPlayback(clip) {
  const attempt = Symbol();
  clip.startAttempt = attempt;
  const active = () => current === clip && clip.startAttempt === attempt;
  try {
    // Start the silent loop first so Chrome holds the media keys for short clips.
    await keysHolder.play().catch(() => {});
    if (!active()) return;
    await audio.play();
    if (!active()) return;
    showNowPlaying(clip.title);
    showPosition();
    emit(clip.tabId, clip.seq, 'started');
  } catch {
    if (active()) playbackFailed(clip);
  }
}

function playbackFailed(clip) {
  if (current !== clip || clip.failed) return;
  clip.failed = true;
  emit(clip.tabId, clip.seq, 'error', { message: 'Audio playback failed.', code: 'playback' });
}

// `startAt` (0–1): start partway into the clip, at the pause nearest that point, when a jump lands
// on a sentence inside a cached clip.
async function speak({ tabId, seq, text, prefetch = [], settings, startAt = 0, title, lang = 'en' }) {
  stopAudio();
  stopPreview(); // reading starts: a preview playing gives way
  sessionFor(settings); // another voice than before: what was synthesizing for the old one stops
  current = {
    tabId, seq, title, ready: false, ahead: prefetch.map((t) => keyOf(settings, t)),
    engine: settings.engine, model: usageModel(settings.engine, settings[settings.engine]?.model), reportedMs: 0,
  };
  const token = current;
  rate = settings.rate;
  const generation = prefetchGeneration;
  // A server may echo the key in an error; the reading page never sees it.
  const onStatus = (status) => emit(tabId, seq, 'status', { status: hideKey(status, settings) });
  reportBuffer();
  // Not ready yet (starting, or synthesis fell behind): buffer before playing, below.
  const buffering = !sizes.has(keyOf(settings, text)) && prefetch.length > 0;
  if (buffering) onStatus('Buffering…');
  try {
    const blob = await getAudio(settings, text, onStatus, lang);
    if (current !== token) return; // superseded while synthesizing
    // Warm the cache for the next sentences, one at a time to stay under rate limits.
    (async () => {
      for (const t of prefetch) {
        if (current !== token || generation !== prefetchGeneration) return;
        await getAudio(settings, t, undefined, lang).catch(() => {});
      }
    })();
    // Wait for the clip after this one too, so playback doesn't stop again as soon as this ends.
    if (buffering) {
      await getAudio(settings, prefetch[0], undefined, lang).catch(() => {});
      if (current !== token) return;
    }
    token.url = URL.createObjectURL(blob);
    audio.src = token.url;
    // Usually ready before the clip starts; if not, the bars join in when it is.
    clipLevels(blob).then((levels) => current === token && emit(tabId, seq, 'levels', { levels }), () => {});
    // The whole clip's word timings at once: progress events come only a few times a second.
    const wantsWords = !!settings.highlightWords && settings.engine === 'elevenlabs';
    clipWordTimings(blob, text, { lang, wanted: wantsWords }).then((timings) => current === token && emit(tabId, seq, 'words', timings), () => {});
    audio.playbackRate = rate;
    audio.onended = () => {
      if (current !== token) return;
      reportHeard(token);
      emit(tabId, seq, 'ended');
    };
    audio.onerror = () => playbackFailed(token);
    audio.ontimeupdate = () => {
      if (current !== token || !Number.isFinite(audio.duration)) return;
      // Lets the reader move the highlight through a clip that holds several sentences.
      emit(tabId, seq, 'progress', { time: audio.currentTime, duration: audio.duration });
      showPosition();
      if (token.nearlyEnded) return;
      if ((audio.duration - audio.currentTime) / audio.playbackRate <= NEARLY_ENDED_LEAD) {
        token.nearlyEnded = true;
        emit(tabId, seq, 'nearly-ended');
      }
    };
    if (startAt > 0) {
      await new Promise((resolve) => {
        audio.addEventListener('loadedmetadata', resolve, { once: true });
        audio.addEventListener('error', resolve, { once: true });
      });
      const levels = await clipLevels(blob).catch(() => null);
      if (current !== token) return;
      const time = startAt * audio.duration;
      if (Number.isFinite(time)) audio.currentTime = levels ? quietestTime(levels, time) : time;
    }
    token.ready = true;
    if (!token.paused && !token.failed) void startPlayback(token);
  } catch (e) {
    if (current !== token) return;
    // Only Tellry's own facts about the error go with its message: its code, an HTTP status, a
    // time-out (see diagnostics.js). The player shows the message; a report never includes it.
    emit(tabId, seq, 'error', { message: hideKey(e.message, settings), detail: hideKey(e.detail, settings), code: errorCode(e), status: httpStatus(e.status), timedOut: e.timedOut === true,
      // `reason`: set when a backup voice could read on (fallback.js); the background decides.
      reason: failureReason({ code: errorCode(e), status: httpStatus(e.status), timedOut: e.timedOut === true, cancelled: e.cancelled === true },
        { engine: settings.engine, online: navigator.onLine, whenReached: budgetSettings(settings).whenReached }) });
    failureReported(keyOf(settings, text));
  }
}

// --- Voice previews (see previews.js) ---------------------------------------------------------------
// A preview plays on an element of its own, so the reading's clip and position are left alone. It
// doesn't play over a reading that's audible. Paid and unknown-cost previews are kept across
// restarts (made once, then free to hear again); free ones only while this document lives.

const previewAudio = new Audio();
const PREVIEW_CACHE = 'narro-previews-v1';
const PREVIEW_CACHE_LIMIT = 100;
const freePreviews = new Map(); // previewKey -> Blob, the most recent last
let preview = null; // { controller, url }

function stopPreview() {
  preview?.controller.abort();
  previewAudio.pause();
  previewAudio.removeAttribute('src');
  if (preview?.url) URL.revokeObjectURL(preview.url);
  preview = null;
}

async function cacheUrl(key) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return `https://narro-preview.invalid/${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function keptPreview(key) {
  const cache = await caches.open(PREVIEW_CACHE);
  const hit = await cache.match(await cacheUrl(key));
  return hit ? hit.blob() : null;
}

async function keepPreview(key, blob) {
  const cache = await caches.open(PREVIEW_CACHE);
  await cache.put(await cacheUrl(key), new Response(blob, { headers: { 'content-type': blob.type || 'audio/wav' } }));
  const keys = await cache.keys();
  for (const old of keys.slice(0, Math.max(0, keys.length - PREVIEW_CACHE_LIMIT))) await cache.delete(old);
}

// Resolves { ok, kept? } once the preview starts, or { error, code }: 'reading', 'cancelled',
// 'playback', a synthesis error's code, or with `keptOnly` (settings without a key), 'not-kept' when
// the preview hasn't been made before.
async function playPreview({ settings, sampleUrl, persist, keptOnly = false }) {
  if (current && !audio.paused) return { error: 'Reading is playing.', code: 'reading' };
  stopPreview();
  const mine = { controller: new AbortController() };
  preview = mine;
  const sample = safeSampleUrl(sampleUrl);
  let kept = false;
  if (sample) {
    previewAudio.src = sample;
  } else {
    const text = previewText(settings); // in the voice's language, for Kitten TTS 2
    const key = previewKey(settings, text);
    let blob = freePreviews.get(key) || (persist ? await keptPreview(key).catch(() => null) : null);
    kept = !!blob;
    if (!blob && keptOnly) {
      if (preview === mine) preview = null;
      return { code: 'not-kept' };
    }
    if (!blob) {
      try {
        // A preview a voice makes is speech like any other: counted, and held to the limit.
        blob = await withinBudget(settings, () => synthesizeCounted(synthesize, settings, text, { signal: mine.controller.signal, measure: clipMs, report }), {
          check: (voice) => askBudget(voice, { quiet: true }),
        });
      } catch (error) {
        if (preview === mine) preview = null;
        return { error: error.message, code: error.cancelled ? 'cancelled' : error.code, detail: error.detail };
      }
      if (persist) await keepPreview(key, blob).catch(() => {});
      else {
        freePreviews.delete(key);
        freePreviews.set(key, blob);
        while (freePreviews.size > 20) freePreviews.delete(freePreviews.keys().next().value);
      }
    }
    if (preview !== mine) return { error: 'Preview replaced.', code: 'cancelled' };
    mine.url = URL.createObjectURL(blob);
    previewAudio.src = mine.url;
  }
  try {
    await previewAudio.play();
  } catch (error) {
    if (preview === mine) stopPreview();
    return { error: `Couldn't play the preview (${error.message}).`, code: 'playback' };
  }
  return { ok: true, kept };
}

previewAudio.onended = () => {
  if (preview?.url) URL.revokeObjectURL(preview.url);
  preview = null;
  // To Tellry's pages, so a Preview button can show it has finished.
  chrome.runtime.sendMessage({ target: 'pages', type: 'preview-ended' }).catch(() => {});
};

// --- Exporting as MP3 (export-runner.js) --------------------------------------------------------
// One export at a time, written to a file in Tellry's private storage as it's made (export-file.js),
// so a long one never sits in memory. Before each clip the service worker is asked whether it may
// go ahead (export-authorize-clip, with the export's receipt). A clip in the player's cache is
// reused; any other is synthesized in one attempt for the export alone, outside the cache, so it
// doesn't push out the clips being read. Progress and the result go to Tellry's pages as messages;
// the result is a blob: URL for the file, kept until they release it (or for an hour), then deleted.
// An export that stops early keeps a playable file of the clips it finished, and, for the service
// worker only, the clips it didn't (export-remaining).

// What's in the export folder now is from before this document: its URLs are gone. Cleared before
// the first export writes.
const exportFolder = exportDirectory().then(async (folder) => {
  await clearExportFiles(folder);
  return folder;
});
exportFolder.catch(() => {});

function announce(message) {
  chrome.runtime.sendMessage({ target: 'export', ...message }).catch(() => {});
}

async function exportClip(receipt, text, signal) {
  async function permission(cacheOnly = false) {
    signal.throwIfAborted();
    const pendingUsage = cacheOnly ? [] : [...outbox.values()].filter((r) => r.kind !== 'heard');
    const pending = chrome.runtime.sendMessage({ type: 'export-authorize-clip', receipt, cacheOnly, pendingUsage });
    const answer = await untilAborted(pending, signal);
    signal.throwIfAborted();
    if (!answer?.speech) throw Object.assign(new Error('Export needs renewed authorisation.'), { code: answer?.code || 'unavailable' });
    return answer.speech;
  }
  if (cache.size) {
    const cachedSettings = await permission(true);
    const cached = cache.get(keyOf(cachedSettings, text));
    if (cached) {
      try {
        return await untilAborted(cached, signal);
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  const settings = await permission();
  try {
    return await synthesizeCounted((voice, passage, options) =>
      synthesize(voice, passage, { ...options, singleAttempt: true }), settings, text,
    { signal, measure: clipMs, report, waitForMeasurement: true });
  } catch (error) {
    throw Object.assign(new Error(hideKey(error.message, settings)), { code: error.code });
  }
}

const exportRunner = createExportRunner({
  folder: exportFolder,
  createSink: createExportFile,
  removeFile: removeExportFile,
  makeEncoder: () => workerEncoder(chrome.runtime.getURL('export-worker.js'), { sampleRate: EXPORT_SAMPLE_RATE, kbps: EXPORT_KBPS }),
  decode: (blob) => decodeToMono(blob, EXPORT_SAMPLE_RATE),
  getClip: ({ receipt }, text, signal) => exportClip(receipt, text, signal),
  announce,
  urls: { create: (file) => URL.createObjectURL(file), revoke: (url) => URL.revokeObjectURL(url) },
  sampleRate: EXPORT_SAMPLE_RATE,
});

// Only the service worker starts an export or reads what one left unfinished.
const fromServiceWorker = (sender) => sender.id === chrome.runtime.id && !sender.tab && (!sender.url || sender.url === chrome.runtime.getURL('background.js'));

// PDFs (pdf-extract.js): PDF.js loads only when a PDF is read. Each request can be cancelled by its id.
const pdfRequests = new Map(); // requestId -> AbortController
async function readPdf({ requestId, url, pages, by, lang }) {
  const controller = new AbortController();
  if (requestId) {
    pdfRequests.get(requestId)?.abort();
    pdfRequests.set(requestId, controller);
  }
  try {
    const pdf = await import(chrome.runtime.getURL('pdf-extract.js'));
    return await pdf.readPdf(url, { pages, by, lang, signal: controller.signal, base: chrome.runtime.getURL('pdf/') });
  } finally {
    if (pdfRequests.get(requestId) === controller) pdfRequests.delete(requestId);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;
  // Only the service worker drives this document: it checks who asked (a tab's content script, or
  // one of Tellry's pages) before it passes anything on. A content script could otherwise send these
  // itself, and have a PDF fetched with the user's cookies, or a server called with its own settings.
  if (!fromServiceWorker(sender)) return;
  switch (msg.cmd) {
    case 'preview':
      playPreview(msg).then(sendResponse, (error) => sendResponse({ error: error.message }));
      return true;
    case 'preview-stop':
      stopPreview();
      break;
    case 'pdf-read':
      readPdf(msg).then(sendResponse, (error) => sendResponse({ error: error.message, code: error.code }));
      return true;
    case 'pdf-cancel':
      pdfRequests.get(msg.requestId)?.abort();
      break;
    case 'export-start':
      if (!fromServiceWorker(sender)) return;
      sendResponse(exportRunner.start(msg));
      return;
    case 'export-cancel':
      exportRunner.cancel(msg.exportId);
      sendResponse({ cancelling: true });
      return;
    case 'export-status':
      sendResponse(exportRunner.status(msg.exportId));
      return;
    case 'export-remaining':
      // The text of the clips an export didn't finish, to quote the rest: the service worker's alone.
      if (!fromServiceWorker(sender)) return;
      sendResponse({ remaining: exportRunner.remaining(msg.exportId) });
      return;
    case 'export-release':
      // Answers once the URL is revoked and the file deleted.
      exportRunner.release(msg.exportId).then(sendResponse, () => sendResponse({ released: false }));
      return true;
    case 'kindle-cancel':
      cancelKindle(msg);
      break;
    case 'kindle-extract':
      recognizeKindle(msg).then(sendResponse, (error) => sendResponse({ error: error.message }));
      return true;
    case 'ocr-cancel':
      cancelOcr(msg);
      break;
    case 'ocr-image':
      recognizeOcrImage(msg).then(sendResponse, (error) => sendResponse({ error: error.message }));
      return true;
    case 'speak':
      speak(msg);
      break;
    case 'cached':
      sendResponse({ index: firstCached(msg.settings, msg.texts) });
      return;
    case 'prefetch': {
      // Warm the cache, one at a time, without interrupting what's playing.
      const generation = prefetchGeneration;
      (async () => {
        for (const text of msg.texts) {
          if (generation !== prefetchGeneration) return;
          await getAudio(msg.settings, text, undefined, msg.lang).catch(() => {});
        }
      })();
      break;
    }
    case 'drop-keys':
      prefetchGeneration++;
      // A Gemini voice someone made belongs to the account whose key made its audio
      // (gemini-voices.js): after a change of keys, no Gemini audio held here plays again.
      for (const key of [...cache.keys()]) if (key.startsWith('gemini|')) forget(key);
      for (const key of [...freePreviews.keys()]) if (key.startsWith('gemini|')) freePreviews.delete(key);
      break;
    case 'fade-pause':
      fadePause(msg.durationMs).then(sendResponse, () => sendResponse({ faded: false }));
      return true;
    case 'fade-cancel':
      cancelFade();
      audio.volume = 1;
      if (current && current.fadedPause) {
        current.fadedPause = false;
        if (current.paused) {
          current.paused = false;
          if (current.ready && !current.failed) void startPlayback(current);
        }
      }
      break;
    case 'pause':
      cancelFade();
      if (current) {
        current.paused = true;
        current.fadedPause = false;
        current.startAttempt = null;
      }
      audio.pause();
      keysHolder.pause();
      reportHeard(current);
      break;
    case 'resume':
      cancelFade();
      audio.volume = 1;
      // If the document was recreated (or the sentence is gone), the caller must re-speak.
      if (current && current.seq === msg.seq) {
        const c = current;
        c.fadedPause = false;
        if (c.paused) {
          c.paused = false;
          if (c.ready && !c.failed) void startPlayback(c);
        }
        sendResponse({ resumed: true });
      } else {
        sendResponse({ resumed: false });
      }
      return;
    case 'rate':
      rate = msg.rate;
      audio.playbackRate = rate;
      showPosition();
      break;
    case 'stop':
      prefetchGeneration++;
      stopAudio();
      // Speech still being made for the stopped reading isn't needed: once it's dropped, an
      // in-browser voice's worker can go idle and free its model.
      cancelLocalSpeech();
      endSession(); // and what was being made for the stopped reading, cloud voices too
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.setPositionState();
      break;
    case 'clear-cache':
      cache.clear();
      unreportedFailures.clear();
      break;
  }
  sendResponse({ ok: true });
});
