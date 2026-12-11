// Extracts readable text from the page as a list of sentences, each mapped back to a DOM Range
// so it can be highlighted while it is spoken.

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME',
  'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'LABEL',
  'NAV', 'ASIDE', 'FOOTER', 'PRE', 'SUP', 'RP', 'RT',
]);

const SKIP_ROLES = new Set([
  'navigation', 'banner', 'contentinfo', 'complementary', 'search',
  'menu', 'menubar', 'toolbar', 'dialog', 'alertdialog', 'alert',
  'status', 'progressbar', 'tablist',
]);

const INLINE_DISPLAYS = new Set(['inline', 'inline-block', 'inline-flex', 'inline-grid', 'contents', 'ruby', 'ruby-text']);

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'etc', 'e.g', 'i.e', 'cf', 'al', 'fig', 'no', 'vol',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'inc', 'ltd', 'co', 'corp', 'gen', 'gov', 'sen', 'rep', 'lt', 'col', 'capt',
]);

// Terminal punctuation, optionally followed by closing quotes/brackets.
const COMPLETE_RE = /[.!?…。！？‼⁇][\s"'”’»)\]]*$/;
const MAX_CHUNK = 350;
const MAX_IFRAME_DEPTH = 3;
const MIN_IFRAME_SIZE = 100;

export function isCompleteSentence(text) {
  return COMPLETE_RE.test(text.trim());
}

// Regions that hold site navigation rather than the page's own content.
const NAVIGATION = 'nav, aside, header, footer, [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"]';
const TEXT_BLOCKS = 'p, blockquote, li, dd, td, th';

// Non-button copy-code UI elements commonly placed inside or beside code blocks.
const COPY_CODE_SELECTOR = [
  'clipboard-copy',
  '[data-testid*="copy-code" i]',
  '[class*="copy-code" i]',
  '[class*="copy-button" i]',
  '[aria-label*="Copy code" i]',
  '.code-copy',
  '.copy-to-clipboard',
].join(', ');

// Unambiguous Consent Management Platform (CMP) cookie overlays.
const CMP_COOKIE_SELECTOR = [
  '#onetrust-banner-sdk',
  '#onetrust-consent-sdk',
  '.onetrust-pc-dark-filter',
  '.fc-consent-root',
  '.fc-dialog-container',
  '#CybotCookiebotDialog',
  '#CookiebotWidget',
  '#truste-consent-track',
  '.truste_box_overlay',
  '#qc-cmp2-container',
  '.qc-cmp2-container',
  '#didomi-host',
  '.didomi-popup-container',
  '#usercentrics-root',
  '.osano-cm-window',
  '.cmplz-cookiebanner',
  '#cookie-law-info-bar',
  '#moove_gdpr_cookie_info_bar',
  '.cc-window.cc-banner',
  '[id^="sp_message_container_"]',
  '.consent-banner',
  '#consent-banner',
  '.gdpr-banner',
  '#gdpr-banner',
].join(', ');

// Documentation-platform chrome (Google DevSite, MDN, Docsy/Kubernetes) commonly embedded inside <main>.
const DOCS_CHROME_SELECTOR = [
  'devsite-banner',
  '.devsite-banner-announcement',
  'devsite-content-footer',
  'devsite-feedback',
  'devsite-page-rating',
  'devsite-thumb-rating',
  'devsite-toc',
  'section.article-footer',
  '.article-footer',
  '#pre-footer',
  '.feedback--prompt',
  '.td-page-meta',
].join(', ');

// Tags that hold primary document structure and must never be dropped by heuristic boilerplate rules.
const BOILERPLATE_PROTECTED_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

const STATE_CLASS_PREFIX_RE = /(?:^|[-_])(?:has|with|show|is)[-_]/i;
const COOKIE_BANNER_TOKEN_RE = /(?:^|[-_])(?:cookies?[-_]?(?:banner|consent|notice|bar|popup|modal|overlay|wall|dialog|toast|prompt|settings|preferences|policy[-_]?banner|alert|box)|(?:consent|gdpr|privacy)[-_]?(?:banner|popup|modal|overlay|wall|bar|dialog|notice|prompt|box)|cookiebanner|cookieconsent|cookienotice)(?:$|[-_])/i;
const COOKIE_ARIA_RE = /\b(?:cookies?\s*(?:consent|banner|notice|preferences|settings|policy|choices|bar|popup|modal|wall|dialog|prompt)|(?:consent|privacy|gdpr)\s*(?:banner|notice|manager|preferences|dialog|settings))\b/i;
const COOKIE_WORD_RE = /\bcookies?\b/i;
const CONSENT_TEXT_RE = /\b(?:accept(?:\s+all)?|agree|reject(?:\s+all)?|decline|consent|cookie\s+(?:preferences|settings|policy)|manage\s+cookies|allow\s+all|got\s+it|i\s+understand)\b/i;

const BOILERPLATE_WIDGET_TOKEN_RE = /(?:^|[-_])(?:newsletter[-_]?(?:signup|sign[-_]?up|form|box|banner|widget|cta|wall|modal|popup|card|subscribe|prompt)|subscribe[-_]?(?:wall|widget|box|banner|cta|form|card|modal|popup|prompt)|subscription[-_]?(?:widget|wall|box|banner|cta)|paywall(?:[-_]?(?:banner|wall|box|modal|overlay|cta|jump))?|share[-_]?(?:bar|buttons?|toolbar|links?|widget|menu|panel|box|modal|dialog)|social[-_]?share|post[-_]?share|article[-_]?share|related[-_]?(?:posts?|articles?|stories|content|links?|reads?)|recommended[-_]?(?:posts?|articles?|stories|reads?|for[-_]?you)|read[-_]?(?:next|more[-_]?stories)|more[-_]?(?:stories|from[-_]?author|articles)|author[-_]?(?:promo|card|bio[-_]?card|cta)|writer[-_]?promo)(?:$|[-_])/i;
const BOILERPLATE_ARIA_RE = /\b(?:related\s+(?:posts?|articles?|stories)|recommended(?:\s+(?:posts?|articles?|stories|for\s+you))?|read\s+next|share\s+(?:this|article|post|story)|social\s+share|newsletter\s+(?:signup|sign[- ]?up|subscription)|subscribe\s+to\s+(?:our|the)?\s*newsletter)\b/i;

const SKIP_IFRAME_SRC_RE = /(?:doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google|recaptcha|hcaptcha|turnstile|challenges\.cloudflare|amazon-adsystem|adnxs\.com|taboola\.com|outbrain\.com|criteo\.com|pubmatic\.com|rubiconproject\.com|facebook\.com\/plugins|platform\.twitter\.com\/widgets\/follow|\/ads?\/|adserver|analytics|tracker|beacon|pixel\.)/i;
const SKIP_IFRAME_ATTR_RE = /(?:\brecaptcha\b|\bhcaptcha\b|\bturnstile\b|\badvertisement\b|\b3rd party ad\b|\bgoogle_ads\b|\bad[_-]?iframe\b|\bad[_-]?frame\b|\btracking\b|\btracker\b|\bcookie\b.*\b(?:consent|banner|notice)\b)/i;

// A text box the page lets its visitor type in: a chat's message being written, a comment draft.
// (By attribute: isContentEditable is a property some DOMs, and pages' own frameworks, leave out.)
export const EDITABLE = '[contenteditable]:not([contenteditable="false" i]), [role="textbox"]';
const isEditable = (el) => {
  const editable = el.getAttribute?.('contenteditable');
  return (editable !== null && editable !== undefined && editable.toLowerCase() !== 'false' && editable.toLowerCase() !== 'inherit')
    || el.getAttribute?.('role') === 'textbox';
};

// Tellry's own injected UI hosts must never be read or traversed.
const isOwnHost = (el) => el?.id === 'ai-reader-host' || !!el?.hasAttribute?.('data-narro-ruler');

// --- Shadow DOM & composed-tree helpers ----------------------------------------------------------

/** The parent element in the composed tree, crossing slots and open ShadowRoot boundaries. */
export function composedParent(node) {
  if (!node) return null;
  if (node.assignedSlot) return node.assignedSlot;
  if (node.parentElement) return node.parentElement;
  const parent = node.parentNode;
  return parent && parent.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */ && parent.host ? parent.host : null;
}

/** Whether `ancestor` contains `node` in the composed (shadow-including) tree. */
export function composedContains(ancestor, node) {
  if (!ancestor || !node) return false;
  for (let at = node; at; at = composedParent(at)) {
    if (at === ancestor) return true;
  }
  return false;
}

/** Nearest ancestor (or self) matching `selector`, crossing open ShadowRoot / slot boundaries. */
export function composedClosest(el, selector) {
  for (let at = el; at && at.nodeType === 1; at = composedParent(at)) {
    if (at.matches?.(selector)) return at;
  }
  return null;
}

/** Whether `node` is connected to its document and (if in an iframe) its frame is still connected. */
export function isNodeConnected(node) {
  if (!node?.isConnected) return false;
  let win = node.ownerDocument?.defaultView;
  while (win?.frameElement) {
    if (!win.frameElement.isConnected) return false;
    win = win.frameElement.ownerDocument?.defaultView;
  }
  return true;
}

function firstDirectSummary(details) {
  for (let child = details.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName === 'SUMMARY') return child;
  }
  return null;
}

