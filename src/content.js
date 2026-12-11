// Content script: builds the reading list, drives sentence-by-sentence playback,
// highlights the current sentence and shows the floating player.
import { buildSentences, extractBlocks, isCompleteSentence, sentenceAt, sentencesIn, sentencesOf } from './text.js';
import { automaticText } from './reading-scope.js';
import { chatSite } from './chat.js';
import { anchored, relocate } from './rebind.js';
import { readerBlocks } from './reader-doc.js';
import { getSettings, speechFields, GEMINI_VOICES, KITTEN_VOICES, KOKORO_VOICES, OPENAI_VOICES, SUPERTONIC_VOICES } from './settings.js';
import { createKindleReader, isKindleUrl, visualSentenceAt } from './kindle.js';
import { selectScreenRegion, findTargetImage, visibleImageRect, waitTwoFrames } from './ocr-overlay.js';
import { ocrResultToSentences } from './ocr-text.js';
import { docKey, docTitle, googleDocAt, readGoogleDoc, sameDoc } from './google-docs.js';
import { createDocsHighlighter } from './google-docs-highlight.js';
import { chunkBounds, chunkEnd, chunkLimits, chunkText, sentenceAtFraction, sentenceEndFraction, startsNewBlock } from './chunks.js';
import { pageKey, loadPosition, savePosition, clearPosition, findPosition } from './positions.js';
import { PAGE_SHORTCUTS } from './shortcuts.js';
import { charOffsets, paragraphIndexAt, paragraphStart, paragraphsOf, readingPosition } from './paragraphs.js';
import { buildTranscriptSentences, detectSource } from './transcript-store.js';
import {
  applySpeechRulesToChunk,
  applySpeechRulesToChunkMapped,
  locateInSpokenChunk,
  spokenSentenceAtFraction,
  spokenSentenceEndFraction,
} from './speech-rules.js';
import { siteHostOf, resolveSettingsForHost } from './site-prefs.js';
import { normalizeSleepTimer } from './sleep-timer.js';
import { browserFacts, classifyError, diagnosticFacts, diagnosticsText, httpStatus } from './diagnostics.js';
import { createPlayer } from './player.js';
import { fallbackPrefs, fallbackCard, fallbackQuestion } from './fallback.js';
import { locateInChunk, wordAt } from './word-timing.js';
import { sentenceIntact, wordRange } from './word-ranges.js';
import { displayOf, pageCss, paragraphFill, FORCED_COLOURS } from './reading-display.js';
import { createRuler, fadeColours } from './display-page.js';
import { keepInView, visibleBox } from './follow-scroll.js';
import { serverCost } from './local-profiles.js';
import MODELS from './models.json';

// Seconds of the second-to-last sentence left when a Kindle page is turned early (as in offscreen.js).
const EARLY_TURN_LEAD = 1.5;
// Clips synthesized ahead of the one playing (up to 16 sentences, usually a minute or more), so a
// slow or briefly lost connection doesn't stop the reading.
const PREFETCH_CHUNKS = 4;
// Clips of one sentence when starting or jumping. The second is ready long before the first ends,
// and the full clip after it is synthesized while that plays, so there's no wait between them.
const QUICK_START_CLIPS = 2;
// A Google Doc's text isn't on its page, so neither a selection nor a click on it says where to read.
const DOCS_PICK = 'Choose a paragraph on the bar below to start there.';
const DOCS_NO_SELECTION = "Tellry can't see what's selected in Google Docs. Press Play to hear the whole document, or start from a paragraph on the player's bar.";

if (!window.__aiReader) {
  window.__aiReader = true;
  main();
}

