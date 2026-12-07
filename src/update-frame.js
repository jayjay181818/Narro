// The one place Tellry asks GitHub for its latest release: update-frame.html, which the popup or the
// settings page frames while a check is made (update-check.js askThroughFrame), then removes.
//
// The page is sandboxed (manifest.json "sandbox"), so its origin is opaque and Chrome sends the
// request with `Origin: null`. From the popup or the settings page it would carry
// `chrome-extension://<id>`, and an unpacked copy's ID comes from the folder it's loaded from, so it
// would be the same on every check. The page's content security policy lets it connect to
// api.github.com and nowhere else, and it can't use any of Chrome's extension APIs.
//
// It sends a GET with no credentials, no referrer and no headers of its own, and passes back only the
// three fields Tellry reads, which the page checks again (update-check.js releaseFrom).

import { RELEASES, FRAME_ANSWER, FRAME_PAGE } from './update-check.js';

const TIMEOUT = 10_000;

/**
 * GitHub's latest release, as { tag_name, draft, prerelease } (each as GitHub gave it when it's a
 * short string or a boolean, else null), or null for any failure, given up after `timeout`.
 */
export async function askGitHub(fetch = globalThis.fetch, timeout = TIMEOUT) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeout);
  try {
    const response = await fetch(RELEASES.api, { method: 'GET', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: stop.signal });
    if (!response?.ok) return null;
    const answer = await response.json();
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
    const flag = (value) => (typeof value === 'boolean' ? value : null);
    return {
      tag_name: typeof answer.tag_name === 'string' && answer.tag_name.length <= 40 ? answer.tag_name : null,
      draft: flag(answer.draft),
      prerelease: flag(answer.prerelease),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Loaded as the framed page: ask, and tell the page that framed it. The answer is public, and only
// Tellry's own pages can frame this one (it isn't web-accessible), so any parent may read it.
if (typeof location !== 'undefined' && location.pathname.endsWith(`/${FRAME_PAGE}`) && window.parent !== window) {
  askGitHub().then((release) => window.parent.postMessage({ [FRAME_ANSWER]: release }, '*'));
}