function isHiddenInClosedDetails(node) {
  const parent = node?.parentElement;
  if (!parent || parent.tagName !== 'DETAILS' || parent.open) return false;
  if (node.nodeType === 1 && node.tagName === 'SUMMARY') {
    return firstDirectSummary(parent) !== node;
  }
  return true;
}

function isClosedModal(el) {
  if (el.tagName === 'DIALOG' && !el.open) return true;
  if (el.getAttribute('aria-modal') === 'true') {
    const state = (el.getAttribute('data-state') || '').toLowerCase();
    if (state === 'closed' || state === 'hidden' || el.getAttribute('aria-expanded') === 'false') return true;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  }
  return false;
}

function isElementVisible(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  if (isClosedModal(el)) return false;
  const win = el.ownerDocument?.defaultView;
  if (el.checkVisibility) {
    if (!el.checkVisibility({ visibilityProperty: true })) {
      return win?.getComputedStyle(el).display === 'contents';
    }
    return true;
  }
  if (win) {
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  }
  return true;
}

const isShown = (el) => {
  for (let at = el; at && at.nodeType === 1; at = composedParent(at)) {
    if (isOwnHost(at) || isHiddenInClosedDetails(at) || !isElementVisible(at)) return false;
  }
  return true;
};

/**
 * Finds elements matching `selector` under `root`, descending through open ShadowRoots and slots
 * in composed order while always skipping Tellry's own UI hosts.
 */
