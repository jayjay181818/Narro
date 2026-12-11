// The settings page's Listening section (settings-sections.js): pronunciation & skip rules with a
// live "Try it" preview, per-site voice & speed overrides, and default sleep timer fade-out.
// Built exclusively with section-kit.js DOM helpers (textContent only, never innerHTML).

import { ENGINES } from './settings.js';
import {
  MAX_SPEECH_RULES, normalizeSpeechRules, normalizeReplacement, applySpeechRules, newRuleId,
} from './speech-rules.js';
import {
  MAX_SITE_OVERRIDES, normalizeHost, normalizeSiteOverrides, setSiteOverride, removeSiteOverride,
} from './site-prefs.js';
import { voiceTarget, targetSettings } from './voice-targets.js';
import { describeVoice } from './voice-lists.js';
import { h, idPrefix, addSectionStyles, say, listeners } from './section-kit.js';

const DEFAULT_SAMPLE = 'See https://example.com/guide [1] (optional) for API details.';

const LISTENING_CSS = `
.listening-section .ls-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.listening-section .ls-item {
  display: flex; flex-wrap: wrap; align-items: center; gap: 9px; padding: 9px 11px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--field);
  transition: border-color .14s ease, opacity .14s ease;
}
.listening-section .ls-item:hover { border-color: var(--border-strong); }
.listening-section .ls-item > input[type="checkbox"] {
  width: 15px; height: 15px; margin: 0; accent-color: var(--green); cursor: pointer; flex: none;
}
.listening-section .ls-item.disabled { opacity: .6; }
.listening-section .ls-item .btn.danger {
  background: transparent; color: var(--error); border-color: color-mix(in srgb, var(--error) 42%, var(--border)); box-shadow: none;
}
.listening-section .ls-item .btn.danger:hover:not(:disabled) {
  background: var(--error); color: var(--danger-fg); border-color: var(--error);
}
.listening-section .ls-rule-fields { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex: 1 1 260px; min-width: 0; }
.listening-section .ls-rule-fields input[type="text"] { flex: 1 1 120px; min-width: 90px; background: var(--bg); }
.listening-section .ls-arrow { color: var(--muted); font-weight: 600; flex: none; }
.listening-section .ls-rule-flags { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; color: var(--muted); }
.listening-section .ls-flag { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; font-weight: 500; }
.listening-section .ls-flag input { width: 14px; height: 14px; margin: 0; accent-color: var(--green); cursor: pointer; }
.listening-section .ls-form-row { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
.listening-section .ls-form-row .field { flex: 1 1 160px; min-width: 0; }
.listening-section .ls-try-out {
  padding: 10px 12px; border-radius: 9px;
  background: color-mix(in srgb, var(--info-bg) 45%, var(--field));
  border: 1px solid var(--border); border-left: 3px solid var(--green);
  font-size: 13px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; min-height: 40px;
}
.listening-section .ls-try-out.empty { color: var(--muted); font-style: italic; }
.listening-section .ls-site-meta { flex: 1 1 200px; min-width: 0; display: grid; gap: 2px; }
.listening-section .ls-site-host { font-weight: 650; overflow-wrap: anywhere; }
.listening-section .ls-site-detail { font-size: 12px; color: var(--muted); }
`;

const LISTENING_STYLE_ID = 'narro-listening-section-style';