function main() {
  const state = {
    sentences: [],
    idx: 0,
    seq: 0,
    chunk: null, // { start, end }: sentences in the clip being spoken
    endedSeq: 0, // the last clip heard to the end: Play after a pause there reads on from the next one
    status: 'idle', // idle | loading | playing | paused
    rate: 1,
    settings: null,
    picking: false, // choosing a start sentence with the mouse
    preparing: false,
    sourceInfo: '',
    quick: 0, // one-sentence clips still to come after a start or jump
    selectionOnly: false, // reading just the selected text, not the page
    error: null, // { category, status } of the problem the player shows, for its report
    disconnected: false, // Tellry was updated or reloaded: this player can only close
    fallback: null, // { engine, options, notice, sticky }: a backup voice reading on (background.js)
    decision: null, // { ask, card }: a question about a backup that may cost money, waiting for the reader
    toMain: false, // the next clip goes back to the main voice (fallback.js fallbackPrefs goBack)
    words: null, // the clip's word timings (word-timing.js): { source, words }
    word: null, // the word a system voice last said it started: { start, end } in the clip's text
    // Where the reading list came from, to read it again when the page redraws it (rebind.js):
    // { selection, root (a selection's), site (chat.js), chat (its messages were found), options }.
    scope: null,
    stale: false, // the text being read changed on the page, or left it: reading paused, and starts again from the page
    heldBack: [], // a chat's last sentence left out as maybe still being written (text.js sentencesOf dropped)
    ocrMode: false, // reading offline OCR text from a screen region or image (no DOM Ranges)
    ocrBlocks: [], // recognised paragraphs, available to open in reader view
    sleepTimer: null, // active sleep timer (sleep-timer.js), mirrored from background.js
    transcriptPublished: false, // whether current sentence list was published to session transcript
    transcriptTruncated: false,
  };
  const isIncognito = () => !!chrome.extension?.inIncognitoContext;
  const pageHost = siteHostOf(location.href);
  const forThisPage = (raw) => (pageHost && raw ? resolveSettingsForHost(raw, pageHost) : raw);
  const spokenChunk = (sentences, start, end) => applySpeechRulesToChunk(sentences, start, end, state.settings?.speechRules);
  const spokenChunkMapped = (sentences, start, end) => applySpeechRulesToChunkMapped(sentences, start, end, state.settings?.speechRules);
  function syncSleepTimer() {
    send({ type: 'sleep-timer-status' }).then((res) => {
      if (res?.ok) {
        state.sleepTimer = normalizeSleepTimer(res.timer);
        ui.render();
      }
    }).catch(() => {});
  }
  // The reading list as paragraphs (paragraphs.js), worked out again only when the list changes.
  let layoutCache = { sentences: null, paragraphs: [], offsets: [0] };
  function layout() {
    if (layoutCache.sentences !== state.sentences) {
      layoutCache = { sentences: state.sentences, paragraphs: paragraphsOf(state.sentences), offsets: charOffsets(state.sentences) };
    }
    return layoutCache;
  }
  let preparation;
  // The user turned the page (or resized the window) themselves. The reader's own page turn is
  // handled by nextKindlePage(), which clears this monitor before pressing Next.
  const kindle = isKindleUrl(location.href) ? createKindleReader(() => {
    cancelPick();
    const reading = state.status === 'playing' || state.status === 'loading' || state.preparing || newPageTimer !== null;
    stop({ report: false }); // carrying on with the new page isn't a stop for the badge or popup
    if (reading) readNewPage();
    else {
      ui.setInfo('Kindle page changed — press Play to read it.'); // paused: stay quiet
      reportStatus();
    }
  }) : null;
  // A document in Google Docs' editor, which draws it on a canvas: its text comes from Docs' own
  // download of it (google-docs.js), not from the page, which holds only Docs' menus and outline.
  // In-editor sentence highlighting aligns spoken sentences onto visible pages (google-docs-highlight.js).
  const docs = !kindle && !!googleDocAt(location.href);
  // Whether this page's own text has DOM Ranges (not Kindle, not Google Docs).
  const pageRanged = !kindle && !docs;
  // The sentences currently being read have DOM Ranges (false for Kindle, Google Docs, or OCR text).
  const isRanged = () => pageRanged && !state.ocrMode;
  // The Google Doc (and its tab) the reading list came from (google-docs.js googleDocAt).
  let docsRead = null;
  // Active screen-region drag overlay controller, and last right-clicked image for "Read text in image".
  let overlayController = null;
  let lastContextImage = null;
  let lastOcrRetry = null;
  document.addEventListener('contextmenu', (e) => {
    const img = e.composedPath?.().find((node) => node?.tagName === 'IMG') || e.target?.closest?.('img') || null;
    lastContextImage = img;
  }, true);

  // Starts reading the page now showing, after a short pause so rapid page flips settle on the
  // last one. Resumes at the remembered sentence if it's the same page (e.g. after a resize).
  let newPageTimer = null;
  let newPageRetries = 0;
  function readNewPage() {
    clearTimeout(newPageTimer);
    ui.show();
    ui.setInfo(docs ? 'Reading the tab open now…' : 'Reading the new page…');
    newPageTimer = setTimeout(() => {
      newPageTimer = null;
      start();
    }, 400);
    reportStatus();
  }

  // --- Highlighting -----------------------------------------------------------------------------

  // How the marks look (settings.display, see reading-display.js): the defaults until the settings
  // are read, then whatever they say, followed as they change. Same-origin iframe documents that
  // hold sentences receive their own <style> and CSS.highlights registrations, cleaned up together.
  const style = document.createElement('style');
  const docStyles = new Map([[document, style]]); // Document -> HTMLStyleElement
  let currentCss = '';
  let display = displayOf();
  let showWords = false; // settings.highlightWords: the word being spoken is marked too
  // The other sentences, faded (display.dim): grouped by (document, colours), one highlight
  // 'ai-reader-dim-N' a group on that document; the sentence being read is taken out of its group.
  let fade = null; // { sentences, groups: [{ doc, hl }], groupOf: [group by sentence], colours, shown }
  let ruler = null; // the reading ruler (display.ruler; display-page.js), made when first shown
  // A contrast theme: Chrome paints every highlight in the system's colours, so the paragraph's
  // tint and the fading would look just like the sentence. They're left out while one is on.
  const forcedColours = globalThis.matchMedia?.(FORCED_COLOURS);

  const highlightsFor = (doc) => (doc === document ? globalThis.CSS?.highlights : doc?.defaultView?.CSS?.highlights) ?? null;
  const highlightCtorFor = (doc) => (doc === document ? globalThis.Highlight : doc?.defaultView?.Highlight) ?? globalThis.Highlight;

  function ensureDocStyle(doc) {
    if (!doc) return;
    if (docStyles.has(doc)) return;
    try {
      const target = doc.head || doc.documentElement;
      if (!target) return;
      const el = doc.createElement('style');
      el.textContent = currentCss;
      target.append(el);
      docStyles.set(doc, el);
    } catch {}
  }

  function setDocHighlight(doc, name, highlightObj) {
    const targetDoc = doc || document;
    for (const [tracked] of docStyles) {
      if (tracked !== targetDoc) highlightsFor(tracked)?.delete(name);
    }
    const registry = highlightsFor(targetDoc);
    if (!registry) return false;
    ensureDocStyle(targetDoc);
    registry.set(name, highlightObj);
    return true;
  }

  function deleteAllHighlights(name) {
    for (const [tracked] of [...docStyles]) {
      if (tracked !== document && !tracked.defaultView) {
        docStyles.delete(tracked);
        continue;
      }
      highlightsFor(tracked)?.delete(name);
    }
  }

  function hasAnyHighlight(name) {
    for (const [tracked] of docStyles) {
      if (highlightsFor(tracked)?.has(name)) return true;
    }
    return false;
  }

  const reading = () => isRanged() && hasAnyHighlight('ai-reader-sentence');

  let docsHighlighter = null;
  function writeCss() {
    const css = pageCss(display, { fade: fade?.colours, words: showWords });
    if (css === currentCss && style.textContent === css) return;
    currentCss = css;
    for (const [tracked, el] of [...docStyles]) {
      if (tracked !== document && !tracked.defaultView) {
        docStyles.delete(tracked);
        continue;
      }
      if (el.textContent !== css) el.textContent = css;
    }
  }

  function applyDisplay(settings) {
    const before = display;
    display = displayOf(settings?.display);
    ui.setAccent(display.accent); // the player in Tellry's theme colour
    const words = !!settings?.highlightWords && isRanged();
    if (!display.dim || before.dim !== display.dim) clearFade();
    if (!display.ruler) ruler?.hide();
    ruler?.style(display);
    if (showWords !== words) {
      showWords = words;
      if (words) {
        // The word being spoken now (or where it was paused), at once.
        shownWord = -1;
        followWords(clockNow());
        if (state.word) systemWord(state.word.start, state.word.end);
        runWordClock();
      } else clearWord();
    }
    writeCss();
    docsHighlighter?.refreshStyle();
    // Mid-reading: the sentence being read gets the new marks now, not at the next one.
    if (reading()) markRest(state.idx);
  }
  writeCss();
  document.head.append(style);
  getSettings().then(applyDisplay, () => {});

  const MAX_FADE_GROUPS = 6; // sentences in yet other colours aren't faded

  function buildFade() {
    clearFade();
    const groups = [];
    const colours = [];
    const groupOf = [];
    const colorKeys = new Map();
    const docGroups = new Map(); // `${docId}|${colorIdx}` -> groupIndex
    const docIds = new WeakMap();
    let nextDocId = 0;
    const byBlock = new Map();
    state.sentences.forEach((s, i) => {
      // A sentence the page has since drawn again (rebind.js) is left as it is: its Range may now
      // cover other text.
      if (!s?.range || !s.el || !anchored(s)) return;
      const doc = s.range.startContainer?.ownerDocument ?? document;
      const registry = highlightsFor(doc);
      const Ctor = highlightCtorFor(doc);
      if (!registry || !Ctor) return;
      if (!byBlock.has(s.el)) byBlock.set(s.el, fadeColours(s.el));
      const found = byBlock.get(s.el);
      if (!found) return;
      const colorKey = `${found.text}|${found.background}`;
      if (!colorKeys.has(colorKey)) {
        if (colours.length >= MAX_FADE_GROUPS) return;
        colorKeys.set(colorKey, colours.length);
        colours.push(found);
      }
      const colorIdx = colorKeys.get(colorKey);
      if (!docIds.has(doc)) docIds.set(doc, ++nextDocId);
      const dgKey = `${docIds.get(doc)}|${colorIdx}`;
      if (!docGroups.has(dgKey)) {
        docGroups.set(dgKey, groups.length);
        groups.push({ doc, colorIdx, hl: new Ctor() });
      }
      const gIdx = docGroups.get(dgKey);
      groupOf[i] = gIdx;
      groups[gIdx].hl.add(s.range);
    });
    for (const { doc, colorIdx, hl } of groups) {
      ensureDocStyle(doc);
      highlightsFor(doc)?.set(`ai-reader-dim-${colorIdx}`, hl);
    }
    fade = { sentences: state.sentences, groups, groupOf, colours, shown: -1 };
    writeCss();
  }

  function clearFade() {
    if (!fade) return;
    for (const { doc, colorIdx } of fade.groups) {
      highlightsFor(doc)?.delete(`ai-reader-dim-${colorIdx}`);
    }
    fade = null;
    writeCss();
  }

  // Everything but sentence `i` faded, if chosen.
  function fadeAllBut(i) {
    if (!display.dim || forcedColours?.matches) return clearFade();
    if (fade?.sentences !== state.sentences) buildFade();
    const { groups, groupOf } = fade;
    const prevRange = fade.shown >= 0 && fade.shown !== i ? state.sentences[fade.shown]?.range : null;
    if (prevRange && groupOf[fade.shown] !== undefined) groups[groupOf[fade.shown]]?.hl.add(prevRange);
    const nextRange = state.sentences[i]?.range;
    if (nextRange && groupOf[i] !== undefined) groups[groupOf[i]]?.hl.delete(nextRange);
    fade.shown = i;
  }

  // The marks around sentence `i` besides its own: the paragraph, the fading, the ruler.
  function markRest(i) {
    const s = state.sentences[i];
    if (!s) return;
    if (!anchored(s)) {
      // Not where it was on the page (rebind.js): no marks until it's found again.
      deleteAllHighlights('ai-reader-block');
      ruler?.hide();
      return;
    }
    markBlock(s);
    fadeAllBut(i);
    if (!display.ruler) return;
    ruler ??= createRuler();
    ruler.style(display);
    ruler.follow(shownWordRange ?? s.range, s.el);
  }

  function markBlock(s) {
    if (!s || forcedColours?.matches || !paragraphFill(display)) {
      deleteAllHighlights('ai-reader-block');
      return;
    }
    try {
      const doc = s.el.ownerDocument ?? document;
      const Ctor = highlightCtorFor(doc);
      const block = doc.createRange();
      block.selectNodeContents(s.el);
      setDocHighlight(doc, 'ai-reader-block', new Ctor(block));
    } catch {
      deleteAllHighlights('ai-reader-block');
    }
  }

  // `scroll`: follow the sentence if it's out of view (settings.autoScroll); not when only its marks
  // are put back after the page drew it again. `gentle`: reading starts or jumps here, where the
  // reader may be looking: if it can be seen, nothing moves (follow-scroll.js).
  docsHighlighter = docs
    ? createDocsHighlighter({
      send: (msg) => send(msg),
      getDisplay: () => display,
      autoScroll: () => !!state.settings?.autoScroll,
      reducedMotion: () => reducedMotion(),
    })
    : null;

  function highlight(i, { scroll = true, gentle = false } = {}) {
    const s = state.sentences[i];
    if (kindle && !state.ocrMode) return kindle.highlight(upcoming ? null : s);
    if (docs && !state.ocrMode) {
      docsHighlighter?.highlight(i, state.sentences, { scroll });
      return;
    }
    if (!isRanged() || !s) return;
    const rangeDoc = s.range?.startContainer?.ownerDocument ?? document;
    if (!highlightsFor(rangeDoc)) return;
    if (!anchored(s)) {
      // Its Range may now cover other text: no marks rather than wrong ones (see checkMarks).
      deleteAllHighlights('ai-reader-sentence');
      clearWord();
      markRest(i);
      scheduleCheck();
      return;
    }
    try {
      const Ctor = highlightCtorFor(rangeDoc);
      const sentenceHl = new Ctor(s.range);
      sentenceHl.priority = 1;
      setDocHighlight(rangeDoc, 'ai-reader-sentence', sentenceHl);
    } catch {
      deleteAllHighlights('ai-reader-sentence');
      return;
    }
    // A word shown in the sentence before isn't the ruler's line any more.
    if (shownWordRange) {
      try {
        if (s.range.comparePoint?.(shownWordRange.startContainer, shownWordRange.startOffset) !== 0) shownWordRange = null;
      } catch {
        shownWordRange = null; // different document or shadow tree
      }
    }
    markRest(i);
    if (scroll && state.settings?.autoScroll) keepInView(s.range, s.el, {
      gentle, reduced: reducedMotion(),
      stillReading: () => state.settings?.autoScroll && state.sentences[state.idx] === s && hasAnyHighlight('ai-reader-sentence'),
    });
  }

  forcedColours?.addEventListener?.('change', () => {
    if (reading()) markRest(state.idx);
  });
  // A page (Tellry's reader view among them) that follows the system's light or dark colours changes
  // its own with it: the faded sentences are mixed again from the new ones.
  globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => {
    if (!fade) return;
    clearFade();
    if (reading()) markRest(state.idx);
  });

  function clearHighlight() {
    kindle?.clear();
    docsHighlighter?.clear();
    deleteAllHighlights('ai-reader-sentence');
    deleteAllHighlights('ai-reader-block');
    clearFade();
    ruler?.hide();
    clearWord();
  }

  // --- Word highlighting ---
  // With settings.highlightWords, the word being spoken is set as the 'ai-reader-word' highlight.
  // A clip's word timings come once ('words' events, word-timing.js) in media seconds; a clock
  // runs at the playback rate between the clip's progress reports, which come only a few times a
  // second. A system voice reports each word as it starts instead ('word' events).

  // Seconds into the clip at performance.now() `at` (null: held). Not `anchored` until the clip's
  // first progress report: a clip can start partway in, after a jump into a cached one.
  const clock = { time: 0, at: null, anchored: false };
  let wordFrame = 0;
  let shownWord = -1; // the index in state.words.words of the word shown
  let shownWordRange = null; // its Range on the page, for the ruler

  function clockNow(now = performance.now()) {
    return clock.time + (clock.at === null ? 0 : ((now - clock.at) / 1000) * (state.rate || 1));
  }

  function setClock(time) {
    clock.time = time;
    clock.at = state.status === 'playing' ? performance.now() : null;
    clock.anchored = true;
  }

  function resetClock() {
    Object.assign(clock, { time: 0, at: null, anchored: false });
  }

  function holdClock() {
    if (clock.at !== null) [clock.time, clock.at] = [clockNow(), null];
  }

  function clearWord() {
    cancelAnimationFrame(wordFrame);
    wordFrame = 0;
    shownWord = -1;
    shownWordRange = null;
    deleteAllHighlights('ai-reader-word');
  }

  // Characters start..end of the clip's spoken text, mapped back to original page offsets and
  // marked on the page; the sentence holding them is returned (-1 if none).
  function showWord(start, end) {
    const { chunk } = state;
    if (!chunk || !showWords) return -1;
    const mapped = chunk.map ? locateInSpokenChunk(chunk.map, start, end) : null;
    const at = mapped
      ? { sentence: mapped.sentence, start: mapped.start, end: mapped.end }
      : (() => {
        const hit = locateInChunk(state.sentences, chunk.start, chunk.end, start);
        if (!hit) return null;
        const len = state.sentences[hit.sentence]?.text?.length ?? 0;
        return { sentence: hit.sentence, start: hit.offset, end: Math.min(len, hit.offset + end - start) };
      })();
    if (!at) return -1;
    const sentence = state.sentences[at.sentence];
    const rangeDoc = sentence?.range?.startContainer?.ownerDocument ?? document;
    if (!highlightsFor(rangeDoc)) return -1;
    const range = anchored(sentence) && at.end > at.start ? wordRange(sentence, at.start, at.end) : null;
    shownWordRange = range;
    if (range) {
      try {
        const Ctor = highlightCtorFor(rangeDoc);
        const word = new Ctor(range);
        word.priority = 2;
        setDocHighlight(rangeDoc, 'ai-reader-word', word);
      } catch {
        deleteAllHighlights('ai-reader-word');
        shownWordRange = null;
        return at.sentence;
      }
      // The ruler moves down line by line with the words.
      if (display.ruler && ruler) ruler.follow(range, sentence.el);
      // So does the view, through a sentence too tall to be seen whole, unless the reader just
      // scrolled away themselves, or the marks are only being put back (remark).
      if (state.settings?.autoScroll && !quietMarks && performance.now() - userScrolledAt > USER_SCROLL_MS) {
        keepInView(range, sentence.el, { sentence: sentence.range, reduced: reducedMotion() });
      }
    } else {
      deleteAllHighlights('ai-reader-word');
    }
    return at.sentence;
  }

  // A word of a clip's timings as word-timing.js gives it: anything else is left out.
  const isTimedWord = (w) => !!w && Number.isInteger(w.start) && Number.isInteger(w.end) && w.end > w.start && Number.isFinite(w.time);

  // Whether the clip's own timings say where the voice is (not a system voice's live words).
  const timedWords = () => showWords && state.chunk && state.words?.words.length > 0;

  // The word (and sentence) at `time` into the clip, from its timings.
  function followWords(time) {
    if (!timedWords() || !clock.anchored) return;
    const index = wordAt(state.words.words, time);
    if (index < 0 || index === shownWord) return;
    shownWord = index;
    const word = state.words.words[index];
    const sentence = showWord(word.start, word.end);
    if (sentence >= 0 && sentence !== state.idx) moveTo(sentence);
  }

  function runWordClock() {
    if (wordFrame || state.status !== 'playing' || !timedWords()) return;
    const tick = () => {
      wordFrame = 0;
      if (state.status !== 'playing' || !timedWords()) return;
      followWords(clockNow());
      wordFrame = requestAnimationFrame(tick);
    };
    wordFrame = requestAnimationFrame(tick);
  }

  // A system voice's word: characters start..end of the clip's text are being spoken.
  function systemWord(start, end) {
    if (!showWords || !Number.isInteger(start) || !Number.isInteger(end) || end <= start) return;
    const sentence = showWord(start, end);
    if (sentence >= 0 && sentence !== state.idx) moveTo(sentence);
  }

  // Absent in test DOMs.
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  // The reader scrolling the page themselves: the view doesn't follow the words for a moment then.
  const USER_SCROLL_MS = 3000;
  let userScrolledAt = -Infinity;
  let quietMarks = false; // marks put back where the page drew them again: the view stays put
  const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
  const userScrolled = () => { userScrolledAt = performance.now(); };
  addEventListener('wheel', userScrolled, { capture: true, passive: true });
  addEventListener('touchmove', userScrolled, { capture: true, passive: true });
  addEventListener('keydown', (e) => {
    if (SCROLL_KEYS.has(e.key) && !isEditable(e.composedPath?.()[0] ?? e.target)) userScrolled();
  }, { capture: true, passive: true });

  // --- Reading list -----------------------------------------------------------------------------

  const pageLang = () => document.documentElement.lang || navigator.language || 'en';
  // The language words are found in for word timings: Kindle and offline OCR read English.
  const readingLang = () => (kindle || state.ocrMode ? 'en' : pageLang());

  // The page's own text (reading-scope.js: a chat's messages, or the article), as the reading list.
  // On a chat, only the end of its last message is checked for a sentence still being written.
  function build() {
    const scope = automaticText(document, location);
    const dropped = [];
    state.sentences = sentencesOf(scope.blocks, {
      lang: pageLang(), skipIncompleteLast: state.settings.skipIncompleteLast, lastBlockOnly: scope.chat, dropped, ...scope.options,
    });
    state.scope = { selection: false, root: null, site: scope.site, chat: scope.chat, options: scope.options };
    state.heldBack = dropped.map((s) => s.text);
    pageChanged = false;
  }

  // Just the selected text. Its sentences come from the part of the page around it rather than the
  // main article, so text in a sidebar or a post can be read too; a sentence it only partly covers
  // is cut to the selection. A last sentence without a full stop is kept: it was chosen. Text in a
  // text box is read if selected, but not visually hidden text, which can't be seen to be.
  function buildSelection(selection) {
    let root = selection.commonAncestorContainer;
    if (root.nodeType !== Node.ELEMENT_NODE) root = root.parentElement;
    root = root?.closest('p, blockquote, li, dd, td, th, div, article, section, main') || document.body;
    const options = { skipClipped: true };
    state.sentences = sentencesIn(buildSentences(root, { lang: pageLang(), skipIncompleteLast: false, ...options }), selection);
    state.scope = { selection: true, root, site: chatSite(location), chat: false, options };
    state.heldBack = [];
  }

  // The selected text on the page, as a Range, or null.
  function selectedRange() {
    const sel = getSelection();
    return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : null;
  }

  // Where reading starts on its own: the first sentence that can be seen (in the pane its text
  // scrolls in, on a chat), preferring one whose first line is in view to one cut off at the top.
  function firstVisibleSentence() {
    if (!isRanged()) return 0; // a Google Doc or OCR text: where its text is on the page can't be seen

    const panes = new Map();
    const boxes = new Map();
    let partly = -1;
    for (let i = 0; i < state.sentences.length; i++) {
      const s = state.sentences[i];
      const r = s.range.getBoundingClientRect();
      if (!(r.width > 0)) continue;
      if (!boxes.has(s.el)) boxes.set(s.el, visibleBox(s.el, panes));
      const box = boxes.get(s.el);
      if (r.bottom <= box.top || r.top >= box.bottom) continue;
      if (r.top >= box.top - 2) return i;
      if (partly < 0) partly = i;
    }
    return Math.max(partly, 0);
  }

  function selectionStart() {
    if (!isRanged()) return -1;
    const sel = getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return -1;
    const r = sel.getRangeAt(0);
    return sentenceAt(state.sentences, r.startContainer, r.startOffset);
  }

  // --- Playback ---------------------------------------------------------------------------------

  // After the extension is updated or reloaded (Chrome does this while it's idle), this script can
  // no longer reach it: sendMessage would throw, leaving the player stuck.
  const connected = () => !!chrome.runtime?.id;
  function send(msg) {
    if (!connected()) return Promise.resolve({ error: 'Tellry was updated or reloaded.', code: 'disconnected' });
    return chrome.runtime.sendMessage(msg).catch((e) => ({ error: e.message, code: connected() ? undefined : 'disconnected' }));
  }

  // Stops this player for good and says how to carry on: the toolbar button or a shortcut starts
  // the updated Tellry, which replaces it. Only closing it is left.
  function disconnected() {
    state.disconnected = true;
    fail('Tellry was updated. Start reading again from its toolbar button.', { code: 'disconnected' });
  }

  // --- Where reading left off on this page ---
  // A Google Doc's by the document and its tab, whichever of its addresses (/edit, /view…) it's open at.
  // Pasted and local Reader view files expose a content-derived data-narro-doc-key on extension pages.
  const positionKey = () => {
    if (docsRead) return docKey(docsRead);
    const docKeyAttr = document.documentElement?.dataset?.narroDocKey;
    if (docKeyAttr && location.protocol === 'chrome-extension:') return docKeyAttr;
    return pageKey(location, kindle ? new URL(location.href).searchParams.get('asin') : null);
  };

  function rememberPosition() {
    // Never persist incognito reading history/positions to chrome.storage.local.
    // On Kindle the page may already have turned under the old page's last sentence; the new
    // page's first sentence is saved when it starts.
    if (isIncognito() || !state.sentences[state.idx] || (kindle && upcoming) || state.selectionOnly || state.ocrMode) return;
    savePosition(chrome.storage.local, positionKey(), state.sentences, state.idx, {
      title: transcriptTitle(),
      url: location.href,
      sentenceIndex: state.idx,
      sentenceCount: state.sentences.length,
    }).catch(() => {});
  }

  function forgetPosition() {
    clearPosition(chrome.storage.local, positionKey()).catch(() => {});
  }

  const BLOCK_PAUSE_MS = 250; // silence between blocks of text

  // The voice reading: a backup's once one has taken over (its engine and speech settings, no key).
  const readingSettings = () => (state.fallback && state.settings
    ? { ...state.settings, engine: state.fallback.engine, [state.fallback.engine]: state.fallback.options }
    : state.settings);
  // System voices don't report playback progress, so they get one sentence per request.
  const singleSentence = () => readingSettings()?.engine === 'system';
  const limits = () => chunkLimits(readingSettings());

  // The next `count` chunks starting at sentence `from`, as text; the first `quick` are one sentence.
  function chunksFrom(sentences, from, count, quick = 0) {
    const texts = [];
    for (let start = from; texts.length < count && start < sentences.length;) {
      const end = chunkEnd(sentences, start, { first: texts.length < quick, single: singleSentence(), limits: limits() });
      const spoken = spokenChunk(sentences, start, end);
      if (spoken) texts.push(spoken);
      start = end + 1;
    }
    return texts;
  }

  // Speaks sentences from `i` as one clip (a chunk); the highlight follows playback progress.
  // `first`: starting or jumping, so begin with single sentences (QUICK_START_CLIPS) for a quick start.
  // Open while reading: when this page is refreshed or closed, Chrome closes the port and the
  // background stops the audio. Reconnects if the background restarted in the meantime.
  let lifeline = null;
  let lifelineTimer = 0;
  function needsLifeline() {
    return state.preparing || state.status === 'playing' || state.status === 'loading';
  }
  function holdLifeline() {
    clearTimeout(lifelineTimer);
    lifelineTimer = 0;
    if (lifeline || !connected()) return;
    const openedAt = Date.now();
    try {
      lifeline = chrome.runtime.connect({ name: 'reader' });
    } catch {
      return; // extension reloaded; nothing to keep alive
    }
    lifeline.onDisconnect.addListener(() => {
      lifeline = null;
      // Only keep the MV3 port alive while audio is actively playing/loading or preparing.
      // Reconnecting while paused wakes the service worker in an idle-restart loop.
      if (!needsLifeline() || !connected()) return;
      const elapsed = Date.now() - openedAt;
      if (elapsed < 250) {
        lifelineTimer = setTimeout(() => {
          lifelineTimer = 0;
          if (needsLifeline()) holdLifeline();
        }, 250);
      } else {
        holdLifeline();
      }
    });
  }

  async function play(i, { first = true, direction = 1 } = {}) {
    if (!connected()) return disconnected();
    if (state.preparing) return;
    holdLifeline();
    if (kindle && !state.ocrMode && i === state.sentences.length && i > 0 && state.settings?.autoTurnPages) {
      if (state.sleepTimer?.mode === 'page') {
        state.sleepTimer = null;
        send({ type: 'sleep-timer-clear' });
        stop();
        ui.setInfo('Stopped at end of page');
        return;
      }
      return nextKindlePage();
    }
    // Reading on through a chat: what it says now after the sentence just read (refreshTail).
    if (!first && i > 0 && followsChat()) refreshTail(i - 1, { end: i >= state.sentences.length });
    if (i < 0 || i >= state.sentences.length) return finish();
    const quick = first || state.quick > 0;
    let end = chunkEnd(state.sentences, i, { first: quick, single: singleSentence(), limits: limits() });
    // If pronunciation/skip rules leave a sentence or chunk empty, advance cleanly without sending
    // empty TTS requests.
    let chunkMap = spokenChunkMapped(state.sentences, i, end);
    let spoken = chunkMap.text;
    if (!spoken) {
      let cursor = direction < 0 ? i - 1 : end + 1;
      while (cursor >= 0 && cursor < state.sentences.length) {
        const nextEnd = chunkEnd(state.sentences, cursor, { first: quick, single: singleSentence(), limits: limits() });
        const candidate = spokenChunkMapped(state.sentences, cursor, nextEnd);
        if (candidate.text) {
          i = cursor;
          end = nextEnd;
          chunkMap = candidate;
          spoken = candidate.text;
          break;
        }
        cursor = direction < 0 ? cursor - 1 : nextEnd + 1;
      }
      if (!spoken) {
        if (direction >= 0) {
          if (state.sleepTimer?.mode === 'page') {
            state.sleepTimer = null;
            send({ type: 'sleep-timer-clear' });
            stop();
            ui.setInfo('Stopped at end of page');
            return;
          }
          if (kindle && state.settings?.autoTurnPages) return nextKindlePage();
          return finish();
        }
        return;
      }
    }
    // A Google Doc's text is the tab's that was open when it was read.
    if (docs && !state.ocrMode && !docsStillOpen()) return docsMoved();
    state.idx = i;
    // The clip's text must still be on the page as it was found, or be found again (rebind.js).
    if (isRanged() && !ensureBound(i, end)) return;
    state.stale = false;
    voidDecision(); // reading moved on: a question about a backup no longer applies
    clearError();
    rememberPosition();
    state.quick = first ? QUICK_START_CLIPS - 1 : Math.max(0, state.quick - 1);
    let start = i;
    state.chunk = { start, end, map: chunkMap };
    const seq = ++state.seq;
    state.words = null;
    state.word = null;
    resetClock();
    clearWord();
    ui.newClip();
    if (first) ui.setBuffer({ total: 1 }); // empty until the offscreen document reports
    setStatus('loading');
    if (!state.transcriptPublished && state.sentences.length) {
      reportTranscript({ truncated: state.transcriptTruncated });
    }
    highlight(i, { gentle: first });
    if (first && !singleSentence()) {
      // Jumping into a clip that's still cached (going back, say): play it from this sentence.
      const clip = await cachedClip(i);
      if (seq !== state.seq) return;
      if (clip) {
        const cachedMap = spokenChunkMapped(state.sentences, clip[0], clip[1]);
        if (cachedMap.text) {
          [start, end] = clip;
          chunkMap = cachedMap;
          spoken = cachedMap.text;
          state.quick = 0; // the clips after a cached one are likely cached too
        }
      }
      state.chunk = { start, end, map: chunkMap };
    }
    const startAt = start < i
      ? (chunkMap.parts.length ? spokenSentenceEndFraction(chunkMap, i - 1) : sentenceEndFraction(state.sentences, start, end, i - 1))
      : 0;
    const prefetch = chunksFrom(state.sentences, end + 1, PREFETCH_CHUNKS, state.quick);
    const main = state.toMain;
    state.toMain = false;
    const res = await send({ type: 'speak', seq, text: spoken, prefetch, startAt, main, lang: readingLang() });
    if (res?.error && seq === state.seq) {
      if (res.code === 'disconnected') disconnected();
      else fail(res.error, { code: res.code });
    } else if (res && seq === state.seq) {
      syncBackup(res.backup);
    }
  }

  // --- Backup voices (fallback.js; background.js decides which voice reads) ---

  const text = (value) => (typeof value === 'string' ? value : '');

  // A backup reads (a 'fallback' event, or the 'speak' reply naming one): sentences are grouped for
  // it, and the player says so unless the reader turned that off. `announce`: with the note's card.
  function backupReads(backup, { announce = false } = {}) {
    const voice = backup?.voice;
    if (!voice || typeof voice.engine !== 'string') return false;
    const prefs = fallbackPrefs(state.settings);
    const sticky = backup.sticky === true;
    state.fallback = {
      engine: voice.engine,
      options: voice.options && typeof voice.options === 'object' ? voice.options : {},
      notice: prefs.notify ? text(backup.notice) : '',
      sticky,
      // Took over at the spending limit: the main voice would only be held back again, so this
      // backup reads to the end of the reading (the next reading tries the main voice first).
      held: backup.reason === 'budget',
    };
    if (announce && prefs.notify) {
      ui.showNotice(fallbackCard({
        from: text(backup.from), to: text(backup.to), main: text(backup.main), reason: backup.reason,
        goBack: sticky ? 'manual' : prefs.goBack,
        // The main voice is a saved server: what it was said to cost, for how the card explains the limit.
        mainCost: state.settings?.engine === 'localServer' ? serverCost(state.settings) : undefined,
      }));
    }
    return true;
  }

  // The voice the background read the last clip with: a backup kept from an earlier reading starts
  // reading here, or the one this page thought was reading no longer does.
  function syncBackup(backup) {
    if (backup && !state.fallback) {
      // Not why it took over, long ago: only that it reads, and how to go back.
      backupReads({ ...backup, reason: null }, { announce: backup.sticky === true });
      ui.render();
    } else if (!backup && state.fallback) {
      state.fallback = null;
      ui.clearNotice();
      ui.render();
    }
  }

  // Back to the main voice from the next clip (background.js applies it with that 'speak').
  function backToMainVoice() {
    state.fallback = null;
    state.toMain = true;
    ui.clearNotice();
    ui.setInfo('');
  }

  // A paragraph or page starts: back to the main voice if the reader's preference says so here.
  function goBackAt(boundary) {
    if (!state.fallback || state.fallback.sticky || state.fallback.held) return;
    const { goBack } = fallbackPrefs(state.settings);
    if (goBack === 'paragraph' || (goBack === 'page' && boundary === 'page')) backToMainVoice();
  }

  // A question about a backup that may cost money ('fallback-ask'): the reading waits, paused, for
  // the reader's answer. Nothing has gone to that voice; background.js sends nothing until 'use'.
  function askAboutBackup(msg) {
    if (typeof msg.ask !== 'string') return;
    const card = fallbackQuestion({
      from: text(msg.from), to: text(msg.to), reason: msg.reason, tier: msg.tier, receiver: text(msg.receiver), price: text(msg.price),
    });
    state.decision = { ask: msg.ask, card };
    setStatus('paused');
    ui.show();
    ui.showNotice({ ...card, dismissible: false });
  }

  function voidDecision() {
    if (!state.decision) return;
    state.decision = null;
    ui.clearNotice();
  }

  async function answerBackup(choice) {
    const { decision } = state;
    if (!decision) return;
    state.decision = null;
    const seq = state.seq;
    setStatus('loading');
    const reply = await send({ type: 'fallback-decision', ask: decision.ask, choice });
    if (seq !== state.seq || state.status !== 'loading') return; // the reader moved on meanwhile
    // 'fallback' (it reads), another question, or the main voice's error when none is left.
    if (reply?.event && reply.event !== 'fallback-void' && reply.seq === seq) speechEvent(reply);
    else setStatus('paused'); // play reads on with the main voice
  }

  function stayWithBackup() {
    if (!state.fallback) return;
    state.fallback.sticky = true;
    send({ type: 'fallback-stay' });
  }

  function useMainVoice() {
    send({ type: 'fallback-back' });
    backToMainVoice();
    if (state.status === 'playing' || state.status === 'loading') play(state.idx);
  }

  // A cached clip holding sentence `i` ([start, end]), preferring the one that starts nearest it:
  // the regular clip, or one that began after a jump inside it.
  async function cachedClip(i) {
    const [first, end] = chunkBounds(state.sentences, i, limits());
    const clips = [];
    for (let start = i; start >= first; start--) clips.push([start, end]);
    const res = await send({ type: 'cached', texts: clips.map(([start]) => spokenChunk(state.sentences, start, end)) });
    return clips[res?.index] ?? null;
  }

  // The sentence being read is now `i`, inside the clip playing.
  function moveTo(i) {
    state.idx = i;
    highlight(i);
    ui.render();
    rememberPosition();
    reportStatus(); // the popup follows the sentence
  }

  function followProgress(time, duration) {
    const { chunk } = state;
    if (!chunk || chunk.start === chunk.end || !(duration > 0)) return;
    // Following the words, the sentence moves with them (followWords); otherwise by how far
    // through the spoken clip the voice is.
    const i = timedWords()
      ? state.idx
      : (chunk.map?.parts?.length
        ? spokenSentenceAtFraction(chunk.map, time / duration)
        : sentenceAtFraction(state.sentences, chunk.start, chunk.end, time / duration));
    if (i >= 0 && i !== state.idx) moveTo(i);
    // When the page's last two sentences share this clip there is no clip boundary between them:
    // turn the page when the second-to-last sentence has about EARLY_TURN_LEAD seconds left.
    const last = state.sentences.length - 1;
    if (kindle && chunk.end === last && chunk.start < last) {
      const frac = chunk.map?.parts?.length
        ? spokenSentenceEndFraction(chunk.map, last - 1)
        : sentenceEndFraction(state.sentences, chunk.start, chunk.end, last - 1);
      const secondLastEnds = frac * duration;
      if ((secondLastEnds - time) / (state.rate || 1) <= EARLY_TURN_LEAD) turnEarly();
    }
  }

  // --- The page drawing its text again -----------------------------------------------------------
  // Chat apps draw a message anew when it changes, or when it's scrolled back into view: the Ranges
  // of the reading list then point at nothing, or at other text. The sentences being read are found
  // again (rebind.js) and their marks put back; if their text changed or left the page, or can't be
  // told apart from other text, the reading pauses there (contentChanged), and Play reads the page as
  // it is now. On a chat site the page is watched while reading; elsewhere only while paused (when
  // the voice doesn't report), and otherwise the voice's reports and each clip check the marks,
  // which costs nothing while the page stands still.

  const CHECK_DELAY_MS = 100; // the page's changes in a burst (a reply streaming in) are checked once
  // A message taken off the page may be drawn again at once (some redraws take it away first): it's
  // given this long to come back, without marks, before the reading pauses.
  const ABSENT_GRACE_MS = 600;
  const CLIP_EVENTS = new Set(['started', 'nearly-ended', 'progress', 'words', 'word', 'ended']);
  let observer = null;
  let checkTimer = 0;
  let pageChanged = false; // the page changed since its text was last read (refreshTail)
  let absence = null; // { over }: the text being read was found off the page, and is given time to come back

  function endAbsence() {
    clearTimeout(absence?.timer);
    absence = null;
  }

  const followsChat = () => isRanged() && !!state.scope && !state.scope.selection && state.scope.chat;

  function watchPage() {
    watchDocs();
    const want = isRanged() && !!state.scope && typeof MutationObserver === 'function'
      && (state.scope.site ? state.status !== 'idle' : state.status === 'paused');
    if (want && !observer) {
      observer = new MutationObserver(() => {
        pageChanged = true;
        scheduleCheck();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } else if (!want && observer) {
      observer.disconnect();
      observer = null;
      clearTimeout(checkTimer);
      checkTimer = 0;
    }
  }

  function scheduleCheck() {
    if (checkTimer || !isRanged()) return;
    checkTimer = setTimeout(checkMarks, CHECK_DELAY_MS);
  }

  // --- A Google Doc's tab changing -----------------------------------------------------------------
  // Docs shows another tab of a document by changing the address, without loading a page, so this
  // script stays. While reading (or paused), the address is looked at every second; each clip checks
  // it too. Reading the text of a tab that isn't open any more stops.

  const DOCS_CHECK_MS = 1000;
  let docsTimer = 0;

  const docsStillOpen = () => {
    const now = googleDocAt(location.href);
    if (!sameDoc(docsRead, now)) return false;
    // The tab Docs added to the address as the document opened is the one read.
    if (!docsRead.tab && now.tab) docsRead = { ...docsRead, tab: now.tab };
    return true;
  };

  function watchDocs() {
    const want = docs && !!docsRead && state.status !== 'idle';
    if (want && !docsTimer) {
      docsTimer = setInterval(() => {
        if (!docsStillOpen()) docsMoved();
      }, DOCS_CHECK_MS);
    } else if (!want && docsTimer) {
      clearInterval(docsTimer);
      docsTimer = 0;
    }
  }

  function docsMoved() {
    const tab = googleDocAt(location.href)?.id === docsRead?.id;
    stop();
    ui.setInfo(tab ? 'Another tab of this document is open now. Press Play to read it.' : 'Another document is open now. Press Play to read it.');
  }

  // Whether the clip being read (and the sentence marked) is still on the page where it was found.
  function checkMarks() {
    checkTimer = 0;
    if (!isRanged() || state.status === 'idle' || state.preparing || state.stale || !state.chunk || !state.scope) return;
    const from = Math.min(state.chunk.start, state.idx);
    const to = Math.max(state.chunk.end, state.idx);
    if (intact(from, to)) {
      endAbsence();
      return;
    }
    const found = rebindRange(from, to);
    if (found === 'absent' && !absence?.over) {
      if (!absence) {
        const wait = { over: false };
        wait.timer = setTimeout(() => {
          wait.over = true;
          if (absence === wait) checkMarks();
        }, ABSENT_GRACE_MS);
        absence = wait;
        clearHighlight();
      }
      return;
    }
    endAbsence();
    if (found === 'ok') remark();
    else contentChanged(found);
  }

  function intact(from, to) {
    for (let n = from; n <= to; n++) if (!sentenceIntact(state.sentences[n])) return false;
    return true;
  }

  // Before a clip is read: its sentences as they are on the page. False if they aren't (the reading
  // is paused).
  function ensureBound(from, to) {
    if (!state.scope || intact(from, to)) return true;
    const found = rebindRange(from, to);
    if (found === 'ok') return true;
    contentChanged(found);
    return false;
  }

  // Finds sentences from..to again on the page (rebind.js): 'ok' once their Ranges are the page's
  // new ones, else the problem. Only their messages are read again while those are still on the page.
  function rebindRange(from, to) {
    const list = state.sentences;
    const part = list.slice(from, to + 1);
    // A repeated sentence is told apart by its place among its twins only where the list holds all of
    // them: the whole text read (not a selection's part), or, read again in part, one keyed message.
    const ranked = !state.scope.selection;
    let found = { problem: 'changed' };
    const roots = [...new Set(part.map((s) => s.root))];
    if (!state.scope.selection && state.scope.chat && roots.every((root) => root?.isConnected)) {
      const fresh = freshText(roots.map((el) => ({ el, key: part.find((s) => s.root === el).key })));
      found = relocate(list, from, to, fresh, { ranked: part.every((s) => s.key != null) });
    }
    if (found.problem) found = relocate(list, from, to, freshText(), { ranked });
    if (found.problem) return found.problem;
    const next = list.slice();
    found.sentences.forEach((sentence, n) => { next[from + n] = sentence; });
    state.sentences = next;
    return 'ok';
  }

  // The page's text read again as sentences, none dropped: from `roots` (some of a chat's messages),
  // or the whole text the reading came from.
  function freshText(roots = null) {
    const { scope } = state;
    const read = (blocks, options) => sentencesOf(blocks, { lang: pageLang(), skipIncompleteLast: false, ...options });
    if (roots) return read(extractBlocks(roots, scope.options), scope.options);
    if (scope.selection) return read(extractBlocks(scope.root?.isConnected ? scope.root : document.body, scope.options), scope.options);
    const text = automaticText(document, location);
    return read(text.blocks, text.options);
  }

  // The sentence's marks again, where the page has it now: without scrolling (nothing moved for the
  // reader), and the word where the voice is.
  function remark() {
    if (state.status === 'idle') return;
    quietMarks = true;
    try {
      highlight(state.idx, { scroll: false });
      shownWord = -1;
      if (timedWords()) followWords(clockNow());
      else if (state.word) systemWord(state.word.start, state.word.end);
    } finally {
      quietMarks = false;
    }
  }

  // The text being read changed on the page, left it (a chat drops messages scrolled far away, or one
  // was deleted), or can't be told apart from other text any more (rebind.js `problem`): the reading
  // pauses there rather than carry on with text that isn't the page's (a selection, which can't be
  // read again, stops). The reading queue hears it's paused, and waits. Play, or the queue asking to
  // read on, reads the page as it is now (recover).
  function contentChanged(problem = 'changed') {
    clearTimeout(checkTimer);
    checkTimer = 0;
    endAbsence();
    if (state.selectionOnly) {
      stop();
      ui.setInfo('The selected text changed. Select it again to read it.');
      return;
    }
    state.stale = true;
    if (state.status === 'playing' || state.status === 'loading') {
      setStatus('paused');
      send({ type: 'pause' });
    }
    clearHighlight();
    ui.setInfo(problem === 'absent' ? 'This message is no longer on the page. Press play to read on from what is shown.'
      : state.scope?.chat ? 'This message changed. Press play to read on from here.' : 'The text changed here. Press play to read on.');
  }

  // After contentChanged: the page's text as it is now, and where to read on in it: the sentence that
  // was being read if it's still there, else just after the last one before it that is.
  function relocateAfterChange() {
    const old = state.sentences;
    const at = state.idx;
    state.stale = false;
    build();
    if (state.sentences.length) reportTranscript();
    for (let k = at; k >= 0 && k >= at - 50; k--) {
      const found = relocate(old, k, k, state.sentences);
      if (!found.problem) return Math.min(found.indexes[0] + (k === at ? 0 : 1), state.sentences.length - 1);
    }
    return firstVisibleSentence();
  }

  function recover(step = 0) {
    const i = relocateAfterChange();
    if (!state.sentences.length) return fail('No readable text found on this page.', { code: 'no-text' });
    play(Math.max(0, Math.min(state.sentences.length - 1, i + step)));
  }

  // Reading on through a chat (not a selection), after sentence `last`: the rest of the list becomes
  // what the chat says after it now (messages that came since, a reply that went on), while what was
  // read stays as it was read, so nothing is read twice. At the `end` of the list, a sentence held
  // back as maybe still being written is read if it hasn't changed since (the reply is finished).
  function refreshTail(last, { end = false } = {}) {
    if (!pageChanged && !(end && state.heldBack.length)) return;
    pageChanged = false;
    const text = automaticText(document, location);
    if (!text.chat) return;
    const fresh = sentencesOf(text.blocks, { lang: pageLang(), skipIncompleteLast: false, ...text.options });
    const found = relocate(state.sentences, last, last, fresh);
    if (found.problem) return; // not certainly there: the list stays as it is
    const [at] = found.indexes;
    let cut = fresh.length;
    if (state.settings?.skipIncompleteLast) {
      const lastBlock = fresh[cut - 1]?.blockIndex;
      while (cut > at + 1 && !isCompleteSentence(fresh[cut - 1].text) && fresh[cut - 1].blockIndex === lastBlock) cut--;
    }
    const held = fresh.slice(cut).map((s) => s.text);
    if (end && cut === at + 1 && held.length && held.join('\n') === state.heldBack.join('\n')) cut = fresh.length;
    state.heldBack = fresh.slice(cut).map((s) => s.text);
    // Paragraph numbers carry on from the list's (chunks.js startsNewBlock tells paragraphs apart by them).
    const shift = state.sentences[last].blockIndex - fresh[at].blockIndex;
    const tail = fresh.slice(at + 1, cut).map((s) => ({ ...s, blockIndex: s.blockIndex + shift }));
    state.sentences = [...state.sentences.slice(0, last), found.sentences[0], ...tail];
    reportTranscript();
  }

  function pause() {
    if (state.status !== 'playing' && state.status !== 'loading') return;
    setStatus('paused');
    send({ type: 'pause' });
  }

  async function resume() {
    if (state.status !== 'paused') return;
    if (state.decision) return ui.showNotice({ ...state.decision.card, dismissible: false }); // answer first
    if (state.stale) return recover(); // the paused clip's text isn't on the page any more
    // Paused once the clip had ended (in the silence between paragraphs, say): the player would
    // only play it again from the start.
    if (state.endedSeq === state.seq) return play(state.chunk.end + 1, { first: false });
    setStatus('loading');
    holdLifeline();
    const res = await send({ type: 'resume', seq: state.seq });
    if (!res?.resumed) play(state.idx); // audio was lost (e.g. offscreen page closed while paused)
  }

  // End of a Kindle page: turn it and keep reading. Text cut off at the turn is carried over.
  // Next Kindle page, possibly started early while the last sentence was still playing.
  let upcoming = null; // { controller, promise }

  function kindleStatus(message) {
    if (message.startsWith('Kindle:')) state.sourceInfo = message;
    ui.setInfo(message);
  }

  // Turns the page and reads it without touching the current reading list.
  // Resolves { sentences } | { end: true } | { error } | null if aborted.
  async function loadNextKindlePage(signal) {
    try {
      kindle.highlight(null);
      ui.setInfo('Turning page…');
      const turned = await kindle.turnPage(signal, { onWaiting: () => ui.setInfo('Turning the page when the Kindle tab is visible again…') });
      if (!turned) return { end: true };
      const sentences = await kindle.read({ lang: 'en', skipIncompleteLast: state.settings.skipIncompleteLast }, signal,
        kindleStatus, (hidden) => ui.captureHidden(hidden));
      signal.throwIfAborted();
      if (!sentences.length) return { error: 'No readable English text found. Try a larger font and a text page rather than the cover.', code: 'no-text' };
      // Have the voice ready for the new page by the time the current sentence ends.
      send({ type: 'prefetch', texts: chunksFrom(sentences, 0, 2), lang: readingLang() });
      return { sentences };
    } catch (error) {
      return signal.aborted ? null : { error: error.message, pageChanged: !!error.pageChanged, code: 'kindle' };
    }
  }

  function startNextKindlePage() {
    if (!upcoming) {
      const controller = new AbortController();
      upcoming = { controller, promise: loadNextKindlePage(controller.signal) };
    }
    return upcoming;
  }

  // Turn the page while the page's last sentence is still to be heard, so turning, OCR and voice
  // prefetch overlap playback. Called when a clip nearly ends, and (via followProgress) when the
  // second-to-last sentence nearly ends inside a clip that also holds the last one. Only clips
  // that reach the second-to-last sentence qualify; a one-sentence page turns on that one.
  function turnEarly() {
    if (!kindle || upcoming || state.preparing || !state.settings?.autoTurnPages || !state.settings.earlyPageTurn) return;
    if (state.sleepTimer?.mode === 'page') return;
    if (state.chunk && state.chunk.end >= Math.max(0, state.sentences.length - 2)) startNextKindlePage();
  }

  // End of a Kindle page: continue on the next one. Text cut off at the turn is carried over.
  async function nextKindlePage() {
    const seq = ++state.seq; // ignore late events from the last sentence
    const pending = startNextKindlePage();
    preparation = pending.controller;
    state.preparing = true;
    setStatus('loading');
    const result = await pending.promise;
    if (upcoming === pending) upcoming = null;
    if (preparation === pending.controller) {
      preparation = null;
      state.preparing = false;
    }
    if (seq !== state.seq || !result) return; // stopped meanwhile
    if (result.end) {
      send({ type: 'reader-finished', outcome: 'finished' }); // the reading queue moves on
      setStatus('idle');
      clearHighlight();
      forgetPosition();
      ui.setInfo('Reached the end of the book.');
      return;
    }
    if (result.pageChanged) return readNewPage(); // the user turned the page during our own turn
    if (result.error) return fail(result.error, { code: result.code });
    state.sentences = result.sentences;
    state.quick = 0;
    reportTranscript();
    goBackAt('page');
    play(0, { first: false }); // its first chunk was prefetched while the last page finished
  }

  // Tellry's own reader page (reader.html) puts its text in after it opens: from storage, or from a
  // PDF still being read. It marks <html data-narro-loading> meanwhile, and reading waits for it
  // (the reading queue may start reading as soon as the tab has loaded). Only Tellry's own pages can
  // hold reading up like this.
  const ownPage = location.protocol === 'chrome-extension:' && location.host === chrome.runtime.id;
  const isReaderPage = ownPage && location.pathname.endsWith('/reader.html');
  const isReaderPdf = isReaderPage && /[?&]pdf(-file)?(=|&|$)/.test(location.search);

  function transcriptTitle() {
    if (docs) return docTitle(document.title) || document.title || '';
    if (isReaderPage) return String(document.title || '').replace(/^Tellry reader view$/, '').replace(/ · Tellry reader view$/, '').trim();
    return document.title || '';
  }

  function transcriptSource() {
    return detectSource({
      ocr: state.ocrMode,
      kindle: !!kindle,
      docs,
      reader: isReaderPage,
      pdf: isReaderPdf,
      selectionOnly: state.selectionOnly,
    });
  }

  function reportTranscript({ truncated = false } = {}) {
    if (isIncognito() || !state.sentences.length) return;
    const sentences = buildTranscriptSentences(state.sentences, layout().paragraphs);
    if (!sentences.length) return;
    state.transcriptPublished = true;
    send({
      type: 'reader-transcript',
      url: location.href,
      title: transcriptTitle(),
      source: transcriptSource(),
      sentences,
      truncated: !!truncated,
    });
  }
  function textReady(signal) {
    const root = document.documentElement;
    if (!ownPage || !root.hasAttribute('data-narro-loading')) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (root.hasAttribute('data-narro-loading')) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(root, { attributes: true, attributeFilter: ['data-narro-loading'] });
      signal?.addEventListener('abort', () => {
        observer.disconnect();
        reject(signal.reason);
      }, { once: true });
    });
  }

  // A PDF open in Chrome's own viewer: its text isn't in this page, but Tellry's reader view reads it.
  const isPdf = () => document.contentType === 'application/pdf';

  // A Google Doc's text, downloaded (google-docs.js), for whatever asks: what reading, reader view
  // and an export read. Throws a DocError when Docs doesn't send it, or `signal`'s reason.
  async function docsText(signal) {
    const read = await readGoogleDoc(location.href, { fetch: globalThis.fetch.bind(globalThis), signal, lang: pageLang() });
    if (!sameDoc(read.doc, googleDocAt(location.href))) {
      const error = new Error('The document changed while it was being read.');
      error.pageChanged = true;
      throw error;
    }
    return read;
  }

  // The page's text for Tellry's reader view (reader-doc.js): its blocks, as plain text. (A promise
  // of it for a Google Doc.)
  function readerText() {
    if (kindle) return { code: 'unsupported-page' }; // pictures of pages, recognised as they're read
    if (docs) {
      return docsText().then(({ blocks, truncated }) => (blocks.length
        ? { url: location.href, title: docTitle(document.title), lang: document.documentElement.lang || '', blocks, truncated }
        : { code: 'no-text' }), (error) => ({ code: 'google-docs', error: error.message }));
    }
    if (isPdf()) return { code: 'pdf', url: location.href };
    const { blocks, truncated } = readerBlocks(automaticText(document, location).blocks);
    if (!blocks.length) return { code: 'no-text' };
    return { url: location.href, title: document.title, lang: document.documentElement.lang || '', blocks, truncated };
  }

  // `selection`: read just this Range instead of the page. `forPick`: preparing only to let the
  // user hover/click a sentence without disturbing another tab's active reading state/transcript.
  async function prepare({ selection = null, forPick = false } = {}) {
    preparation?.abort();
    overlayController?.abort();
    overlayController = null;
    state.ocrMode = false;
    state.ocrBlocks = [];
    state.transcriptPublished = false;
    state.transcriptTruncated = false;
    lastOcrRetry = null;
    const controller = new AbortController();
    preparation = controller;
    state.preparing = true;
    if (!forPick) reportStatus();
    let prepared = false;
    let docsTruncated = false;
    try {
      state.settings = forThisPage(await getSettings());
      controller.signal.throwIfAborted();
      state.rate = state.settings.rate;
      syncSleepTimer();
      if (kindle) {
        state.sentences = [];
        state.sourceInfo = '';
        kindle.clear();
        ui.show();
        state.sentences = await kindle.read({ lang: 'en', skipIncompleteLast: state.settings.skipIncompleteLast }, controller.signal,
          kindleStatus, (hidden) => ui.captureHidden(hidden));
      } else if (docs) {
        state.sentences = [];
        ui.show();
        ui.setInfo("Getting the document's text from Google Docs…");
        const read = await docsText(controller.signal);
        controller.signal.throwIfAborted();
        docsRead = read.doc;
        docsTruncated = !!read.truncated;
        state.sentences = read.sentences;
        state.scope = null; // nothing on the page to find it in again (rebind.js)
        state.heldBack = [];
        state.sourceInfo = read.truncated ? "Google Docs: this long document's first part" : "Google Docs: the document's text";
        ui.setInfo('');
      } else if (selection) buildSelection(selection);
      else {
        await textReady(controller.signal);
        build();
      }
      controller.signal.throwIfAborted();
      state.selectionOnly = !!selection;
      if (state.sentences.length) {
        newPageRetries = 0;
        prepared = true;
        state.transcriptTruncated = docsTruncated;
        if (!forPick) reportTranscript({ truncated: docsTruncated });
        return true;
      }
      // The reading queue moves on (before "idle", which would pause it).
      if (!selection) send({ type: 'reader-finished', outcome: 'no-text' });
      fail(kindle ? 'No readable English text found. Try a larger font and a text page rather than the cover.'
        : selection ? 'No readable text in the selection.' : docs ? 'This document has no text to read.' : 'No readable text found on this page.', { code: 'no-text' });
      return false;
    } catch (error) {
      if (controller.signal.aborted) return false;
      // The page changed again while it was being recognized (or another tab of a Google Doc opened
      // while its text was on its way): read the latest one instead.
      if (error.pageChanged && newPageRetries++ < 3) {
        kindle?.clear(); // stop the old page's change monitor; the new read starts its own
        readNewPage();
        return false;
      }
      fail(error.message, { code: kindle ? 'kindle' : docs ? 'google-docs' : error.code });
      return false;
    } finally {
      if (preparation === controller) {
        state.preparing = false;
        preparation = null;
        ui.render();
        if (!prepared && !forPick) reportStatus(); // on success, playing starts next: no "stopped" in between
      }
    }
  }

  async function start(fromSelection = false) {
    if (!connected()) return disconnected();
    if (!(await prepare())) return;
    let i = selectionStart();
    let resumed = false;
    if (i < 0 && !fromSelection) {
      // Resume where reading stopped on this page. Websites can fall back to the saved position;
      // Kindle needs the same sentence on the page that's open.
      const saved = await loadPosition(chrome.storage.local, positionKey()).catch(() => null);
      i = findPosition(state.sentences, saved, { allowIndex: !kindle });
      resumed = i >= 0;
    }
    if (i < 0) i = fromSelection ? 0 : firstVisibleSentence();
    ui.show();
    play(i);
    if (resumed && i > 0) ui.setInfo('Resuming where you left off');
  }

  // --- Offline OCR for a selected screen region or right-clicked image ---------------------------

  async function runOcrCapture({ rect, kind = 'region', alreadyHidden = false }) {
    if (!connected()) return disconnected();
    cancelPick();
    stop({ report: false });
    const controller = new AbortController();
    preparation = controller;
    state.preparing = true;
    state.ocrMode = true;
    state.ocrBlocks = [];
    state.sentences = [];
    state.sourceInfo = '';
    const statusLabel = kind === 'image' ? 'Recognising text in image…' : 'Recognising text in selection…';
    const requestId = crypto.randomUUID();
    let sent = false;
    let capturedListener = null;
    let abortListener = null;
    reportStatus();
    let startedPlayback = false;
    try {
      state.settings = forThisPage(await getSettings());
      controller.signal.throwIfAborted();
      state.rate = state.settings.rate;
      syncSleepTimer();
      const wasVisible = ui.visible;
      ui.captureHidden(true);
      ui.show();
      ui.setInfo(statusLabel);
      if (!alreadyHidden || wasVisible) await waitTwoFrames(window);
      controller.signal.throwIfAborted();

      capturedListener = (message) => {
        if (message?.type === 'ocr-captured' && message.requestId === requestId) ui.captureHidden(false);
      };
      abortListener = () => {
        ui.captureHidden(false);
        if (sent) send({ type: 'ocr-cancel', requestId });
      };
      chrome.runtime.onMessage.addListener(capturedListener);
      controller.signal.addEventListener('abort', abortListener, { once: true });

      sent = true;
      const result = await send({
        type: 'ocr-capture-region',
        requestId,
        rect,
        viewport: { width: innerWidth, height: innerHeight },
      });
      controller.signal.throwIfAborted();
      ui.captureHidden(false);
      if (result?.error) {
        fail(result.error, { code: result.code === 'disconnected' ? 'disconnected' : 'ocr' });
        return false;
      }
      const { blocks, sentences } = ocrResultToSentences(result, { lang: 'en' });
      if (!sentences.length) {
        fail(
          kind === 'image'
            ? 'No readable text found in this image.'
            : 'No readable text found in the selected region. Try selecting a clearer area with larger text.',
          { code: 'no-text' },
        );
        return false;
      }
      state.sentences = sentences;
      state.ocrBlocks = blocks;
      state.scope = null;
      state.heldBack = [];
      state.selectionOnly = false;
      state.transcriptPublished = false;
      state.transcriptTruncated = false;
      state.sourceInfo = kind === 'image' ? 'Image: local OCR' : 'Screen selection: local OCR';
      if (preparation === controller) {
        state.preparing = false;
        preparation = null;
      }
      reportTranscript();
      startedPlayback = true;
      ui.show();
      ui.setInfo('');
      play(0);
      ui.showNotice({
        title: state.sourceInfo,
        body: 'Recognised offline on this computer. You can also open the text in reader view.',
        actions: [{ action: 'open-ocr-reader', label: 'Open in reader view' }],
        dismissible: true,
      });
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      fail(error?.message || 'Offline OCR failed.', { code: 'ocr' });
      return false;
    } finally {
      if (capturedListener) chrome.runtime.onMessage.removeListener(capturedListener);
      if (abortListener) controller.signal.removeEventListener('abort', abortListener);
      ui.captureHidden(false);
      if (preparation === controller) {
        state.preparing = false;
        preparation = null;
        ui.render();
        if (!startedPlayback) reportStatus();
      }
    }
  }

  async function startRegionOcr() {
    if (!connected()) return disconnected();
    cancelPick();
    overlayController?.abort();
    const controller = new AbortController();
    overlayController = controller;
    lastOcrRetry = () => startRegionOcr();
    const wasVisible = ui.visible;
    if (wasVisible) ui.captureHidden(true);
    let rect = null;
    try {
      rect = await selectScreenRegion({ doc: document, win: window, signal: controller.signal });
    } finally {
      if (overlayController === controller) overlayController = null;
    }
    if (!rect) {
      if (wasVisible) ui.captureHidden(false);
      return;
    }
    await runOcrCapture({ rect, kind: 'region', alreadyHidden: true });
  }

  async function startImageOcr(srcUrl = '') {
    if (!connected()) return disconnected();
    cancelPick();
    overlayController?.abort();
    overlayController = null;
    lastOcrRetry = () => startImageOcr(srcUrl);
    const img = findTargetImage(document, {
      srcUrl,
      lastImage: lastContextImage,
      viewport: { width: innerWidth, height: innerHeight },
    });
    if (!img) {
      state.ocrMode = true;
      ui.show();
      showProblem("Tellry couldn't find that image on the page. Right-click directly on the image and try again.", { code: 'no-text' });
      return;
    }
    const rect = await visibleImageRect(img, window);
    if (!rect) {
      state.ocrMode = true;
      ui.show();
      showProblem("That image isn't visible on the page. Scroll it into view and try again.", { code: 'no-text' });
      return;
    }
    await runOcrCapture({ rect, kind: 'image' });
  }

  function openOcrInReader() {
    if (!state.ocrBlocks.length) return;
    send({
      type: 'open-ocr-reader',
      title: document.title || 'Recognised text',
      blocks: state.ocrBlocks.map((text) => ({ kind: 'p', text })),
    });
  }

  // Reads the selected text and stops at its end.
  async function readSelection() {
    if (!connected()) return disconnected();
    const selection = pageRanged ? selectedRange() : null;
    if (!selection) {
      ui.show();
      showProblem(kindle ? "Kindle Cloud Reader pages can't be read by selection."
        : docs ? DOCS_NO_SELECTION : 'Select some text on the page first.', { code: 'no-text' });
      return;
    }
    if (!(await prepare({ selection }))) return;
    ui.show();
    play(0);
  }

  function stop({ report = true } = {}) {
    clearTimeout(newPageTimer);
    newPageTimer = null;
    overlayController?.abort();
    overlayController = null;
    preparation?.abort();
    upcoming?.controller.abort();
    upcoming = null;
    state.preparing = false;
    state.seq++;
    state.chunk = null;
    state.stale = false;
    state.transcriptPublished = false;
    endAbsence();
    state.fallback = null; // the next reading starts with the main voice (unless one is kept)
    voidDecision();
    ui.clearNotice(); // a note about a backup was about this reading
    if (!kindle || state.status !== 'idle') send({ type: 'stop' });
    // Read again when reading starts again: a Kindle page may have turned, a Google Doc been edited, or OCR finished.
    if (!isRanged()) {
      state.sentences = [];
      state.ocrBlocks = [];
    }
    setStatus('idle', { report });
    clearHighlight();
  }

  function finish() {
    // Read to the end: the reading queue, if this page is its entry, moves on to the next. Before
    // stopping, so the queue hears "finished" before "idle" (which would pause it).
    send({ type: 'reader-finished', outcome: 'finished', selection: state.selectionOnly || state.ocrMode });
    const wasOcr = state.ocrMode;
    stop();
    state.idx = 0;
    if (!state.selectionOnly && !wasOcr) forgetPosition(); // read to the end: next time starts afresh
    ui.setInfo('Finished');
  }

  // Stops, and shows what went wrong with what can be done about it (diagnostics.js). `code`,
  // `status` and `timedOut` are Tellry's own facts about the error; `message` and `detail` may hold a
  // server's words, which the player shows but never puts in a report.
  function fail(message, facts = {}) {
    stop();
    ui.show();
    showProblem(message, facts);
  }

  function showProblem(message, { detail = '', code, status, timedOut } = {}) {
    const category = classifyError({ code, status, timedOut, engine: state.settings?.engine, online: navigator.onLine });
    state.error = { category, status: httpStatus(status) };
    ui.showError({ category, message: String(message || ''), detail: typeof detail === 'string' ? detail : '' });
  }

  function clearError() {
    if (!state.error) return;
    state.error = null;
    ui.clearError();
  }

  function toggle() {
    if (state.preparing) stop();
    else if (state.status === 'playing' || state.status === 'loading') pause();
    else if (state.status === 'paused') resume();
    else if (state.sentences.length && ui.visible) play(state.idx);
    else start();
  }

  function next() {
    if (state.stale) return recover(1);
    if (state.idx + 1 < state.sentences.length) play(state.idx + 1);
  }

  function prev() {
    if (state.stale) return recover(-1);
    play(Math.max(0, state.idx - 1), { direction: -1 });
  }

  function prevParagraph() {
    if (state.preparing || state.disconnected || !state.sentences.length) return;
    const p = paragraphIndexAt(layout().paragraphs, state.idx);
    seekParagraph(Math.max(0, p - 1));
  }

  function nextParagraph() {
    if (state.preparing || state.disconnected || !state.sentences.length) return;
    const { paragraphs } = layout();
    const p = paragraphIndexAt(paragraphs, state.idx);
    if (p + 1 < paragraphs.length) seekParagraph(p + 1);
  }

  // From the player's position bar or the popup: read from the start of a paragraph (0-based, as
  // reported in reportStatus). Checked against the paragraphs being read now, which may have changed
  // since the popup asked (a Kindle page turned, say).
  function seekParagraph(paragraphIndex) {
    if (state.preparing || state.disconnected || !state.sentences.length) return { error: 'Nothing to jump to yet.' };
    if (state.stale) relocateAfterChange(); // the page's paragraphs as they are now
    const start = paragraphStart(layout().paragraphs, paragraphIndex);
    if (start < 0) return { error: 'There is no such paragraph.' };
    if (state.picking) cancelPick();
    play(start);
    return { ok: true };
  }

  // From the side panel's live transcript: jump directly to a 0-based sentence index (even while
  // paused or on Google Docs).
  function seekSentence(sentenceIndex) {
    if (state.preparing || state.disconnected || !state.sentences.length) return { error: 'Nothing to jump to yet.' };
    if (state.stale) relocateAfterChange();
    if (!Number.isInteger(sentenceIndex) || sentenceIndex < 0 || sentenceIndex >= state.sentences.length) {
      return { error: 'There is no such sentence.' };
    }
    if (state.picking) cancelPick();
    play(sentenceIndex);
    return { ok: true };
  }

  // The player's "Switch to … (free)" after a voice failed: the service worker picks the voice (see
  // diagnostics.js freeVoiceFor) and saves it as the voice to use; then reading carries on.
  async function useFreeVoice() {
    const res = await send({ type: 'use-free-voice' });
    if (res?.error) return fail(res.error, { code: res.code });
    state.settings = forThisPage(await getSettings());
    ui.render();
    if (state.sentences.length) play(state.idx);
    else start();
  }

  function setRate(rate) {
    state.rate = Math.round(Math.min(3, Math.max(0.5, rate)) * 10) / 10;
    ui.render();
    send({ type: 'rate', rate: state.rate });
    send({ type: 'save-rate', rate: state.rate }); // saved by the service worker
  }

  // --- Choosing where to start -----------------------------------------------------------------

  let hoverFrame = 0; // pending requestAnimationFrame for the hover preview

  async function startPick() {
    if (!connected()) return disconnected();
    if (state.preparing) return;
    if (state.picking) return cancelPick();
    // Keep the current reading list while reading so the position stays valid.
    if (state.status === 'idle' && !(await prepare({ forPick: true }))) return;
    if (docs || state.ocrMode) {
      // Where a Google Doc's or OCR text's sentences are on the page can't be seen: its paragraphs
      // are on the player's position bar instead, ready to start from.
      ui.show();
      ui.setInfo(DOCS_PICK);
      return;
    }
    state.picking = true;
    kindle?.picking(true);
    document.documentElement.classList.add('ai-reader-picking');
    ui.show();
    ui.setInfo('Click a sentence to start reading · Esc to cancel');
  }

  function cancelPick() {
    state.picking = false;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = 0;
    document.documentElement.classList.remove('ai-reader-picking');
    deleteAllHighlights('ai-reader-pick');
    kindle?.picking(false);
    ui.setInfo('');
    ui.render();
  }

  function sentenceAtPoint(x, y) {
    if (kindle && !state.ocrMode) return visualSentenceAt(state.sentences, x, y);
    if (!isRanged()) return -1;
    const pos = document.caretPositionFromPoint?.(x, y);
    let node = pos?.offsetNode;
    let offset = pos?.offset;
    if (!node) {
      const r = document.caretRangeFromPoint?.(x, y);
      node = r?.startContainer;
      offset = r?.startOffset;
    }
    if (!node) return -1;
    const i = sentenceAt(state.sentences, node, offset, { exact: true });
    if (i < 0) return -1;
    // The caret APIs snap to the nearest text even far away; require the pointer to be on it.
    const pad = 3;
    const onText = [...state.sentences[i].range.getClientRects()].some(
      (r) => x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad,
    );
    return onText ? i : -1;
  }

  const onPlayer = (e) => e.target?.id === 'ai-reader-host';

  document.addEventListener('mousemove', (e) => {
    if (!state.picking || hoverFrame) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (!state.picking) return;
      const i = onPlayer(e) ? -1 : sentenceAtPoint(e.clientX, e.clientY);
      if (kindle) kindle.preview(state.sentences[i]);
      else if (i >= 0 && state.sentences[i]?.range) {
        try {
          const rangeDoc = state.sentences[i].range.startContainer?.ownerDocument ?? document;
          const Ctor = highlightCtorFor(rangeDoc);
          setDocHighlight(rangeDoc, 'ai-reader-pick', new Ctor(state.sentences[i].range));
        } catch {
          deleteAllHighlights('ai-reader-pick');
        }
      } else deleteAllHighlights('ai-reader-pick');
    });
  }, { passive: true });

  // While picking, swallow presses so links and page handlers don't fire.
  for (const type of ['pointerdown', 'mousedown', 'mouseup']) {
    document.addEventListener(type, (e) => {
      if (state.picking && !onPlayer(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  document.addEventListener('click', (e) => {
    if (onPlayer(e)) return;
    // Alt+click jumps while the player is open; pick mode takes a plain click.
    if (!state.picking && !(e.altKey && ui.visible)) return;
    if (!state.sentences.length) return;
    const i = sentenceAtPoint(e.clientX, e.clientY);
    if (state.picking) {
      e.preventDefault();
      e.stopPropagation();
      if (i < 0) return; // keep picking until a sentence is hit
      cancelPick();
    } else if (i < 0) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    play(i);
  }, true);

  // Typing in a field keeps its own keys (⌥⇧← / ⌥⇧→ select by word on macOS).
  const isEditable = (target) => target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || target?.isContentEditable;

  // The player's shortcuts, only in the tab that's reading (playing, loading or paused). A tab whose
  // player still shows after reading moved to another tab, or stopped, leaves the keys to the page.
  const isReading = () => ui.visible && (state.preparing || state.status !== 'idle');
  document.addEventListener('keydown', (e) => {
    if (!isReading() || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.repeat) return;
    const shortcut = PAGE_SHORTCUTS.find((s) => s.code === e.code);
    if (!shortcut || isEditable(e.composedPath()[0])) return;
    e.preventDefault();
    e.stopPropagation();
    controls[shortcut.action]();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (kindle && (state.preparing || state.status !== 'idle') && !state.picking && !e.altKey && !onPlayer(e)
      && ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) stop();
    if (state.picking && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelPick();
    }
  }, true);

  document.addEventListener('wheel', (event) => {
    if (kindle && (state.preparing || state.status !== 'idle') && !state.picking && !onPlayer(event)) stop();
  }, { capture: true, passive: true });

  function setStatus(status, { report = true } = {}) {
    state.status = status;
    watchPage();
    // The word clock runs only while the voice is heard.
    if (status === 'playing') {
      if (clock.anchored && clock.at === null) clock.at = performance.now();
      runWordClock();
    } else holdClock();
    ui.render();
    if (report) reportStatus();
  }

  // Tells the background (toolbar badge, popup controls) how this tab is reading, and where: the
  // sentence and paragraph, 0-based, with their counts, once there is a reading list (see
  // reader-state.js). Sent only when something in it changes.
  let reported = JSON.stringify({ type: 'reader-state', status: 'idle' });
  function reportStatus() {
    const status = state.preparing || newPageTimer !== null ? 'loading' : state.status;
    const position = status === 'idle' || state.preparing ? null
      : readingPosition(layout().paragraphs, state.sentences.length, state.idx);
    const report = { type: 'reader-state', status, ...position };
    const key = JSON.stringify(report);
    if (key === reported) return;
    reported = key;
    send(report);
  }

  // --- Messages ---------------------------------------------------------------------------------

  // Controls from the popup, context menu, Chrome shortcuts and the page shortcuts.
  const controls = {
    toggle, next, prev,
    pick: startPick,
    stop: () => { cancelPick(); state.ocrMode = false; lastOcrRetry = null; stop(); ui.hide(); },
    'ocr-region': () => { startRegionOcr(); },
    'ocr-image': (msg) => { startImageOcr(msg?.srcUrl || ''); },
    'from-selection': () => {
      if (docs) return readSelection(); // says why there's no selection to read from
      stop();
      start(true);
    },
    selection: () => {
      if (docs) return readSelection(); // says why, and leaves the reading as it is
      cancelPick();
      stop();
      readSelection();
    },
    'seek-paragraph': (msg) => seekParagraph(msg?.paragraphIndex),
    'seek-sentence': (msg) => seekSentence(msg?.sentenceIndex),
    // The reading queue: read this page (from where reading stopped on it), or carry on if paused.
    // Asking again while it reads changes nothing.
    start: () => {
      if (state.preparing || state.status === 'playing' || state.status === 'loading') return;
      if (state.status === 'paused') return resume();
      cancelPick();
      start();
    },
    // The queue's pause: only a page that's reading pauses (toggle would start one that isn't).
    pause: (msg) => {
      pause();
      if (msg?.reason === 'sleep-timer') ui.setInfo('Paused by sleep timer');
    },
    faster: () => setRate(state.rate + 0.1),
    slower: () => setRate(state.rate - 0.1),
    'prev-paragraph': prevParagraph,
    'next-paragraph': nextParagraph,
    'sleep-timer': () => ui.toggleSleepMenu(),
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // In Tellry's own reader page (reader.html), this script also hears what Tellry's pages send each
    // other, such as the player's events on their way to the service worker (target: 'background'),
    // which are for whichever tab is reading. Only what was sent to this tab is for it.
    if (msg.target) return;
    // There it also hears what content scripts in other tabs send: never from a web page.
    if (sender?.tab && !sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    if (msg.type === 'ping') {
      // The reading queue checks the tab still shows its page. Whether text is selected is for the
      // popup's "Read selection" where it can't look itself (Tellry's reader page), and whether this
      // is a PDF in Chrome's viewer (read in reader view instead).
      const selected = pageRanged ? selectedRange()?.toString().trim() ?? '' : '';
      sendResponse({ pong: true, url: location.href, selection: !!selected, words: selected ? selected.split(/\s+/).length : 0, pdf: isPdf() });
      return;
    }
    if (msg.type === 'reader-text') {
      Promise.resolve(readerText()).then(sendResponse);
      return true;
    }
    // The page's reading list as plain text, for an export (or a quote for one): what's being read,
    // or else the page's article.
    if (msg.type === 'reading-sentences') {
      (async () => {
        if (docs) {
          // Quote the current tab, including edits made since playback began.
          try {
            const read = await docsText();
            if (read.truncated) return { code: 'google-docs', error: 'This document is too long to save as one audio file.' };
            return { sentences: read.sentences, title: docTitle(document.title) };
          } catch (error) {
            return { code: 'google-docs', error: error.message };
          }
        }
        if (!state.sentences.length) {
          if (kindle) return { error: "Kindle pages are read as they're turned, so they can't be exported.", code: 'kindle' };
          // A PDF in Chrome's viewer: its text isn't in this page. Tellry's reader view reads it.
          if (isPdf()) return { error: 'This is a PDF: open it in reader view to save it as audio.', code: 'pdf', url: location.href };
          await textReady();
          state.settings ??= await getSettings();
          build();
        }
        return { sentences: state.sentences.map(({ text, blockIndex }) => ({ text, blockIndex })), title: document.title };
      })().then(sendResponse, (error) => sendResponse({ error: error.message }));
      return true;
    }
    if (msg.type === 'control') {
      const result = Object.hasOwn(controls, msg.action) ? controls[msg.action](msg) : { error: 'Unknown control.' };
      sendResponse(result?.error ? { error: result.error } : { ok: true });
      return;
    }
    if (msg.type === 'sleep-timer-changed') {
      state.sleepTimer = normalizeSleepTimer(msg.timer);
      ui.render();
      return;
    }
    if (msg.type === 'tts-event') speechEvent(msg);
  });

  // What the voice reports (via background.js), and its answers about backups.
  function speechEvent(msg) {
    if (msg.event === 'preempted') {
      if (state.status !== 'idle') stop();
      return;
    }
    if (msg.seq !== state.seq) return; // stale event from an earlier sentence
    // The clip's text changed on the page (contentChanged): paused there; its last reports change nothing.
    if (state.stale && CLIP_EVENTS.has(msg.event)) return;
    switch (msg.event) {
      case 'started':
        if (state.status !== 'paused') setStatus('playing');
        ui.setInfo(state.fallback?.notice ? '' : state.sourceInfo); // '': a backup's notice shows
        break;
      case 'nearly-ended':
        if (state.status === 'playing') turnEarly();
        break;
      case 'progress':
        ui.clipTime(msg.time);
        setClock(msg.time);
        followWords(msg.time);
        followProgress(msg.time, msg.duration);
        runWordClock();
        if (isRanged() && !anchored(state.sentences[state.idx])) scheduleCheck(); // the page drew it again
        break;
      case 'levels':
        ui.setLevels(msg.levels);
        break;
      case 'words':
        state.words = { source: msg.source, words: Array.isArray(msg.words) ? msg.words.filter(isTimedWord) : [] };
        shownWord = -1;
        followWords(clockNow());
        runWordClock();
        break;
      case 'word':
        state.word = { start: msg.start, end: msg.end };
        systemWord(msg.start, msg.end);
        if (isRanged() && !anchored(state.sentences[state.idx])) scheduleCheck();
        break;
      case 'buffer':
        ui.setBuffer(msg);
        break;
      case 'ended': {
        state.endedSeq = msg.seq; // also when paused: Play then reads on from the next clip
        if (state.status === 'paused') break;
        const next = state.chunk.end + 1;
        // Sleep timer: end of paragraph pauses right at the paragraph boundary, preserving position.
        if (state.sleepTimer?.mode === 'paragraph' && (next >= state.sentences.length || startsNewBlock(state.sentences, next))) {
          state.sleepTimer = null;
          send({ type: 'sleep-timer-clear' });
          setStatus('paused');
          send({ type: 'pause' });
          ui.setInfo('Paused at end of paragraph');
          break;
        }
        // Sleep timer: end of page stops cleanly without advancing the reading queue or Kindle page.
        if (state.sleepTimer?.mode === 'page' && next >= state.sentences.length) {
          state.sleepTimer = null;
          send({ type: 'sleep-timer-clear' });
          stop();
          ui.setInfo('Stopped at end of page');
          break;
        }
        if (!startsNewBlock(state.sentences, next)) {
          play(next, { first: false });
          break;
        }
        // A short pause between blocks (heading to paragraph, paragraph to paragraph…), like a reader takes.
        goBackAt('paragraph');
        const seq = state.seq;
        setTimeout(() => {
          if (seq === state.seq && state.status !== 'paused' && state.status !== 'idle') play(next, { first: false });
        }, BLOCK_PAUSE_MS);
        break;
      }
      case 'status':
        ui.setInfo(msg.status);
        break;
      case 'error':
        fail(msg.message, { detail: msg.detail, code: msg.code, status: msg.status, timedOut: msg.timedOut === true });
        break;
      case 'fallback':
        // The voice failed in a way a backup can get past (background.js chose it): read this clip
        // again from its first sentence with the backup, which reads on until the main voice is
        // tried again (fallbackPrefs goBack).
        if (!backupReads(msg, { announce: true })) break;
        ui.setInfo(''); // shows the notice ("Using backup: …") in place of any status
        play(state.chunk?.start ?? state.idx);
        break;
      case 'fallback-ask':
        askAboutBackup(msg);
        break;
    }
  }

  chrome.storage.onChanged.addListener((changes) => {
    if (!changes.settings) return;
    const prevEffective = state.settings;
    const prevEngine = prevEffective?.engine;
    const prevFields = prevEffective ? speechFields(prevEffective, prevEngine) : null;
    const prevRules = prevEffective?.speechRules;
    getSettings().then((raw) => {
      const s = forThisPage(raw);
      state.settings = s;
      // Another voice, other backups or preferences: a question about a backup no longer applies.
      const { oldValue = {}, newValue = {} } = changes.settings;
      const differs = (key) => JSON.stringify(oldValue[key]) !== JSON.stringify(newValue[key]);
      if (state.decision && (prevEngine !== s.engine || differs(s.engine) || differs('fallbacks') || differs('fallbackPrefs') || differs('siteOverrides'))) voidDecision();
      applyDisplay(s);
      if (s.rate !== state.rate) {
        if (clock.at !== null) setClock(clockNow()); // the time so far at the old speed
        state.rate = s.rate;
        send({ type: 'rate', rate: s.rate });
      }
      // Switching voice/engine or speech rules mid-read takes effect from the current sentence.
      if (state.status === 'playing' || state.status === 'loading') {
        const voiceChanged = JSON.stringify(speechFields(s, s.engine)) !== JSON.stringify(prevFields);
        const rulesChanged = JSON.stringify(s.speechRules) !== JSON.stringify(prevRules);
        if (prevEngine !== s.engine || voiceChanged || rulesChanged) {
          if (prevEngine !== s.engine || voiceChanged) state.fallback = null;
          play(state.idx);
        }
      }
      ui.render();
    });
  });

  // A script left from before an update gives way to this one: the old player goes, quietly.
  document.dispatchEvent(new CustomEvent('narro-replaced'));
  document.querySelectorAll('#ai-reader-host').forEach((old) => old.remove()); // older versions
  document.addEventListener('narro-replaced', () => {
    cancelPick();
    state.ocrMode = false;
    lastOcrRetry = null;
    stop({ report: false });
    ui.hide();
  });

  // --- Floating player --------------------------------------------------------------------------

  const ui = createPlayer({
    onToggle: toggle,
    onPrev: prev,
    onNext: next,
    onClose: () => { cancelPick(); state.ocrMode = false; lastOcrRetry = null; stop(); ui.hide(); },
    onPick: startPick,
    onSlower: () => setRate(state.rate - 0.1),
    onFaster: () => setRate(state.rate + 0.1),
    onSettings: (section) => send({ type: 'open-options', section }),
    // The voice line: the picker is the extension's own page; the page here sends only the request.
    onVoice: () => send({ type: 'open-voice-picker' }),
    onFallbackChoice: answerBackup,
    onStayWithBackup: stayWithBackup,
    onMainVoice: useMainVoice,
    onOpenOcrReader: openOcrInReader,
    // Try again from the sentence that failed (a Kindle page or OCR capture is recognised again).
    onRetry: () => (state.sentences.length ? play(state.idx) : state.ocrMode && lastOcrRetry ? lastOcrRetry() : start()),
    onSeekParagraph: seekParagraph,
    onFreeVoice: useFreeVoice,
    onSleepTimerSet: async (spec) => {
      const res = await send({ type: 'sleep-timer-set', ...spec });
      if (res?.ok) {
        state.sleepTimer = normalizeSleepTimer(res.timer);
        ui.render();
      }
    },
    onSleepTimerExtend: async (minutes) => {
      const res = await send({ type: 'sleep-timer-extend', minutes });
      if (res?.ok) {
        state.sleepTimer = normalizeSleepTimer(res.timer);
        ui.render();
      }
    },
    onSleepTimerClear: async () => {
      const res = await send({ type: 'sleep-timer-clear' });
      if (res?.ok) {
        state.sleepTimer = null;
        ui.render();
      }
    },
    getState: () => state,
    getLayout: layout,
    // What a bug report may say: only the facts diagnostics.js lets through.
    getReport: () => {
      const s = state.settings || {};
      const engine = s.engine;
      return diagnosticsText(diagnosticFacts({
        version: chrome.runtime.getManifest?.().version,
        ...browserFacts(navigator),
        engine,
        model: s[engine]?.model,
        voice: s[engine]?.voice,
        category: state.error?.category,
        status: state.error?.status,
        source: kindle ? 'kindle' : docs ? 'google-docs' : state.ocrMode ? 'ocr' : state.selectionOnly ? 'selection' : 'page',
        online: navigator.onLine,
        date: new Date(),
      }, { knownModels: KNOWN_MODELS, knownVoices: KNOWN_VOICES }));
    },
  });
}

// Model names and voice ids on Tellry's own lists: the only ones a bug report may name.
const KNOWN_MODELS = {
  openai: Object.keys(MODELS.openai || {}),
  elevenlabs: Object.keys(MODELS.elevenlabs || {}),
  gemini: Object.keys(MODELS.gemini || {}),
};
const KNOWN_VOICES = {
  openai: OPENAI_VOICES,
  gemini: GEMINI_VOICES,
  kokoro: Object.keys(KOKORO_VOICES),
  supertonic: Object.keys(SUPERTONIC_VOICES),
  kitten: Object.keys(KITTEN_VOICES),
  piper: Object.keys(MODELS.piper || {}),
};