export function querySelectorAllDeep(root, selector) {
  const results = [];
  const seen = new Set();
  const visited = new Set();

  function visit(node) {
    if (!node || visited.has(node)) return;
    visited.add(node);
    if (node.nodeType === 1) {
      if (isOwnHost(node)) return;
      if (node.matches?.(selector) && !seen.has(node)) {
        seen.add(node);
        results.push(node);
      }
      if (node.shadowRoot) {
        for (const child of node.shadowRoot.childNodes) visit(child);
        return;
      }
      if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
        const assigned = node.assignedNodes({ flattened: true });
        if (assigned.length) {
          for (const child of assigned) visit(child);
          return;
        }
      }
    }
    if (node.childNodes) {
      for (const child of node.childNodes) visit(child);
    }
  }

  const start = root?.nodeType === 9 /* DOCUMENT_NODE */ ? root.documentElement : root;
  if (start) visit(start);
  return results;
}

// --- Boilerplate & cookie-banner detection -------------------------------------------------------

function attrTokens(el) {
  const tokens = [];
  for (const attr of ['id', 'class', 'data-testid']) {
    const raw = el.getAttribute?.(attr);
    if (raw) {
      for (const part of raw.trim().split(/\s+/)) {
        if (part) tokens.push(part);
      }
    }
  }
  return tokens;
}

function looksLikeArticleProse(el) {
  if (el.querySelector?.('main, article, [role="main"]')) return true;
  const paragraphs = el.querySelectorAll?.('p');
  if (paragraphs && paragraphs.length > 4 && (el.textContent?.length ?? 0) > 1200) return true;
  return false;
}

/**
 * Identifies cookie consent overlays / banners without false-positiving on articles about cookies.
 */
export function isCookieBanner(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.matches?.(CMP_COOKIE_SELECTOR)) return true;
  if (BOILERPLATE_PROTECTED_TAGS.has(el.tagName.toUpperCase())) return false;
  if (looksLikeArticleProse(el)) return false;

  const tokens = attrTokens(el);
  if (tokens.some((token) => !STATE_CLASS_PREFIX_RE.test(token) && COOKIE_BANNER_TOKEN_RE.test(token))) return true;

  const ariaLabel = el.getAttribute?.('aria-label') || '';
  if (ariaLabel && COOKIE_ARIA_RE.test(ariaLabel)) return true;

  // Generic "cookie" id/class/aria-label: only treat as a banner when fixed/sticky or containing
  // explicit consent controls (never skip an article or recipe about cookies).
  const mentionsCookie = tokens.some((token) => COOKIE_WORD_RE.test(token)) || COOKIE_WORD_RE.test(ariaLabel);
  if (!mentionsCookie) return false;
  const textLen = el.textContent?.length ?? 0;
  const pCount = el.querySelectorAll?.('p').length ?? 0;
  if (textLen > 1200 || pCount > 3) return false;

  const win = el.ownerDocument?.defaultView;
  const pos = win ? win.getComputedStyle(el).position : '';
  if (pos === 'fixed' || pos === 'sticky') return true;

  const hasControl = !!el.querySelector?.('button, [role="button"], input[type="button"], input[type="submit"]');
  if (hasControl && CONSENT_TEXT_RE.test(el.textContent || '')) return true;
  return false;
}

/**
 * Identifies common non-article boilerplate widgets (cookie banners, newsletter signup walls,
 * share toolbars, related/recommended/read-next blocks, author promo cards) safely scoped so
 * primary article containers are never dropped.
 */
export function isBoilerplateElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (isCookieBanner(el)) return true;
  if (BOILERPLATE_PROTECTED_TAGS.has(el.tagName.toUpperCase())) return false;
  if (looksLikeArticleProse(el)) return false;
  if (el.matches?.(DOCS_CHROME_SELECTOR)) return true;

  const tokens = attrTokens(el);
  if (tokens.some((token) => !STATE_CLASS_PREFIX_RE.test(token) && BOILERPLATE_WIDGET_TOKEN_RE.test(token))) return true;

  const ariaLabel = el.getAttribute?.('aria-label') || '';
  if (ariaLabel && BOILERPLATE_ARIA_RE.test(ariaLabel)) return true;

  return false;
}

// --- Same-origin iframe helpers ------------------------------------------------------------------

function parseCssPx(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(trimmed);
  return match ? parseFloat(match[1]) : null;
}