function addListeningStyles(doc) {
  addSectionStyles(doc);
  if (doc.getElementById(LISTENING_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = LISTENING_STYLE_ID;
  style.textContent = LISTENING_CSS;
  doc.head.append(style);
}

function voiceSummary(settings, target, sources) {
  if (!target) return '';
  const resolved = targetSettings(settings, target, sources?.today);
  if (resolved) {
    const about = describeVoice(resolved, sources);
    return about?.name ? `${about.name}${about.detail ? ` (${about.detail})` : ''}` : ENGINES[target.engine]?.label || target.engine;
  }
  return ENGINES[target.engine]?.label || target.engine;
}

export const LISTENING_SECTION = {
  id: 'listening',
  label: 'Listening',
  icon: 'sliders',
  before: 'display',
  mount(panel, { page }) {
    page.ready.then(() => mountListening(panel, page));
  },
};

/**
 * Builds the Listening section inside `panel`. Exported for unit tests.
 */
export function mountListening(panel, page) {
  const doc = panel.ownerDocument;
  const p = idPrefix(panel);
  const id = (name) => `${p}-${name}`;
  const x = (tag, attributes, ...children) => h(doc, tag, attributes, ...children);
  const clean = listeners();

  addListeningStyles(doc);
  panel.classList.add('data-section', 'listening-section');

  // --- Pronunciation & skip rules ---
  const skipUrlsBox = x('input', { id: id('skip-urls'), type: 'checkbox', role: 'switch' });
  const skipCitationsBox = x('input', { id: id('skip-citations'), type: 'checkbox', role: 'switch' });
  const skipParensBox = x('input', { id: id('skip-parens'), type: 'checkbox', role: 'switch' });

  const findInput = x('input', { id: id('rule-find'), type: 'text', placeholder: 'e.g. API or Dr.', maxlength: '200' });
  const replaceInput = x('input', { id: id('rule-replace'), type: 'text', placeholder: 'e.g. A P I (empty to skip)', maxlength: '200' });
  const matchCaseInput = x('input', { id: id('rule-case'), type: 'checkbox' });
  const wholeWordInput = x('input', { id: id('rule-word'), type: 'checkbox', checked: true });
  const addRuleBtn = x('button', { type: 'submit', class: 'btn primary small' }, 'Add rule');
  const ruleStatus = x('p', { class: 'note ds-status', role: 'status', 'aria-live': 'polite' });
  const rulesList = x('ul', { class: 'ls-list', 'aria-label': 'Pronunciation replacement rules' });
  const rulesEmpty = x('p', { class: 'ds-empty' }, 'No pronunciation rules yet. Add one above to replace or skip specific words.');

  const addRuleForm = x('form', { class: 'ds-panel' },
    x('p', { class: 'ds-panel-title' }, 'Add a pronunciation rule'),
    x('div', { class: 'ls-form-row' },
      x('label', { class: 'field', for: id('rule-find') }, x('span', {}, 'Find'), findInput),
      x('label', { class: 'field', for: id('rule-replace') }, x('span', {}, 'Speak as'), replaceInput),
    ),
    x('div', { class: 'ls-rule-flags' },
      x('label', { class: 'ls-flag' }, wholeWordInput, 'Whole word'),
      x('label', { class: 'ls-flag' }, matchCaseInput, 'Match case'),
      addRuleBtn,
    ),
    ruleStatus,
  );

  const tryInput = x('textarea', { id: id('try-input'), rows: '2' });
  tryInput.value = DEFAULT_SAMPLE;
  const tryOutput = x('div', { id: id('try-output'), class: 'ls-try-out', 'aria-live': 'polite' });

  const speechGroup = x('div', { class: 'group' },
    x('h3', {}, 'Pronunciation & skip rules'),
    x('p', { class: 'note' }, 'Adjusts what is spoken without changing text on the page or breaking sentence highlighting.'),
    x('label', { class: 'switch-row', for: id('skip-urls') },
      x('span', {}, 'Skip URLs', x('span', { class: 'sub' }, 'Leaves out http://, https://, and www. web addresses.')),
      skipUrlsBox,
    ),
    x('label', { class: 'switch-row', for: id('skip-citations') },
      x('span', {}, 'Skip citations', x('span', { class: 'sub' }, 'Leaves out markers like [1], [12], [citation needed], and [edit].')),
      skipCitationsBox,
    ),
    x('label', { class: 'switch-row', for: id('skip-parens') },
      x('span', {}, 'Skip parenthetical remarks', x('span', { class: 'sub' }, 'Leaves out text inside (parentheses).')),
      skipParensBox,
    ),
    addRuleForm,
    rulesEmpty,
    rulesList,
    x('div', { class: 'ds-sub-group' },
      x('label', { class: 'field', for: id('try-input') }, x('span', {}, 'Try it — original text'), tryInput),
      x('div', { class: 'field' }, x('span', {}, 'Spoken text'), tryOutput),
    ),
  );

  // --- Per-site voice & speed overrides ---
  const hostInput = x('input', { id: id('site-host'), type: 'text', placeholder: 'e.g. en.wikipedia.org', maxlength: '253' });
  const rateSelect = x('select', { id: id('site-rate') });
  rateSelect.append(x('option', { value: '' }, 'Use default speed'));
  for (let r = 5; r <= 30; r++) {
    const val = (r / 10).toFixed(1);
    rateSelect.append(x('option', { value: val }, `${val}×`));
  }
  const useVoiceBox = x('input', { id: id('site-voice'), type: 'checkbox' });
  const useVoiceLabel = x('span', {}, 'Use current voice');
  const addSiteBtn = x('button', { type: 'submit', class: 'btn primary small' }, 'Save site override');
  const siteStatus = x('p', { class: 'note ds-status', role: 'status', 'aria-live': 'polite' });
  const sitesList = x('ul', { class: 'ls-list', 'aria-label': 'Per-site voice and speed overrides' });
  const sitesEmpty = x('p', { class: 'ds-empty' }, 'No per-site overrides yet. Add a hostname above or save one from Tellry\'s popup.');

  const addSiteForm = x('form', { class: 'ds-panel' },
    x('p', { class: 'ds-panel-title' }, 'Add or update a site override'),
    x('div', { class: 'ls-form-row' },
      x('label', { class: 'field', for: id('site-host') }, x('span', {}, 'Hostname'), hostInput),
      x('label', { class: 'field', for: id('site-rate') }, x('span', {}, 'Speed override'), rateSelect),
    ),
    x('label', { class: 'check-row', for: id('site-voice') }, useVoiceBox, useVoiceLabel),
    x('div', { class: 'ds-buttons' }, addSiteBtn),
    siteStatus,
  );

  const sitesGroup = x('div', { class: 'group' },
    x('h3', {}, 'Per-site voice & speed overrides'),
    x('p', { class: 'note' }, 'Automatically use a custom speed and/or voice on specific websites. Site voices still follow your API keys, permissions, and monthly spending limit.'),
    addSiteForm,
    sitesEmpty,
    sitesList,
  );

  // --- Sleep timer defaults ---
  const fadeOutBox = x('input', { id: id('sleep-fade'), type: 'checkbox', role: 'switch' });
  const sleepGroup = x('div', { class: 'group' },
    x('h3', {}, 'Sleep timer'),
    x('label', { class: 'switch-row', for: id('sleep-fade') },
      x('span', {}, 'Gentle fade-out before pausing', x('span', { class: 'sub' }, 'Gradually lowers volume over 5 seconds when a timed sleep timer finishes.')),
      fadeOutBox,
    ),
  );

  panel.replaceChildren(
    x('header', { class: 'panel-head' },
      x('h2', {}, 'Listening'),
      x('p', { class: 'lead' }, 'Fine-tune how text is spoken, set custom speeds or voices per website, and configure the sleep timer.'),
    ),
    speechGroup,
    sitesGroup,
    sleepGroup,
  );

  // --- Render helpers ---

  function getRules() {
    return normalizeSpeechRules(page.settings().speechRules);
  }

  function saveRules(next) {
    page.settings().speechRules = normalizeSpeechRules(next);
    page.save();
    renderTryIt();
  }

  function renderTryIt() {
    const result = applySpeechRules(tryInput.value, getRules());
    tryOutput.textContent = result || '(skipped — nothing spoken)';
    tryOutput.classList.toggle('empty', !result);
  }

  function renderRules() {
    const rules = getRules();
    skipUrlsBox.checked = rules.skipUrls;
    skipCitationsBox.checked = rules.skipCitations;
    skipParensBox.checked = rules.skipParentheses;

    const list = rules.replacements;
    rulesEmpty.hidden = list.length > 0;
    rulesList.replaceChildren(...list.map((rule) => {
      const enabledBox = x('input', { type: 'checkbox', 'aria-label': `Enable rule for ${rule.find}` });
      enabledBox.checked = rule.enabled;

      const editFind = x('input', { type: 'text', 'aria-label': 'Find text', maxlength: '200' });
      editFind.value = rule.find;

      const editReplace = x('input', { type: 'text', 'aria-label': 'Speak as', placeholder: '(skip)', maxlength: '200' });
      editReplace.value = rule.replace;

      const wordBox = x('input', { type: 'checkbox' });
      wordBox.checked = rule.wholeWord;
      const caseBox = x('input', { type: 'checkbox' });
      caseBox.checked = rule.matchCase;

      const deleteBtn = x('button', { type: 'button', class: 'btn small danger', 'aria-label': `Delete rule for ${rule.find}` }, 'Delete');

      const updateRule = (patch) => {
        const current = getRules();
        const nextList = current.replacements.map((item) => (item.id === rule.id ? { ...item, ...patch } : item));
        saveRules({ ...current, replacements: nextList });
      };

      enabledBox.addEventListener('change', () => {
        updateRule({ enabled: enabledBox.checked });
        li.classList.toggle('disabled', !enabledBox.checked);
      });
      editFind.addEventListener('change', () => {
        const candidate = normalizeReplacement({ ...rule, find: editFind.value });
        if (!candidate) {
          editFind.value = rule.find;
          say(ruleStatus, 'Find text cannot be empty.', true);
          return;
        }
        say(ruleStatus, '');
        updateRule({ find: candidate.find });
      });
      editReplace.addEventListener('change', () => {
        const candidate = normalizeReplacement({ ...rule, replace: editReplace.value });
        if (!candidate) {
          editReplace.value = rule.replace;
          return;
        }
        updateRule({ replace: candidate.replace });
      });
      wordBox.addEventListener('change', () => updateRule({ wholeWord: wordBox.checked }));
      caseBox.addEventListener('change', () => updateRule({ matchCase: caseBox.checked }));
      deleteBtn.addEventListener('click', () => {
        const current = getRules();
        saveRules({ ...current, replacements: current.replacements.filter((item) => item.id !== rule.id) });
        renderRules();
        say(ruleStatus, `Deleted rule for "${rule.find}".`);
      });

      const li = x('li', { class: `ls-item${rule.enabled ? '' : ' disabled'}` },
        enabledBox,
        x('div', { class: 'ls-rule-fields' },
          editFind,
          x('span', { class: 'ls-arrow', 'aria-hidden': 'true' }, '→'),
          editReplace,
        ),
        x('div', { class: 'ls-rule-flags' },
          x('label', { class: 'ls-flag' }, wordBox, 'Whole word'),
          x('label', { class: 'ls-flag' }, caseBox, 'Case'),
          deleteBtn,
        ),
      );
      return li;
    }));
    renderTryIt();
  }

  function renderSites() {
    const settings = page.settings();
    const sources = page.sources();
    const currentLabel = voiceSummary(settings, voiceTarget(settings), sources);
    useVoiceLabel.textContent = currentLabel ? `Use current voice (${currentLabel})` : 'Use current voice';

    const list = normalizeSiteOverrides(settings.siteOverrides);
    sitesEmpty.hidden = list.length > 0;
    sitesList.replaceChildren(...list.map((entry) => {
      const details = [];
      if (entry.rate !== undefined) details.push(`${entry.rate.toFixed(1)}× speed`);
      if (entry.voice) details.push(voiceSummary(settings, entry.voice, sources));
      const deleteBtn = x('button', { type: 'button', class: 'btn small danger', 'aria-label': `Delete override for ${entry.host}` }, 'Delete');
      deleteBtn.addEventListener('click', () => {
        page.settings().siteOverrides = removeSiteOverride(page.settings().siteOverrides, entry.host);
        page.save();
        renderSites();
        say(siteStatus, `Removed override for ${entry.host}.`);
      });
      return x('li', { class: 'ls-item' },
        x('div', { class: 'ls-site-meta' },
          x('span', { class: 'ls-site-host' }, entry.host),
          x('span', { class: 'ls-site-detail' }, details.join(' · ')),
        ),
        deleteBtn,
      );
    }));
  }

  function renderAll() {
    renderRules();
    renderSites();
    fadeOutBox.checked = page.settings().sleepFadeOut !== false;
  }

  // --- Events ---
  clean.on(skipUrlsBox, 'change', () => saveRules({ ...getRules(), skipUrls: skipUrlsBox.checked }));
  clean.on(skipCitationsBox, 'change', () => saveRules({ ...getRules(), skipCitations: skipCitationsBox.checked }));
  clean.on(skipParensBox, 'change', () => saveRules({ ...getRules(), skipParentheses: skipParensBox.checked }));
  clean.on(tryInput, 'input', renderTryIt);

  clean.on(addRuleForm, 'submit', (event) => {
    event.preventDefault();
    const current = getRules();
    if (current.replacements.length >= MAX_SPEECH_RULES) {
      say(ruleStatus, `You can save up to ${MAX_SPEECH_RULES} pronunciation rules.`, true);
      return;
    }
    const candidate = normalizeReplacement({
      id: newRuleId(),
      find: findInput.value,
      replace: replaceInput.value,
      matchCase: matchCaseInput.checked,
      wholeWord: wholeWordInput.checked,
      enabled: true,
    });
    if (!candidate) {
      say(ruleStatus, 'Enter text to find (without control characters).', true);
      findInput.focus();
      return;
    }
    saveRules({ ...current, replacements: [...current.replacements, candidate] });
    findInput.value = '';
    replaceInput.value = '';
    matchCaseInput.checked = false;
    wholeWordInput.checked = true;
    renderRules();
    say(ruleStatus, `Added rule for "${candidate.find}".`);
    findInput.focus();
  });

  clean.on(addSiteForm, 'submit', (event) => {
    event.preventDefault();
    const host = normalizeHost(hostInput.value);
    if (!host) {
      say(siteStatus, 'Enter a valid hostname (for example, en.wikipedia.org).', true);
      hostInput.focus();
      return;
    }
    const rate = rateSelect.value ? Number(rateSelect.value) : undefined;
    const voice = useVoiceBox.checked ? voiceTarget(page.settings()) : undefined;
    if (rate === undefined && !voice) {
      say(siteStatus, 'Choose a speed override, the current voice, or both.', true);
      return;
    }
    const existing = normalizeSiteOverrides(page.settings().siteOverrides);
    if (existing.length >= MAX_SITE_OVERRIDES && !existing.some((item) => item.host === host)) {
      say(siteStatus, `You can save up to ${MAX_SITE_OVERRIDES} site overrides.`, true);
      return;
    }
    page.settings().siteOverrides = setSiteOverride(existing, host, {
      rate: rate ?? null,
      voice: voice ?? null,
    });
    page.save();
    hostInput.value = '';
    rateSelect.value = '';
    useVoiceBox.checked = false;
    renderSites();
    say(siteStatus, `Saved override for ${host}.`);
  });

  clean.on(fadeOutBox, 'change', () => {
    page.settings().sleepFadeOut = fadeOutBox.checked;
    page.save();
  });

  clean.on(panel, 'refresh', renderAll);

  renderAll();
  return { refresh: renderAll, destroy: clean.off };
}
