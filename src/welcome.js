// First-run onboarding & quick-start guide (welcome.html).
import { getSettings, updateSettings } from './settings.js';
import { followAccent } from './accent.js';
import { voiceTarget } from './voice-targets.js';

const DIRECT_ENGINES = new Set(['system', 'kokoro', 'kitten']);

export function initWelcome(doc = document, env = { chrome: globalThis.chrome, getSettings, updateSettings }) {
  const $ = (selector) => doc.querySelector(selector);
  const radios = [...doc.querySelectorAll('input[name="welcome-engine"]')];
  const previewBtn = $('#welcome-preview');
  const settingsBtn = $('#welcome-open-settings');
  const sidepanelBtn = $('#welcome-open-sidepanel');
  const readerBtn = $('#welcome-open-reader');
  const shortcutsBtn = $('#welcome-open-shortcuts');
  const statusEl = $('#welcome-status');
  const versionEl = $('#welcome-version');

  const setStatus = (text, isError = false) => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('error', isError);
  };

  const openOptions = (section) => {
    const base = env.chrome?.runtime?.getURL?.('options.html') || 'options.html';
    const url = section ? `${base}#${section}` : base;
    if (env.chrome?.tabs?.create) {
      Promise.resolve(env.chrome.tabs.create({ url })).catch(() => {});
    } else {
      doc.defaultView?.open?.(url, '_blank', 'noopener');
    }
  };

  if (versionEl) {
    const version = env.chrome?.runtime?.getManifest?.()?.version;
    versionEl.textContent = version ? `Tellry ${version}` : 'Tellry';
  }

  let currentSettings = null;
  let previewing = false;
  let currentWindowId = null;

  // Cache the window id at load time so chrome.sidePanel.open() can run synchronously inside the
  // button's click handler without losing Chrome's user-gesture requirement.
  try {
    if (typeof env.chrome?.windows?.getCurrent === 'function') {
      const maybePromise = env.chrome.windows.getCurrent((win) => {
        if (win?.id != null) currentWindowId = win.id;
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((win) => { if (win?.id != null) currentWindowId = win.id; }).catch(() => {});
      }
    }
  } catch {}

  const reflectEngine = (engine) => {
    const value = DIRECT_ENGINES.has(engine) ? engine : 'cloud';
    for (const radio of radios) radio.checked = radio.value === value;
    if (previewBtn) {
      previewBtn.disabled = value === 'cloud';
      previewBtn.title = value === 'cloud'
        ? 'Set up your cloud key or local server in Settings first.'
        : 'Play a short sample with the selected voice.';
    }
  };

  Promise.resolve(env.getSettings?.())
    .then((saved) => {
      currentSettings = saved;
      if (saved?.engine) reflectEngine(saved.engine);
    })
    .catch(() => {});

  for (const radio of radios) {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      if (radio.value === 'cloud') {
        reflectEngine('cloud');
        setStatus('Open Settings to connect OpenAI, ElevenLabs, Gemini, OpenRouter, or a local server.');
        return;
      }
      reflectEngine(radio.value);
      setStatus('Saving choice…');
      try {
        await env.updateSettings((s) => { s.engine = radio.value; });
        currentSettings = await env.getSettings?.().catch(() => ({ ...currentSettings, engine: radio.value }));
        setStatus(radio.value === 'system'
          ? 'System voice selected — ready to read right away.'
          : `${radio.value === 'kokoro' ? 'Kokoro' : 'Kitten TTS'} selected — downloads once on first play, then works offline.`);
      } catch (error) {
        setStatus(error?.message || "Couldn't save your voice choice.", true);
      }
    });
  }

  const onMessage = (msg) => {
    if (msg?.target === 'pages' && msg.type === 'preview-ended' && previewing) {
      previewing = false;
      if (previewBtn) previewBtn.textContent = 'Hear a quick preview';
      setStatus('');
    }
  };
  env.chrome?.runtime?.onMessage?.addListener?.(onMessage);

  previewBtn?.addEventListener('click', async () => {
    if (previewing) {
      previewing = false;
      previewBtn.textContent = 'Hear a quick preview';
      env.chrome?.runtime?.sendMessage?.({ type: 'preview-stop' })?.catch?.(() => {});
      setStatus('');
      return;
    }
    const latest = currentSettings || (await env.getSettings?.().catch(() => null));
    if (!latest || !DIRECT_ENGINES.has(latest.engine)) {
      openOptions('voices');
      return;
    }
    previewing = true;
    previewBtn.textContent = 'Stop preview';
    setStatus(latest.engine === 'system' ? 'Playing preview…' : 'Preparing voice preview…');
    try {
      const target = voiceTarget(latest, latest.engine);
      const res = await env.chrome?.runtime?.sendMessage?.({ type: 'preview', target, trigger: 'explicit' });
      if (!res?.ok) {
        previewing = false;
        previewBtn.textContent = 'Hear a quick preview';
        setStatus(res?.error || "Couldn't play the preview.", true);
      }
    } catch (error) {
      previewing = false;
      previewBtn.textContent = 'Hear a quick preview';
      setStatus(error?.message || "Couldn't play the preview.", true);
    }
  });

  settingsBtn?.addEventListener('click', () => openOptions('voices'));
  shortcutsBtn?.addEventListener('click', () => openOptions('shortcuts'));

  readerBtn?.addEventListener('click', () => {
    const url = env.chrome?.runtime?.getURL?.('reader.html?open') || 'reader.html?open';
    if (env.chrome?.tabs?.create) Promise.resolve(env.chrome.tabs.create({ url })).catch(() => {});
  });

  sidepanelBtn?.addEventListener('click', () => {
    if (!env.chrome?.sidePanel?.open) {
      setStatus('Your browser does not support Chrome Side Panel here.', true);
      return;
    }
    const openFor = (windowId) => {
      Promise.resolve(env.chrome.sidePanel.open({ windowId })).catch((error) => {
        setStatus(error?.message || "Tellry couldn't open the side panel here.", true);
      });
    };
    if (currentWindowId != null) {
      openFor(currentWindowId);
      return;
    }
    try {
      const maybePromise = env.chrome?.windows?.getCurrent?.((win) => {
        if (win?.id != null) {
          currentWindowId = win.id;
          openFor(win.id);
        }
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((win) => {
          if (win?.id != null) {
            currentWindowId = win.id;
            openFor(win.id);
          }
        }, (error) => setStatus(error?.message || "Tellry couldn't open the side panel here.", true));
      }
    } catch (error) {
      setStatus(error?.message || "Tellry couldn't open the side panel here.", true);
    }
  });

  return {
    destroy() {
      env.chrome?.runtime?.onMessage?.removeListener?.(onMessage);
    },
  };
}

if (typeof document !== 'undefined' && document.getElementById('welcome-voices')) {
  followAccent({ chrome: globalThis.chrome, getSettings });
  initWelcome();
}