function isTinyIframe(iframe) {
  const attrW = parseCssPx(iframe.getAttribute?.('width') || '');
  const attrH = parseCssPx(iframe.getAttribute?.('height') || '');
  if ((attrW !== null && attrW < MIN_IFRAME_SIZE) || (attrH !== null && attrH < MIN_IFRAME_SIZE)) return true;

  const inlineW = parseCssPx(iframe.style?.width || '');
  const inlineH = parseCssPx(iframe.style?.height || '');
  if ((inlineW !== null && inlineW < MIN_IFRAME_SIZE) || (inlineH !== null && inlineH < MIN_IFRAME_SIZE)) return true;

  const win = iframe.ownerDocument?.defaultView;
  if (win) {
    const style = win.getComputedStyle(iframe);
    const cssW = parseCssPx(style.width);
    const cssH = parseCssPx(style.height);
    if ((cssW !== null && cssW < MIN_IFRAME_SIZE) || (cssH !== null && cssH < MIN_IFRAME_SIZE)) return true;
  }

  if (typeof iframe.getBoundingClientRect === 'function') {
    const rect = iframe.getBoundingClientRect();
    const docRect = iframe.ownerDocument?.documentElement?.getBoundingClientRect?.();
    const laidOut = (rect.width > 0 || rect.height > 0) || ((docRect?.width ?? 0) > 0);
    if (laidOut && (rect.width < MIN_IFRAME_SIZE || rect.height < MIN_IFRAME_SIZE)) return true;
  }
  return false;
}

function isAdOrTrackingIframe(iframe) {
  const src = iframe.getAttribute?.('src') || '';
  if (src && SKIP_IFRAME_SRC_RE.test(src)) return true;
  const meta = [
    iframe.getAttribute?.('title'),
    iframe.getAttribute?.('aria-label'),
    iframe.getAttribute?.('name'),
    iframe.getAttribute?.('id'),
    iframe.getAttribute?.('class'),
  ].filter(Boolean).join(' ');
  return !!meta && SKIP_IFRAME_ATTR_RE.test(meta);
}

/**
 * Returns a same-origin iframe's `contentDocument` if accessible, or null (catching cross-origin
 * SecurityErrors and skipping cross-origin `src` URLs).
 */
export function accessibleIframeDocument(iframe) {
  if (!iframe || iframe.tagName !== 'IFRAME') return null;
  const parentDoc = iframe.ownerDocument;
  const parentOrigin = parentDoc?.location?.origin;

  if (!iframe.hasAttribute?.('srcdoc')) {
    const rawSrc = iframe.getAttribute?.('src')?.trim();
    if (rawSrc && !/^about:/i.test(rawSrc)) {
      try {
        const parsed = new URL(rawSrc, parentDoc?.location?.href || 'about:blank');
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
          && parentOrigin && parentOrigin !== 'null' && parsed.origin !== parentOrigin) {
          return null;
        }
      } catch {
        // Malformed src: let contentDocument check decide below.
      }
    }
  }

  try {
    const doc = iframe.contentDocument;
    if (!doc || !doc.body || doc.body.nodeType !== 1) return null;
    const frameOrigin = doc.location?.origin;
    if (parentOrigin && parentOrigin !== 'null' && frameOrigin && frameOrigin !== 'null' && parentOrigin !== frameOrigin) {
      return null;
    }
    return doc;
  } catch {
    return null;
  }
}

/** Whether `iframe` is a visible, non-tiny, non-ad same-origin frame with readable body access. */
export function isReadableIframe(iframe) {
  if (!iframe || iframe.tagName !== 'IFRAME') return false;
  if (isTinyIframe(iframe) || isAdOrTrackingIframe(iframe)) return false;
  return !!accessibleIframeDocument(iframe);
}

// The usual "visually hidden" pattern (sr-only, visually-hidden, cdk-visually-hidden…): kept for
// screen readers, clipped to nothing on screen. Chat sites put copies of a message's text, or labels
// such as "You said:", in these; read aloud they'd be heard twice, or heard where nothing shows.
export function isVisuallyHidden(style) {
  if (style.position !== 'absolute' && style.position !== 'fixed') return false;
  const clip = /^rect\((.*)\)$/.exec(style.clip || '');
  if (clip) {
    const [top, right, bottom, left] = clip[1].split(/[\s,]+/).map(parseFloat);
    if (right - left <= 1 && bottom - top <= 1) return true;
  }
  if (/^inset\((50|100)%\)$/.test(style.clipPath || '')) return true;
  const tiny = parseFloat(style.width) <= 1 && parseFloat(style.height) <= 1;
  return tiny && [style.overflow, style.overflowX, style.overflowY].some((value) => /hidden|clip/.test(value || ''));
}

/**
 * Picks the element that most likely holds the main article text, traversing open ShadowRoots
 * (skipping Tellry's #ai-reader-host). With `skipEditable`, text the visitor is typing (EDITABLE)
 * doesn't count towards it.
 */
