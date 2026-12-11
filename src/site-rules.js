// Hostname-aware extraction rules for major non-chat websites (Notion, webmail, Reddit, GitHub,
// Wikipedia/MediaWiki, Substack, Medium, Stack Overflow/Stack Exchange, Hacker News).
//
// Each rule specifies how to pick the page's readable roots and which site-specific UI chrome
// selectors to skip, while leaving chat sites to chat.js untouched.

import {
  composedContains,
  composedParent,
  inSkippedRegion,
  isReadableIframe,
  querySelectorAllDeep,
} from './text.js';

function hostMatches(host, patterns) {
  if (!host) return false;
  for (const pattern of patterns) {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".wikipedia.org"
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

// The element `el` asks for if it holds any non-nested matches, else `el` itself.
function within(el, selector) {
  const found = [...el.querySelectorAll(selector)].filter(
    (inner, _, all) => !all.some((other) => other !== inner && other.contains(inner)),
  );
  return found.length ? found : [el];
}

function composedPathToDoc(node) {
  const path = [];
  for (let at = node; at; at = composedParent(at)) path.push(at);
  return path.reverse();
}

function compareComposedOrder(a, b) {
  if (a === b) return 0;
  if (a.getRootNode() === b.getRootNode() && a.ownerDocument === b.ownerDocument) {
    return a.compareDocumentPosition(b) & 4 /* FOLLOWING */ ? -1 : 1;
  }
  const pa = composedPathToDoc(a);
  const pb = composedPathToDoc(b);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
  const x = pa[i];
  const y = pb[i];
  if (!x) return -1;
  if (!y) return 1;
  if (x.getRootNode() === y.getRootNode() && x.ownerDocument === y.ownerDocument) {
    return x.compareDocumentPosition(y) & 4 /* FOLLOWING */ ? -1 : 1;
  }
  return 0;
}

function pruneAndOrder(elements, options, cache) {
  const seen = new Set();
  const kept = [];
  for (const el of elements) {
    if (!el || seen.has(el)) continue;
    seen.add(el);
    if (inSkippedRegion(el, options, cache)) continue;
    kept.push(el);
  }
  kept.sort(compareComposedOrder);
  return kept.filter((el) => !kept.some((other) => other !== el && composedContains(other, el)));
}

const RULES = [
  {
    name: 'notion',
    hosts: ['notion.so', '*.notion.so', 'notion.site', '*.notion.site'],
    // Notion renders document blocks as contenteditable elements; reading must keep them.
    skipEditable: false,
    exclude: [
      '.notion-sidebar',
      '.notion-sidebar-container',
      '.notion-topbar',
      '.notion-topbar-action-buttons',
      '.notion-overlay-container',
      '.notion-page-controls',
      '.notion-page-view-discussion',
      '.notion-discussion-button',
      '.notion-comment-bubble',
      '[class*="comment-bubble" i]',
      '.notion-help-button',
      '.notion-presence-container',
      '.notion-slash-menu',
      '[data-testid="slash-menu"]',
      '[class*="slash-command" i]',
      '.notion-block-controls',
      '.notion-selectable-halo',
      '.notion-collection_view-block [role="toolbar"]',
      '.notion-collection_view-block [role="tablist"]',
      '.notion-collection_view-block [role="button"]',
      '.notion-collection_view-block .notion-collection-view-select',
      '.notion-collection_view-block .notion-collection-view-controls',
      '.notion-collection_view_page-block [role="toolbar"]',
      '.notion-collection_view_page-block [role="tablist"]',
      '.notion-collection-view-controls',
      '.notion-table-view-add-row',
      '[aria-label="Add comment" i]',
      '[aria-label="Open comments" i]',
      '[aria-label="View all comments" i]',
    ].join(', '),
    roots(doc) {
      const contents = [...doc.querySelectorAll('.notion-page-content')];
      if (!contents.length) return [];
      const titles = [];
      for (const el of doc.querySelectorAll('.notion-page-block, .notion-frame h1, .notion-scroller h1, h1.notion-title')) {
        if (contents.some((c) => c.contains(el))) continue;
        if (contents.some((c) => el.contains(c))) {
          // .notion-page-block wraps both title and content: pick only the title node outside content.
          const heading = el.querySelector('h1, [data-content-editable-leaf], [placeholder="Untitled"]');
          if (heading && !contents.some((c) => c.contains(heading)) && !heading.closest('.notion-page-controls')) {
            titles.push(heading);
          }
          continue;
        }
        titles.push(el);
      }
      return [...titles, ...contents];
    },
  },
  {
    name: 'gmail',
    hosts: ['mail.google.com'],
    strictRoots: true,
    skipEditable: true,
    includeIframes: true,
    exclude: [
      '.gmail_quote',
      '.gmail_extra',
      '.gmail_quote_container',
      'blockquote.gmail_quote',
      '.yj6qo',
      '.ajR',
      '.ajU',
      '.amn',
      '.M9',
      '.aDh',
      '.Am.Al.editable',
      '[g_editable="true"]',
      '.G-atb',
      '.iH',
      '.aeN',
      '.nH.oy8Mbf',
      '.ae4',
      'table.F.cf.zt',
      'table[role="grid"]',
      '[role="grid"]',
      '.gH',
      '.gK',
    ].join(', '),
    roots(doc, options, cache) {
      for (const selector of ['.a3s.aiL', '.a3s']) {
        const found = pruneAndOrder([...doc.querySelectorAll(selector)], options, cache);
        if (found.length) return found;
      }
      const messages = [...doc.querySelectorAll('[data-message-id]')];
      if (messages.length) {
        return messages.flatMap((msg) => (msg.querySelector('.a3s') ? within(msg, '.a3s') : [msg]));
      }
      return [...doc.querySelectorAll('.ii.gt')];
    },
  },
  {
    name: 'outlook',
    hosts: ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft'],
    strictRoots: true,
    skipEditable: true,
    includeIframes: true,
    exclude: [
      '[role="listbox"]',
      '[role="tree"]',
      '[aria-label="Folder pane" i]',
      '[aria-label="Folders" i]',
      '[aria-label="Navigation pane" i]',
      '[aria-label*="Message list" i]',
      '[aria-label*="Compose" i]',
      '[data-testid*="compose" i]',
      '#divRplyFwdMsg',
      '.x_gmail_quote',
      '.gmail_quote',
      '[id*="appendonsend" i]',
      '.ms-CommandBar',
      '[data-testid="ReadingPaneHeader"]',
      '[aria-label*="Email actions" i]',
    ].join(', '),
    roots(doc, options, cache) {
      for (const selector of [
        '[aria-label*="Message body" i]',
        '[data-testid="ReadingPane"] [role="document"], .ReadingPaneContent [role="document"], [aria-label*="Reading Pane" i] [role="document"]',
        '[role="document"]',
        '.allowTextSelection',
      ]) {
        const found = pruneAndOrder([...doc.querySelectorAll(selector)], options, cache);
        if (found.length) return found;
      }
      return [];
    },
  },
  {
    name: 'protonmail',
    hosts: ['mail.proton.me', 'mail.protonmail.com'],
    strictRoots: true,
    skipEditable: true,
    includeIframes: true,
    exclude: [
      '.sidebar',
      '[data-testid="navigation-link"]',
      '[data-testid="message-list"]',
      '.items-column-list',
      '[data-testid="composer"]',
      '.composer',
      '.composer-container',
      '.protonmail_quote',
      'blockquote.protonmail_quote',
      '.gmail_quote',
      '[data-testid="message-header"]',
      '[data-testid="message-toolbar"]',
      '.message-header',
      '.message-header-extra',
    ].join(', '),
    roots(doc, options, cache) {
      for (const selector of [
        '[data-testid="message-content:body"]',
        '[data-testid="message-view-body-content"], .message-content',
        'iframe[data-testid="content-iframe"], iframe.message-iframe, iframe[title*="Email content" i], iframe[title*="Message" i]',
      ]) {
        const found = pruneAndOrder([...doc.querySelectorAll(selector)], options, cache);
        if (found.length) return found;
      }
      // Fallback: readable same-origin message iframe inside the main reading pane.
      return [...doc.querySelectorAll('main iframe, [role="main"] iframe, [data-testid="message-view"] iframe')]
        .filter(isReadableIframe);
    },
  },
  {
    name: 'reddit',
    hosts: ['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'sh.reddit.com'],
    skipEditable: true,
    exclude: [
      'shreddit-ad-post',
      'shreddit-comments-page-ad',
      'shreddit-comment-tree-ad',
      '[promoted]',
      '[is-promoted]',
      '.promotedlink',
      '.promoted',
      'shreddit-post-action-bar',
      'shreddit-comment-action-row',
      'faceplate-number',
      '[slot="credit-bar"]',
      '[slot="actionRow"]',
      '[slot="commentMeta"]',
      '[slot="commentAvatar"]',
      '[slot="post-flair"]',
      '[slot="overflow-menu"]',
      '[slot="next-reply"]',
      '[slot="more-comments-permalink"]',
      '[data-testid="action-bar"]',
      '[data-testid="post-action-bar"]',
      '[data-testid="comment-action-row"]',
      '.vote-widget',
      '.vote-controls',
      '.action-bar',
      '.award-bar',
      '.share-button',
      '.midcol',
      '.tagline',
      '.flat-list.buttons',
      '.side',
      '.sidebar',
      'right-sidebar-container',
      'reddit-sidebar-nav',
      'community-highlight-carousel',
      '.morecomments',
      '.morechildren',
      '.rank',
      '.domain',
      '.score',
      '.flair',
      '.linkflairlabel',
      '.userattrs',
      '.reportform',
      '.usertext-edit',
      '[aria-label*="upvote" i]',
      '[aria-label*="downvote" i]',
    ].join(', '),
    roots(doc) {
      // New Reddit (Shreddit web components with Shadow DOM / slots).
      const shreddit = querySelectorAllDeep(doc, 'shreddit-post, shreddit-comment')
        .filter((el) => !el.hasAttribute('promoted') && !el.hasAttribute('is-promoted') && !el.closest?.('shreddit-ad-post'));
      if (shreddit.length) return shreddit;
      // Old Reddit.
      const oldRoots = [
        ...doc.querySelectorAll('.thing:not(.promotedlink):not(.comment) p.title a.title'),
        ...doc.querySelectorAll('.thing:not(.promotedlink) .expando .usertext-body'),
        ...doc.querySelectorAll('.comment:not(.promotedlink) .usertext-body'),
      ];
      return oldRoots;
    },
  },
  {
    name: 'github',
    hosts: ['github.com', 'gist.github.com'],
    skipEditable: true,
    exclude: [
      '.blob-num',
      '.js-line-number',
      '[data-line-number]',
      '.diff-line-number',
      '.file-navigation',
      '.react-directory-row',
      '.comment-reactions',
      '.js-reactions-container',
      '[data-testid="reactions"]',
      '[aria-label="Reactions" i]',
      '[aria-label*="Add reaction" i]',
      '.timeline-comment-actions',
      '.js-comment-edit-history',
      '[data-testid="edit-history"]',
      'details.details-overlay',
      '.gh-header-sticky',
      '[data-testid="issue-metadata-sticky"]',
      '.sticky-content',
      '.js-preview-body',
      '.js-comment-form',
      '.comment-form-head',
      '.anchor',
      '.octicon',
      '.zeroclipboard-container',
      '.snippet-clipboard-content button',
    ].join(', '),
    roots(doc) {
      const titles = [
        ...doc.querySelectorAll('.gh-header-title .js-issue-title, [data-testid="issue-title"], .gh-header-show h1 .markdown-title'),
      ].filter((el) => !el.closest('.gh-header-sticky, [data-testid="issue-metadata-sticky"]'));
      const bodies = [];
      for (const issueBody of doc.querySelectorAll('[data-testid="issue-body"], [data-testid="issue-body-viewer"]')) {
        bodies.push(...(issueBody.querySelector('.markdown-body') ? within(issueBody, '.markdown-body') : [issueBody]));
      }
      for (const el of doc.querySelectorAll('.comment-body, .markdown-body')) {
        if (el.closest('.js-preview-body, .js-comment-form, #new_comment_field')) continue;
        bodies.push(el);
      }
      return bodies.length ? [...titles, ...bodies] : [];
    },
  },
  {
    name: 'wikipedia',
    hosts: [
      'wikipedia.org', '*.wikipedia.org',
      'wiktionary.org', '*.wiktionary.org',
      'wikisource.org', '*.wikisource.org',
      'wikibooks.org', '*.wikibooks.org',
      'wikiquote.org', '*.wikiquote.org',
      'wikinews.org', '*.wikinews.org',
      'wikiversity.org', '*.wikiversity.org',
      'wikimedia.org', '*.wikimedia.org',
    ],
    skipEditable: true,
    exclude: [
      '.mw-editsection',
      'sup.reference',
      '.reference',
      '.mw-cite-backlink',
      '.navbox',
      '.navbox-styles',
      '.vertical-navbox',
      '.sistersitebox',
      '.noprint',
      '.mw-jump-link',
      '.mw-indicators',
      '.mw-empty-elt',
      '.catlinks',
      '#catlinks',
      '.reflist',
      '.references',
      '.refbegin',
      '.mw-references-wrap',
      '.mw-references-columns',
      '.reference-accessdate',
      '.toc',
      '#toc',
      '.vector-toc',
      '#mw-panel-toc',
      '.infobox',
      '.ambox',
      '.tmbox',
      '.ombox',
      '.cmbox',
      '.mbox-small',
      '.metadata',
      '.shortdescription',
      '.hatnote',
      '.magnify',
      '#siteSub',
      '#contentSub',
      '.printfooter',
    ].join(', '),
    roots(doc) {
      const body = [...doc.querySelectorAll('#mw-content-text .mw-parser-output')];
      const content = body.length ? body : [...doc.querySelectorAll('#mw-content-text')];
      if (!content.length) return [];
      const heading = doc.querySelector('#firstHeading');
      return heading ? [heading, ...content] : content;
    },
  },
  {
    name: 'stackoverflow',
    hosts: [
      'stackoverflow.com', '*.stackoverflow.com',
      '*.stackexchange.com',
      'superuser.com', 'serverfault.com', 'askubuntu.com', 'mathoverflow.net', 'stackapps.com',
    ],
    skipEditable: true,
    exclude: [
      '.votecell',
      '.js-voting-container',
      '.post-taglist',
      '.post-signature',
      '.user-info',
      '#sidebar',
      '#hot-network-questions',
      '.js-post-menu',
      '.post-menu',
      '.comment-actions',
      '.comment-score',
      '.js-comment-flag',
      '.js-add-link',
      '.s-notice',
      '.js-post-editor',
      '#post-form',
      '.js-post-notice',
    ].join(', '),
    roots(doc) {
      const qaBodies = [...doc.querySelectorAll('.question .s-prose, .answer .s-prose')];
      const bodies = qaBodies.length
        ? qaBodies
        : [...doc.querySelectorAll('.s-prose')].filter((el) => !el.closest('#sidebar, .js-post-editor, #post-form'));
      if (!bodies.length) return [];
      const title = doc.querySelector('#question-header h1');
      return title ? [title, ...bodies] : bodies;
    },
  },
  {
    name: 'hackernews',
    hosts: ['news.ycombinator.com'],
    skipEditable: true,
    exclude: [
      '.age',
      '.navs',
      '.reply',
      '.votelinks',
      '.sitebit',
      '.hnuser',
      '.comhead',
      '.subtext',
      '.subline',
      '.noshow',
      '.votearrow',
      '.yclinks',
      '.pagetop',
      '.morelink',
      'form[action="comment"]',
    ].join(', '),
    roots(doc) {
      const parts = [
        ...doc.querySelectorAll('.fatitem .titleline'),
        ...doc.querySelectorAll('.fatitem .toptext'),
        ...doc.querySelectorAll('.commtext'),
      ];
      return parts;
    },
  },
  {
    name: 'substack',
    hosts: ['substack.com', '*.substack.com'],
    skipEditable: true,
    includeIframes: true,
    exclude: [
      '.subscription-widget-wrap',
      '.subscribe-widget',
      '.paywall',
      '.paywall-jump',
      '[data-testid="paywall"]',
      '.post-ufi',
      '.like-button-container',
      '.share-dialog',
      '.post-footer',
      '.recommendations',
      '.recommended-posts',
      '.related-posts',
      '.author-bio',
      '.byline-wrapper',
      '.captioned-button-wrap',
      '.subscribe-btn',
      '.share-btn',
      '[aria-label="Share" i]',
      '[aria-label*="Share this" i]',
      '[aria-label*="Share post" i]',
    ].join(', '),
    roots(doc) {
      const bodies = [...doc.querySelectorAll('.available-content .body.markup, .body.markup')];
      if (!bodies.length) return [];
      const titles = [...doc.querySelectorAll('h1.post-title, .post-header h1')];
      const subtitles = [...doc.querySelectorAll('h3.subtitle, .post-header .subtitle')];
      return [...titles, ...subtitles, ...bodies];
    },
  },
  {
    name: 'medium',
    hosts: ['medium.com', '*.medium.com'],
    skipEditable: true,
    exclude: [
      '[data-testid="audioPlayButton"]',
      '[data-testid="headerSocialShareButton"]',
      '[data-testid="footer"]',
      '[data-testid="recommended-stories"]',
      '[data-testid="author-card"]',
      '[aria-label="clap" i]',
      '[aria-label*="claps" i]',
      '[aria-label="responses" i]',
      '[aria-label*="responses" i]',
      '[aria-label="Share" i]',
      '[aria-label*="Share this" i]',
      '[aria-label*="Share story" i]',
      '[aria-label*="Bookmark" i]',
      '.metabar',
      '.postActions',
      '.js-postShareWidget',
      '.pw-multi-vote-count',
      '.recommended-posts',
    ].join(', '),
    roots(doc) {
      return [...doc.querySelectorAll('article')];
    },
  },
  {
    name: 'guardian',
    hosts: ['theguardian.com', 'www.theguardian.com'],
    skipEditable: true,
    exclude: [
      'gu-island',
      '[data-component="related-content"]',
      '[data-component="rich-link"]',
      '[data-component="share-modal"]',
      '[data-gu-name="onward"]',
      '[data-testid="most-viewed"]',
    ].join(', '),
    roots(doc) {
      return [...doc.querySelectorAll('article')];
    },
  },
  {
    name: 'arstechnica',
    hosts: ['arstechnica.com', 'www.arstechnica.com'],
    skipEditable: true,
    exclude: [
      '#most-read',
      '.most-read',
      '.listing-most-read',
      '.article-guts-footer',
      '.comments-area',
    ].join(', '),
    roots(doc) {
      return [...doc.querySelectorAll('article')];
    },
  },
  {
    name: 'devto',
    hosts: ['dev.to', 'www.dev.to'],
    skipEditable: true,
    exclude: [
      '.crayons-billboard',
      '.crayons-bb',
      '.body-billboard-container',
      '.below-post-bb',
      '.crayons-layout__comments-billboard',
      '[data-testid="billboard"]',
      '.crayons-article-actions',
      '.crayons-article__actions',
      '.multiple_reactions_aggregate',
      '.article-recommendations',
      '#comments',
    ].join(', '),
    roots(doc) {
      return [...doc.querySelectorAll('article#article-show-container, #article-show-container article, article.crayons-article')];
    },
  },
  {
    name: 'techcrunch',
    hosts: ['techcrunch.com', 'www.techcrunch.com'],
    skipEditable: true,
    exclude: [
      '[class*="event-promo" i]',
      '[class*="event-cta" i]',
      '.article-sidebar',
      '.rightrail-promo',
      '.wp-block-tc23-event-promo',
      '.wp-block-techcrunch-event-promo',
      '.wp-block-tc23-newsletter-signup',
      '.article-hero__share',
    ].join(', '),
    roots(doc) {
      return [...doc.querySelectorAll('.entry-content, main article, article')];
    },
  },
];

const SUBSTACK_RULE = RULES.find((r) => r.name === 'substack');

/**
 * The site extraction rule matching `location` (or custom-domain Substack DOM markers), or null.
 */
export function siteRule(location, doc = null) {
  const host = String(location?.hostname ?? '').toLowerCase();
  const matched = RULES.find((rule) => hostMatches(host, rule.hosts));
  if (matched) return matched;
  // Detect custom-domain Substack publications by their unmistakable markup.
  if (doc?.querySelector?.('meta[name="generator"][content*="Substack" i], .available-content .body.markup, .substack-post-inbox')) {
    return SUBSTACK_RULE;
  }
  return null;
}

/** How a matched site's text is read (options for text.js extractBlocks / findContentRoot). */
export function siteReadOptions(rule) {
  return {
    skipEditable: rule?.skipEditable ?? true,
    skipClipped: true,
    skipBoilerplate: rule?.skipBoilerplate ?? true,
    includeIframes: rule?.includeIframes ?? true,
    exclude: rule?.exclude ?? null,
  };
}

/**
 * The readable root elements for `rule` on `doc`, in composed order, filtered against skipped
 * regions and deduplicated so nested roots are never read twice.
 */
export function siteRoots(doc, rule, options = siteReadOptions(rule)) {
  if (!doc || !rule?.roots) return [];
  const cache = new Map();
  return pruneAndOrder(rule.roots(doc, options, cache), options, cache);
}
