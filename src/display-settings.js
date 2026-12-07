// The settings page's Display section (options.html #section-display): how the page looks while
// Tellry reads it. Its choices are ordinary data-key fields, saved by options.js like the others;
// this module draws the preview beside them, with the very style sheet and ruler the page gets
// (reading-display.js, display-page.js), so what is seen here is what reading looks like.
import { displayOf, pageCss, paragraphFill, FORCED_COLOURS } from './reading-display.js';
import { createRuler, fadeColours } from './display-page.js';

const WORD_STEP_MS = 420;

/**
 * Draws the section's preview, following its fields as they change and the saved settings
 * (`getSettings`) when they change elsewhere. Returns { refresh(settings) }.
 */
export function setUpReadingDisplay(section, { getSettings } = {}) {
  const sample = section?.querySelector('[data-display-sample]');
  // Without custom highlights there's nothing to draw the preview with (Chrome has them from 105).
  if (!sample || !globalThis.CSS?.highlights || typeof Highlight !== 'function') return { refresh() {} };
  const style = document.createElement('style');
  document.head.append(style);

  // The preview's sentences and words, as ranges of its one text node.
  const text = sample.firstChild;
  const range = (start, end) => {
    const r = new Range();
    r.setStart(text, start);
    r.setEnd(text, end);
    return r;
  };
  const sentences = [...text.data.matchAll(/[^.!?]+[.!?]+/g)].map((m) => {
    const start = m.index + (m[0].length - m[0].trimStart().length);
    return range(start, m.index + m[0].length);
  });
  const current = sentences[1];
  const words = [...current.toString().matchAll(/[\p{L}\p{N}']+/gu)]
    .map((m) => range(current.startOffset + m.index, current.startOffset + m.index + m[0].length));

  let word = 1; // "in", when the words don't move
  let timer = 0;
  let ruler = null;
  let display = displayOf();
  let showWords = false;
  const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  const forced = globalThis.matchMedia?.(FORCED_COLOURS);

  // The choices as the section's fields show them now.
  function fromFields() {
    const checked = (name) => section.querySelector(`input[type=radio][data-key="display.${name}"]:checked`)?.value;
    const on = (key) => !!section.querySelector(`input[type=checkbox][data-key="${key}"]`)?.checked;
    return {
      display: displayOf({ sentence: checked('sentence'), paragraph: checked('paragraph'), word: checked('word'), dim: on('display.dim'), ruler: on('display.ruler') }),
      words: on('highlightWords'),
    };
  }

  function showWord() {
    const highlight = new Highlight(words[word]);
    highlight.priority = 2;
    CSS.highlights.set('ai-reader-word', highlight);
    if (display.ruler) ruler?.follow(words[word], sample);
  }

  function step() {
    word = (word + 1) % words.length;
    showWord();
  }

  function draw() {
    // As on the page: no paragraph tint or fading in a contrast theme (see content.js).
    const plain = !!forced?.matches;
    const faded = display.dim && !plain ? fadeColours(sample) : null;
    const css = pageCss(display, { fade: faded ? [faded] : [], words: showWords });
    if (style.textContent !== css) style.textContent = css;
    if (plain || !paragraphFill(display)) CSS.highlights.delete('ai-reader-block');
    else {
      const block = new Range();
      block.selectNodeContents(sample);
      CSS.highlights.set('ai-reader-block', new Highlight(block));
    }
    if (faded) CSS.highlights.set('ai-reader-dim-0', new Highlight(...sentences.filter((s) => s !== current)));
    else CSS.highlights.delete('ai-reader-dim-0');
    const sentence = new Highlight(current);
    sentence.priority = 1;
    CSS.highlights.set('ai-reader-sentence', sentence);
    if (display.ruler) {
      ruler ??= createRuler();
      ruler.style(display);
      ruler.follow(showWords ? words[word] : current, sample);
    } else ruler?.hide();
    clearInterval(timer);
    timer = 0;
    if (!showWords) {
      CSS.highlights.delete('ai-reader-word');
      return;
    }
    showWord();
    if (!motion?.matches) timer = setInterval(step, WORD_STEP_MS);
  }

  function render(next = fromFields()) {
    ({ display, words: showWords } = next);
    draw();
  }
  const refresh = (settings) => render({ display: displayOf(settings?.display), words: !!settings?.highlightWords });

  // options.js has saved a field into the page's settings by the time its event reaches the section.
  section.addEventListener('input', () => render());
  section.addEventListener('change', () => render());
  motion?.addEventListener?.('change', () => render());
  forced?.addEventListener?.('change', () => render());
  // Changed elsewhere (another settings tab): options.js puts the new values in the fields.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) refresh(displaySettings(changes.settings.newValue));
  });
  render();
  getSettings?.().then(refresh, () => {});
  return { refresh };
}

// The parts of stored settings the preview draws.
const displaySettings = (stored) => ({ display: stored?.display, highlightWords: stored?.highlightWords });