export function findContentRoot(doc = document, { skipEditable = false, exclude = null, skipBoilerplate = false, skipElement = null, includeIframes = false } = {}) {
  const skipOptions = { skipEditable, exclude, skipBoilerplate, skipElement, includeIframes };
  const skipCache = new Map();
  const landmark = querySelectorAllDeep(doc, 'main, [role="main"]')
    .find((el) => isShown(el) && !inSkippedRegion(el, skipOptions, skipCache)) || null;
  const scores = new Map();
  let inLandmark = 0;

  const candidates = querySelectorAllDeep(doc.body, TEXT_BLOCKS);
  for (const block of candidates) {
    // Count each piece of visible page text once: skip navigation (e.g. a sidebar page tree),
    // hidden text (e.g. closed dialogs / closed <details>) and blocks containing other blocks (nested lists).
    if (composedClosest(block, NAVIGATION) || block.querySelector(TEXT_BLOCKS) || !isShown(block)) continue;
    if (skipEditable && composedClosest(block, EDITABLE)) continue;
    if (inSkippedRegion(block, skipOptions, skipCache)) continue;
    const len = block.textContent.trim().length;
    if (len < 40) continue;
    if (landmark && composedContains(landmark, block)) inLandmark += len;
    let el = composedParent(block);
    for (let depth = 0; el && depth < 3; depth++, el = composedParent(el)) {
      if (el.tagName === 'SLOT') {
        depth--;
        continue;
      }
      scores.set(el, (scores.get(el) || 0) + len / (depth + 1));
    }
  }

  // If a visible <main> holds a readable same-origin iframe with substantial text, count it too.
  if (includeIframes && landmark && inLandmark < 300) {
    for (const iframe of querySelectorAllDeep(landmark, 'iframe')) {
      if (!isShown(iframe) || inSkippedRegion(iframe, skipOptions, skipCache)) continue;
      const frameDoc = accessibleIframeDocument(iframe);
      if (frameDoc?.body) inLandmark += frameDoc.body.textContent.trim().length;
    }
  }

  // The page's own <main> landmark is the strongest hint, when it holds real text.
  if (landmark && inLandmark >= 300) return landmark;
  let best = null;
  let bestScore = 0;
  for (const [el, score] of scores) {
    if (score > bestScore) [best, bestScore] = [el, score];
  }
  // Prefer a semantic container that wraps the best candidate (keeps the article title).
  const semantic = best ? composedClosest(best, 'article, main, [role="main"]') : null;
  if (semantic && isShown(semantic) && !inSkippedRegion(semantic, skipOptions, skipCache)) return semantic;
  return best && bestScore > 500 ? best : doc.body;
}

// What's left out of the text besides what never is (SKIP_TAGS, hidden…), for text read without
// being chosen (a page, a chat; text.js callers name it):
//   skipEditable: text boxes (EDITABLE), such as a message being written;
//   skipClipped: visually hidden text (isVisuallyHidden);
//   skipBoilerplate: cookie consent overlays, newsletter walls, share toolbars, related widgets;
//   includeIframes: traverse readable same-origin iframes instead of skipping all <iframe> tags;
//   exclude: a selector for a site's own labels and buttons around its text (chat.js / site-rules.js);
//   skipElement: optional predicate (el) => boolean for site-specific exclusions.
// A selection reads what was chosen in a text box, so it leaves skipEditable and skipBoilerplate off.
function isSkipped(el, cache, options = {}) {
  if (cache.has(el)) return cache.get(el);
  let skip = false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'IFRAME') {
    if (!options.includeIframes || !isReadableIframe(el)) skip = true;
  } else if (SKIP_TAGS.has(tag)) {
    skip = true;
  }
  if (!skip) {
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) skip = true;
    else if (isClosedModal(el)) skip = true;
    else if (SKIP_ROLES.has(el.getAttribute('role'))) skip = true;
    else if (isOwnHost(el)) skip = true;
    else if (el.matches?.(COPY_CODE_SELECTOR)) skip = true;
    else if (options.skipEditable && isEditable(el)) skip = true;
    else if (options.exclude && el.matches?.(options.exclude)) skip = true;
    else if (options.skipBoilerplate && isBoilerplateElement(el)) skip = true;
    else if (options.skipElement && options.skipElement(el)) skip = true;
    else {
      const win = el.ownerDocument?.defaultView;
      // A display: contents element has no box, so checkVisibility() reports it hidden even though its
      // children show (ChatGPT wraps the whole conversation in one). Its children are checked instead.
      if (el.checkVisibility) {
        if (!el.checkVisibility({ visibilityProperty: true })
          && win?.getComputedStyle(el).display !== 'contents') skip = true;
      } else if (win) {
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') skip = true;
      }
      if (!skip && options.skipClipped && win && isVisuallyHidden(win.getComputedStyle(el))) skip = true;
    }
  }
  cache.set(el, skip);
  return skip;
}

/**
 * Whether `el` or an element around it (up to the document, crossing open ShadowRoots and slots)
 * holds text that isn't read. `cache` (a Map) may be shared by calls with the same options, for
 * elements with ancestors in common.
 */
export function inSkippedRegion(el, options = {}, cache = new Map()) {
  for (let at = el; at && at.nodeType === 1; at = composedParent(at)) {
    if (isHiddenInClosedDetails(at) || isSkipped(at, cache, options)) return true;
  }
  return false;
}

/**
 * A test for text nodes under `root` that the reading leaves out, as extractBlocks does with
 * `options` (the root itself is never tested, as there): for matching a sentence's words to the page
 * (word-ranges.js) without anchoring them in a hidden copy of the same text.
 */
export function unreadTest(root, options = {}) {
  const cache = new Map();
  return (node) => {
    if (!node) return true;
    if (isHiddenInClosedDetails(node)) return true;
    // Unslotted light-DOM text inside a host with an open shadow root is not rendered.
    if (node.parentElement?.shadowRoot && !node.assignedSlot) return true;
    for (let el = composedParent(node); el && el !== root; el = composedParent(el)) {
      if (isHiddenInClosedDetails(el) || isSkipped(el, cache, options)) return true;
      if (el.parentElement?.shadowRoot && !el.assignedSlot) return true;
    }
    return false;
  };
}

function blockAncestor(node, top, rootNode, cache) {
  let el = node.parentElement;
  while (el && el !== top && el.getRootNode() === rootNode) {
    let display = cache.get(el);
    if (display === undefined) {
      const win = el.ownerDocument?.defaultView;
      display = win ? win.getComputedStyle(el).display : 'block';
      cache.set(el, display);
    }
    if (!INLINE_DISPLAYS.has(display)) return el;
    el = el.parentElement;
  }
  if (el === top && el.getRootNode() === rootNode) return top;
  // Direct child of a ShadowRoot (no block Element wrapper inside it): use the host Element
  // so block.el is always an Element.
  if (rootNode && rootNode.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */ && rootNode.host) {
    return rootNode.host;
  }
  return top;
}

// The roots text is taken from: an element, or a list of elements or of { el, key } (a chat's
// messages, chat.js, each with the key that names it on the page, if it has one).
const rootsOf = (root) => (Array.isArray(root) ? root : [root])
  .filter(Boolean)
  .map((r) => (r?.el ? { el: r.el, key: r.key ?? null } : { el: r, key: null }))
  .filter(({ el }) => !!el);

/**
 * Collects runs of text nodes that belong to the same block element (and the same root tree:
 * Document, ShadowRoot, or same-origin iframe Document), under `root` (an element, or several:
 * see rootsOf; a block never runs from one into the next). `options`: see isSkipped.
 * Returns [{ el, text, pieces: [{ node, start }], root, key, rootNode, doc }] in composed order.
 */
export function extractBlocks(root, options = {}) {
  const skipCache = new Map();
  const displayCache = new Map();
  const blocks = [];

  for (const { el: top, key } of rootsOf(root)) {
    if (isOwnHost(top)) continue;
    const visitedDocs = new Set([top.ownerDocument]);
    const visitedSlotted = new WeakSet();
    let current = null;

    function addText(node, blockRoot) {
      if (!node.data) return;
      const whitespaceOnly = !node.data.trim();
      const rootNode = node.getRootNode();
      const doc = node.ownerDocument;
      const el = blockAncestor(node, blockRoot, rootNode, displayCache);
      const sameBlock = !!current && current.el === el && current.rootNode === rootNode && current.doc === doc && current.root === blockRoot;
      if (whitespaceOnly) {
        // Keep separating whitespace between inline elements in the same block (e.g.
        // <span>Hello</span> <span>world</span>) without starting a block on leading space.
        if (!sameBlock) return;
        current.pieces.push({ node, start: current.text.length });
        current.text += node.data;
        return;
      }
      if (!sameBlock) {
        current = { el, text: '', pieces: [], root: blockRoot, key, rootNode, doc };
        blocks.push(current);
      }
      current.pieces.push({ node, start: current.text.length });
      current.text += node.data;
    }

    function walkNode(node, blockRoot, isTop, iframeDepth) {
      if (!node) return;
      if (node.nodeType === 3 /* TEXT_NODE */) {
        addText(node, blockRoot);
        return;
      }
      if (node.nodeType !== 1 /* ELEMENT_NODE */) return;

      if (isOwnHost(node)) return;
      const tag = node.tagName.toUpperCase();
      if (tag === 'BR') {
        // <br>: the next line starts a new block, so its words don't run into this line's and the
        // reader pauses between them, as between paragraphs.
        current = null;
        return;
      }

      if (!isTop && isSkipped(node, skipCache, options)) return;

      // Same-origin <iframe>: opt-in via includeIframes. Never walk fallback childNodes of <iframe>.
      if (tag === 'IFRAME') {
        if (!options.includeIframes || iframeDepth >= MAX_IFRAME_DEPTH || !isReadableIframe(node)) return;
        const frameDoc = accessibleIframeDocument(node);
        if (!frameDoc?.body || visitedDocs.has(frameDoc)) return;
        visitedDocs.add(frameDoc);
        current = null;
        walkChildren(frameDoc.body, frameDoc.body, iframeDepth + 1);
        current = null;
        return;
      }

      // Closed <details>: only the first direct <summary> child is visible.
      if (tag === 'DETAILS' && !node.open) {
        const summary = firstDirectSummary(node);
        current = null;
        if (summary) walkNode(summary, blockRoot, false, iframeDepth);
        current = null;
        return;
      }

      // Open ShadowRoot: traverse the shadow tree instead of light-DOM children (which are visited
      // only where projected by <slot> elements, avoiding double-reading).
      if (node.shadowRoot) {
        current = null;
        for (const child of node.shadowRoot.childNodes) {
          walkNode(child, blockRoot, false, iframeDepth);
        }
        current = null;
        return;
      }

      // <slot>: traverse assigned flattened nodes in order (breaking blocks across non-contiguous
      // light-DOM nodes so Ranges never span unslotted siblings or cross root boundaries).
      if (tag === 'SLOT' && typeof node.assignedNodes === 'function') {
        const assigned = node.assignedNodes({ flattened: true });
        if (assigned.length) {
          current = null;
          let prev = null;
          for (const child of assigned) {
            if (visitedSlotted.has(child)) continue;
            visitedSlotted.add(child);
            if (prev && prev.nextSibling !== child) current = null;
            walkNode(child, blockRoot, false, iframeDepth);
            prev = child;
          }
          current = null;
          return;
        }
      }

      walkChildren(node, blockRoot, iframeDepth);
    }

    function walkChildren(parent, blockRoot, iframeDepth) {
      for (const child of parent.childNodes) {
        walkNode(child, blockRoot, false, iframeDepth);
      }
    }

    walkNode(top, top, true, 0);
  }

  return blocks.filter((b) => /[\p{L}\p{N}]/u.test(b.text));
}

/** Where a Range is on the page: its boundary points, to tell later whether the page moved them. */
export function anchorOf(range) {
  return { sc: range.startContainer, so: range.startOffset, ec: range.endContainer, eo: range.endOffset };
}

function locate(block, offset, preferEnd) {
  const { pieces } = block;
  for (let i = 0; i < pieces.length; i++) {
    const { node, start } = pieces[i];
    const end = start + node.data.length;
    if (offset < end || (preferEnd && offset === end) || i === pieces.length - 1) {
      return { node, offset: Math.min(Math.max(offset - start, 0), node.data.length) };
    }
  }
  return null;
}

export function splitSentences(text, lang) {
  const out = [];
  let segmenter;
  try {
    segmenter = new Intl.Segmenter(lang, { granularity: 'sentence' });
  } catch {
    segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  }
  // HTML source newlines collapse to spaces visually; keep 1:1 indices so Intl.Segmenter doesn't
  // split a sentence at an inline newline like </span>\n<em>.
  const flat = text.replace(/[\r\n]/g, ' ');
  for (const { segment, index } of segmenter.segment(flat)) {
    out.push({ start: index, end: index + segment.length });
  }

  // Re-join splits after common abbreviations ("Dr. Smith") and initials ("J. R. R. Tolkien").
  const merged = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const prevText = text.slice(prev.start, prev.end).trimEnd();
      const lastWord = (prevText.match(/(\S+)\.$/) || [])[1];
      if (lastWord && (ABBREVIATIONS.has(lastWord.toLowerCase()) || /^\p{Lu}$/u.test(lastWord))) {
        prev.end = s.end;
        continue;
      }
    }
    merged.push({ ...s });
  }

  // Very long sentences delay the first audio and bloat requests; split them at clause boundaries.
  const result = [];
  for (const s of merged) {
    let { start } = s;
    while (s.end - start > MAX_CHUNK) {
      const window = text.slice(start, start + MAX_CHUNK);
      const cut = Math.max(window.lastIndexOf('; '), window.lastIndexOf(': '), window.lastIndexOf(' — '), window.lastIndexOf(', '));
      const at = cut > MAX_CHUNK / 3 ? cut + 1 : window.lastIndexOf(' ');
      if (at <= 0) break;
      result.push({ start, end: start + at });
      start += at;
    }
    result.push({ start, end: s.end });
  }
  return result;
}

/**
 * Builds the reading list for the page, from `root` (see extractBlocks; `options` are its options
 * too). Returns [{ text, range, blockIndex, el, root, key, read, anchor }]: `root` and `key` say
 * which root (which chat message) the sentence came from, `read` the options it was read with, and
 * `anchor` where its Range was (anchorOf) when it was made.
 */
export function buildSentences(root, options = {}) {
  return sentencesOf(extractBlocks(root, options), options);
}

/**
 * The sentences of `blocks` (extractBlocks). `skipIncompleteLast`: drop the trailing run without a
 * full stop; with `lastBlockOnly`, only within the last block (a chat: the end of its last message,
 * which may still be being written, not lists without full stops before it). `dropped`, an array if
 * given, gets the sentences dropped.
 */
export function sentencesOf(blocks, { lang = 'en', skipIncompleteLast = true, lastBlockOnly = false, dropped = null, ...read } = {}) {
  const sentences = [];
  blocks.forEach((block, blockIndex) => {
    const fallbackDoc = block.doc ?? block.el?.ownerDocument;
    for (let { start, end } of splitSentences(block.text, lang)) {
      // Trim whitespace so the highlight hugs the words.
      while (start < end && /\s/.test(block.text[start])) start++;
      while (end > start && /\s/.test(block.text[end - 1])) end--;
      const text = block.text.slice(start, end).replace(/\s+/g, ' ');
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      const a = locate(block, start, false);
      const b = locate(block, end, true);
      if (!a || !b) continue;
      if (a.node.ownerDocument !== b.node.ownerDocument || a.node.getRootNode() !== b.node.getRootNode()) continue;
      const doc = a.node.ownerDocument ?? fallbackDoc;
      if (!doc) continue;
      const range = doc.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      sentences.push({ text, range, blockIndex, el: block.el, root: block.root ?? null, key: block.key ?? null, read, anchor: anchorOf(range) });
    }
  });

  if (skipIncompleteLast) {
    // Drop the trailing run of sentences without terminal punctuation: a sentence cut off at the
    // page boundary, plus any trailing chrome ("Next chapter") after it. Never drop everything.
    let keep = sentences.length;
    const lastBlock = sentences[keep - 1]?.blockIndex;
    while (keep > 0 && !isCompleteSentence(sentences[keep - 1].text) && (!lastBlockOnly || sentences[keep - 1].blockIndex === lastBlock)) keep--;
    if (keep > 0) {
      const cut = sentences.splice(keep);
      dropped?.push(...cut);
    }
  }
  return sentences;
}

/**
 * The sentences inside `selection` (a Range), for reading just the selected text: those it only
 * partly covers are cut to where it starts and ends, and those outside it are left out. A cut
 * sentence keeps its whole sentence's text (`whole`) and where in it the cut starts (`cutAt`), so
 * the same part of it can be found again when the page draws it anew (rebind.js).
 */
export function sentencesIn(sentences, selection) {
  const out = [];
  for (const sentence of sentences) {
    const { range } = sentence;
    let before;
    let after;
    try {
      // -1: the point is before the selection, 0: inside it (ends included), 1: after it.
      before = selection.comparePoint(range.startContainer, range.startOffset);
      after = selection.comparePoint(range.endContainer, range.endOffset);
    } catch {
      continue; // in another document or shadow tree
    }
    if (after < 0 || before > 0) continue; // ends before the selection, or starts after it
    if (before === 0 && after === 0) {
      out.push(sentence);
      continue;
    }
    const cut = range.cloneRange();
    if (before < 0) cut.setStart(selection.startContainer, selection.startOffset);
    if (after > 0) cut.setEnd(selection.endContainer, selection.endOffset);
    const unread = sentence.root ? unreadTest(sentence.root, sentence.read) : null;
    const text = readText(cut, unread).replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const cutAt = cutOffset(sentence, cut, text, unread);
    out.push({ ...sentence, text, range: cut, anchor: anchorOf(cut),
      ...(cutAt >= 0 ? { whole: sentence.text, cutAt } : { partialSelection: true }) });
  }
  return out;
}

// Where in `sentence`'s text the text of `cut` (part of its Range) starts, or -1 if that's unsure.
function cutOffset(sentence, cut, text, unread) {
  const whole = sentence.text;
  const { range } = sentence;
  const startCut = cut.startContainer !== range.startContainer || cut.startOffset !== range.startOffset;
  if (!startCut) return whole.startsWith(text) ? 0 : -1;
  const endCut = cut.endContainer !== range.endContainer || cut.endOffset !== range.endOffset;
  if (!endCut) return whole.endsWith(text) ? whole.length - text.length : -1;
  // Cut at both ends: after the text before the cut.
  const before = range.cloneRange();
  before.setEnd(cut.startContainer, cut.startOffset);
  const at = readText(before, unread).replace(/\s+/g, ' ').trimStart().length;
  for (const n of [at, at + 1, at - 1]) if (n >= 0 && whole.startsWith(text, n)) return n;
  const first = whole.indexOf(text);
  return first >= 0 && first === whole.lastIndexOf(text) ? first : -1;
}

// The text of `range` that's read: without what `unread` (unreadTest) leaves out, as the whole
// sentence's text is, so a cut sentence's words still match the page (word-ranges.js).
export function readText(range, unread) {
  if (!unread) return range.toString();
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3 /* TEXT_NODE */) return unread(root) ? '' : root.data.slice(range.startOffset, range.endOffset);
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node) || unread(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    text += node.data.slice(from, to);
  }
  return text;
}

/**
 * Index of the sentence containing (node, offset), or -1.
 * Unless `exact`, falls back to the first sentence after the point.
 */
export function sentenceAt(sentences, node, offset, { exact = false } = {}) {
  for (let i = 0; i < sentences.length; i++) {
    const r = sentences[i].range;
    try {
      if (r.comparePoint(node, offset) === 0) return i;
    } catch {
      // Different document/shadow tree/detached node.
    }
  }
  if (exact) return -1;
  // Fall back to the first sentence that starts after the point.
  for (let i = 0; i < sentences.length; i++) {
    try {
      if (sentences[i].range.comparePoint(node, offset) < 0) return i;
    } catch {}
  }
  return -1;
}
