# What this fork changes

Tellry is a fork of [swrdfish/Narro](https://github.com/swrdfish/Narro), the Chrome extension that
reads web pages aloud. It starts from the original's 1.3.1 release (commit `037cca7`) and brings the
cloud voices up to date: by late 2026, every model they offered was deprecated, and some had already
been shut down. The original project is unchanged by any of this. Problems with these changes belong
in [this fork's issues](https://github.com/jayjay181818/Tellry/issues); everything else belongs
upstream.

The OpenAI and Gemini changes were checked against the providers' documentation on 1 December
2026. The automated tests use synthetic data. [Cloud verification limits](#not-verified)
describes which behaviours still need a real account.

## Summary

### Tellry 3.1

Version 3.1 refreshes Tellry's visual polish across every surface and hardens the 3.0 architecture after adversarial audits and live multi-site testing:

- **Visual refresh across all surfaces** (`src/ui.css`, `src/popup.css`, `src/sidepanel.css`, `src/options.css`, `src/player.js`, `src/reader.css`, `src/welcome.css`, `src/queue.css`, `src/reading-display.css`, `src/voice-picker.css`, `src/listening-section.js`, `src/section-styles.js`): refined surface depth, Geist display headings, translucent frosted floating player, compact toolbar popup fitting within Chrome's 600 px height without scrolling, polished Side Panel reading typography, and refreshed demo video and Chrome Web Store artwork.
- **Parser, OCR & Docs hardening** (`src/zip-reader.js`, `src/pdf-ocr.js`, `src/ocr-engine.js`, `src/markdown-extract.js`, `src/docx-extract.js`, `src/html-blocks.js`, `src/doc-formats.js`, `src/google-docs-highlight.js`, `src/background.js`): backpressured bounded ZIP inflation, bundled PDF.js JPEG 2000/JBIG2 decoder fallbacks, strict pre-allocation OCR canvas caps, single-use tab+URL-bound screen-region OCR grants, serialized Reader document eviction, linear-time Markdown link scanning, OOXML hidden-text filtering, scientific superscript preservation, content-derived paste resume keys, and improved Google Docs canvas highlight tracking.
- **Privacy, sync, speech rules & live-site fixes** (`src/preferences.js`, `src/backup-section.js`, `src/positions.js`, `src/speech-rules.js`, `src/content.js`, `src/sidepanel.js`, `src/offscreen.js`, `src/site-rules.js`, `src/text.js`): local-only per-site overrides with backup restore consent gating, Incognito suppression and preview-free reading positions, drift-free word highlighting under speech rules, same-origin iframe highlighting, sleep-timer mid-fade renewal recovery, and live-site extraction fixes across major docs and newsrooms.

### Tellry 3.0

Version 3.0 brings six major additions alongside accessibility, onboarding, and audit fixes:

- **Google Docs reading & in-editor canvas highlighting** (`src/google-docs.js`, `src/google-docs-highlight.js`): reads the active Google Doc in place from Docs' plain-text export without saving a file, and highlights each spoken sentence directly on the visible Docs canvas via annotated SVG runs or cached local offline OCR (zero extra permissions).
- **Side panel listening hub** (`src/sidepanel.html`, `src/sidepanel.js`, `src/transcript-store.js`): persistent Chrome side panel with Now Playing controls, a live clickable sentence transcript stored only in session storage, the reading queue, and Continue Listening.
- **Broader website compatibility** (`src/site-rules.js`, `src/text.js`): traverses open Shadow DOM roots, slots, and same-origin iframes; adds site-aware selectors and chrome-skipping rules (cookie banners, newsletter forms, share bars) across major publishers, docs sites, and rich web apps.
- **More file formats in Reader view** (`src/doc-formats.js`, `src/zip-reader.js`, `src/epub-extract.js`, `src/docx-extract.js`, `src/markdown-extract.js`, `src/html-blocks.js`, `src/reader-files.js`): opens local EPUB, DOCX, Markdown, HTML, and plain text files (with drag-and-drop) plus pasted text/Markdown locally with zero external dependencies.
- **Offline OCR beyond Kindle** (`src/ocr-engine.js`, `src/ocr-text.js`, `src/ocr-capture.js`, `src/ocr-overlay.js`, `src/pdf-ocr.js`): extends the bundled Tesseract worker to scanned PDFs without a text layer, right-clicked images, and drag-selected screen regions, with one-click Reader view handoff.
- **Listening controls** (`src/speech-rules.js`, `src/sleep-timer.js`, `src/site-prefs.js`, `src/listening-section.js`): ReDoS-safe pronunciation and skip rules with a live Try-it preview, service-worker-resilient sleep timer with optional fade-out, per-site voice and speed overrides, and additional global keyboard shortcuts.

### A name of its own: Tellry, in 2.2

The fork had kept the original's name, Narro, and the original is listed on the Chrome Web Store
under it. To be listed too without the two being mistaken for each other, the fork is now Tellry.
Only what people see changes: the extension's name, its pages and messages, the site, the docs and
the release files (`tellry-<version>.zip`). Everything kept in the browser keeps its old names
(`narroPrefs`, `narro-secrets` and so on), so an update keeps settings, keys, usage and reading
positions, and the credit to Narro and its author stays in the licence, the README and the site.

### Usage and API keys across computers in 2.2

Each computer still counts only its own speech. Other computers' counts arrive whole, as a copy
of one computer's counts at one moment, from a usage file or from Chrome sync. They're kept apart
from this computer's, and a newer copy of a computer replaces the older one, so nothing is
counted twice. The usage page adds them up only to show **All computers**, and the spending limit
reads this computer's counts alone. In Chrome sync, each computer writes only its own items, its
counts compressed into at most three of Chrome's 8 KB items, at most every 15 minutes, and only
when they changed.

API keys can go to Chrome sync, but only as a keys file: encrypted on the computer with a
passphrase of at least 12 characters (longer than a file needs, since the copy sits in Google's
servers), written when asked and taken when asked. The key vault itself is unchanged.

### Theme colour in 2.2

**Display** has a theme colour: green (the default), teal, blue, purple, pink or graphite. It
colours what is on or active in the popup, the settings, the reader view and the player on the
page, and the logo. The setting holds only the name of a choice (`display.accent`); the colours
come from one table (`src/accent-colours.js`), each checked for contrast in the tests, so nothing
stored reaches a style sheet as it was stored. With green nothing is added anywhere: the pages,
the player and the icons are the packaged ones.

The toolbar icon is drawn in the colour by the service worker (`chrome.action.setIcon`), each time
it starts and whenever the colour changes, because Chrome forgets a drawn icon when the browser
restarts or the extension updates. The icon on the extensions page and in the store is the
packaged file and stays green. The highlight colours, the usage chart and the site keep their own
colours.

### Reader view, PDFs, word following, queue and MP3s in 2.0

The reader view extracts article or PDF text and displays it with adjustable type and spacing. On supported pages the player can mark the current word, tint the paragraph and show a reading ruler. The queue stores pages in reading order on this device and identifies pages that need site access.

MP3 export uses the selected voice. The quote expires after ten minutes. Tellry rechecks the price when the export starts and checks authorisation and the monthly spending limit as it works. An interrupted export can leave a playable file. Requesting a quote for the remaining clips lets you see the cost before continuing.

### Usage, spending, backups and sync in 1.9

Two new settings sections. **Usage & spend** counts each voice's speech by day, both what was made
and what was heard, and estimates its cost from the prices the model picker shows. A monthly limit
can warn, stop paid voices, or switch to a free fallback voice. Reading, prefetching, paid backup
voices and previews made by a paid voice are all checked against it, and if the check fails, nothing
goes to a paid voice. Tellry can't price a saved server, so one the reader hasn't marked Free is held
back by a limit set to stop or switch, like a paid voice.

**Backups & sync** saves preferences to a file, or keeps them in step through Chrome sync. Neither
carries API keys, usage, reading positions or how the key vault is set up; keys go only in a
separate file encrypted with a passphrase. Agreements to spend money stay with each computer: sync
never carries them, and a restore applies one that would spend more only when the reader ticks a
box listing it. [docs/data-api.md](docs/data-api.md) describes what is kept, where, and what may
leave the computer.

### Voice choices and backups in 1.8

The popup and full settings share a searchable voice chooser. Gemini's 30 built-in voices come
first, followed by Google's extended library when available. Readers can hear a sample before
choosing. Paid and unknown-cost automatic previews each require opting in.

The Fallbacks section saves up to three ordered voices. By default, switching to a paid or
unknown-cost backup requires approval before Tellry sends the passage. Kitten TTS 2 adds eight
languages with Nano and 16 with Mini, including Japanese. Its Japanese dictionary ships with
the extension, and the existing Nano 0.8 model and saved voice remain available.

### Reading controls in 1.7

The toolbar popup shows the current reading, voice and speed. With text selected, it offers to
read that selection. Both the popup and the on-page player can jump to a paragraph. Use the
player's previous and next buttons to move by sentence. Move the player using its handle, or
minimise it to leave more of the page visible. The full settings page groups the engine choices,
reading preferences, saved keys and keyboard controls.

An error card offers actions for the reported problem, such as unlocking a key in settings.
**Copy details** uses a fixed set of diagnostic fields so a reader can share the report without
including their text, address, custom voice or the provider's response.

### Changes across releases

| Change | Why |
|---|---|
| Current OpenAI and Google speech models | The models the original shipped with are being retired. |
| OpenAI Realtime support | OpenAI's replacement speech models use a different API from the speech endpoint. |
| OpenAI GPT-Live, tried and removed | It records each passage in real time before playing it, costs more and reads less exactly. See [GPT-Live](#gpt-live-not-offered). |
| Cost per minute in the model picker | The models differ in price by a factor of eight. |
| Models retire and prices rise on schedule | So the picker stays right without a new release. |
| Whole paragraphs for the Realtime models | One request per paragraph, up to 1,000 characters, instead of four sentences or 400 characters: better intonation and fewer sessions. |
| Read just the selection | A toolbar button and a right-click item read only the highlighted text, then stop. |
| Google Docs in the editor | The editor draws the document on a canvas, so the page held only menus. The Read button now reads Docs' own plain-text download of the open document. See [Google Docs](#google-docs). |
| Hardened workflows | Releases are built without a write token, verifiable, and noted from the changelog. See [Workflows](#workflows). |
| Update notice | An unpacked copy never updates itself. About once a day it asks GitHub for the fork's newest release and says when one is out. See [Update notice](#update-notice). |
| Windows build fix | The build wrote broken paths on Windows. |
| Wider `.gitignore` | Keeps credentials and local files out of commits. |
| Local server: your own voice names | For servers that don't list their voices ([issue #1](https://github.com/swrdfish/Narro/issues/1)). See [Local server](#local-server). |
| No store button or badge | This fork isn't on the Chrome Web Store. The README's "Add to Chrome" button and store badge are removed, and [Install](README.md#install) explains how to load the built `dist` folder as an unpacked extension. They return if a version is published. |

## The models

The ElevenLabs picker includes Eleven v4 and v4 Turbo. A saved Turbo v2.5 selection moves to Flash v2.5.
ElevenLabs lists both v4 model IDs for Text to Speech in its [November 23 release notes](https://elevenlabs.io/docs/changelog/2026/11/23).
ElevenLabs bills by character. Its published approximations are about $0.08 per minute for v4
and $0.04 per minute for v4 Turbo. [ElevenLabs speech models and pricing](https://elevenlabs.io/text-to-speech-api)

The four in-browser engines use a file manifest with pinned upstream revisions, byte sizes and
SHA-256 checksums. An idle worker releases the loaded model while preserving the download cache.
Cloud and saved-server credentials have their own encrypted or session-only storage. During an
upgrade, Tellry migrates existing credentials and continues to use the selected engine and voice.

| Engine | Model | Status on 1 December 2026 |
|---|---|---|
| OpenAI | `gpt-realtime-2.1-mini`, `gpt-realtime-2.1` | Released 6 July 2026. Realtime API only. The new default is the mini. |
| OpenAI | `gpt-4o-mini-tts` | Deprecated; shuts down 6 January 2027, when it leaves the picker. |
| OpenAI | `tts-1`, `tts-1-hd` | Removed: deprecated, same shutdown date. |
| Google Gemini | `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts` | Released 22 September 2026. |
| Google Gemini | `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts` | Removed: shut down on 18 December 2026. |

Saved settings follow: a choice of a removed model moves to its replacement, and the choice of
`gpt-4o-mini-tts` moves to the default on the day it shuts down.

## Google Gemini

The request is the one the original made (`generateContent` with a prebuilt voice); only the model
IDs changed. The 3.8 models answer with a complete WAV file where the earlier ones sent bare samples,
so the code now keeps a WAV as it is and only wraps samples that arrive without a header.

## OpenAI Realtime

`gpt-realtime-2.1-mini` and `gpt-realtime-2.1` don't use the speech endpoint. Each passage is read
in a short session of its own over a WebSocket:

1. The API key buys a temporary key from `POST /v1/realtime/client_secrets`, because a browser can't
   send headers with a WebSocket. The temporary key travels in the socket's subprotocols, as OpenAI's
   browser example does.
2. The session is configured for audio output only, with no listening and no turn taking.
3. The passage is added as the user's message, a response is requested, and the audio chunks that
   arrive are joined into one WAV file.

OpenAI accepts each temporary key only once, so every session buys its own. A key that OpenAI
reports as used or invalid is replaced on the retry.

Each request is a whole paragraph, up to 1,000 characters, so the voice carries a paragraph as one
thought. A longer paragraph is split at sentence ends into parts of about equal length; paragraphs
are never joined. Other voices keep requests of up to four sentences or 400 characters. Starting
or jumping still begins with two single sentences, so speech starts quickly.

These models have ten voices, where the speech endpoint has thirteen: `fable`, `nova` and `onyx` are
not available, so the voice list follows the chosen model and an unavailable voice becomes `marin`.
The model reads by request rather than by design: OpenAI says instructions "are not guaranteed to be
followed", so a passage may occasionally be reworded.

## GPT-Live (not offered)

OpenAI's `gpt-live-1.1` and `gpt-live-1` are voice models built for conversation, with 18 regional
voices the Realtime models lack. An earlier version of this fork offered them, asking the model to
read each passage in a WebRTC session of its own. They were removed because, for reading aloud:

- **They're slow.** The model speaks each passage in real time, and the extension can only play it
  once the model has finished and gone quiet, so reading kept falling behind and pausing to buffer.
- **They cost more.** GPT-Live bills by session time ($0.05 a minute, at least 15 seconds a
  session), including connecting and waiting for quiet: roughly $0.06–0.08 a minute of listening,
  against $0.024 for `gpt-realtime-2.1-mini`.
- **They read less exactly.** A conversational model asked to read may reword or add words.

A saved GPT-Live choice moves to `gpt-realtime-2.1-mini`, and a voice only GPT-Live had moves to
`marin`. The code is in the history before this change, with two fixes it needed in Chrome: a muted
`<audio>` element so Web Audio hears the remote track, and only sound, not silence, restarting the
wait for the end of a reading.

## Costs in the picker

Each cloud model shows what a minute of speech costs under its name, on the provider's standard paid
tier. The figures are in the `cost` section of `src/models.json`, with the date each later price
starts, and the picker shows the one in force:

| Model | Per minute | Per hour |
|---|---|---|
| Gemini 3.8 Flash-Lite TTS | $0.009 | $0.54 |
| Gemini 3.8 Flash TTS | $0.0135 | $0.81 |
| `gpt-4o-mini-tts` | about $0.0144, an estimate | about $0.86 |
| `gpt-realtime-2.1-mini` | $0.024 | $1.44 |
| ElevenLabs v4 Turbo, Flash v2.5 | about $0.04, an estimate | about $2.40 |
| `gpt-realtime-2.1` | $0.0768 | $4.61 |
| ElevenLabs v4, v3, Multilingual v2 | about $0.08, an estimate | about $4.80 |

Both Gemini prices double on 1 January 2027. OpenAI publishes no per-minute rate for
`gpt-4o-mini-tts`, so its figure applies the Realtime rate of 20 audio tokens a second, and says so.
Google lists both Gemini models as free of charge on its free tier, within that tier's limits.

ElevenLabs bills the text sent, not the audio: $0.08 per 1,000 characters for v4, v3 and
Multilingual v2, and $0.04 for v4 Turbo and Flash v2.5. Its own pages put 1,000 characters at about
a minute of speech, so the picker shows that figure as an estimate, with the rate and the pace on a
second line:

> About $0.08 a minute ($4.80 an hour), an estimate<br>
> $0.08 per 1,000 characters, at about 1,000 a minute

Each ElevenLabs price in `models.json` keeps both figures: `perMinute`, the estimate shown, and
`per1kCharacters`, the rate billed, which is the one to use for working out what was spent. A price
with only `per1kCharacters` shows just the rate; the picker never works out a figure a minute that
the file doesn't give, and a price with neither shows nothing.

## Retirement dates

`SHUTS_DOWN` in `src/settings.js` holds the date a model stops working. From that day the picker
leaves it out, and a saved choice of it becomes the engine's default model. `RETIRED_MODELS`, in the
same file, maps models that are already gone to their replacements.

## Local server

The Local server engine had a free-text Voice box with suggestions only from servers that offer
`/v1/audio/voices`, and a Model dropdown filled from `/v1/models`. A misspelt voice showed up only
as an error after reading started, and a model the server didn't list couldn't be chosen.

- **Voices**: a new field for the server's voice names, separated by commas. A blend such as
  `af_bella+af_sky` is one name, and so is a name in square brackets or double quotes, commas and
  all: `[af_bella,af_sky]`, as servers built on the Kokoro library (LocalAI, say) write a blend
  ([issue #1](https://github.com/swrdfish/Narro/issues/1)).
- **Voice blends** (2.1): each saved server can say how it joins the voices in a blend, with `+`
  (Kokoro-FastAPI) or with commas (the Kokoro library), and a blend written the other way is
  rewritten on the way out (`local-server.js` `serverVoice`): weights become repeats for commas (at
  most 10 of a voice), and repeats become exact weights for `+`. A weight that isn't a number above
  nothing leaves the voice as written. It shows once a blend is listed or chosen, and is kept with
  the server only when set, as its cost is. A server that answers a blend Tellry could write the
  other way with HTTP 400, 404, 422 or 500 gives the error Tellry's own code `voice-blend`, decided
  from the voice sent and the status, never the server's words, unless that server has already
  spoken with that blend since Tellry started. Test server then offers the other way in one click,
  trying it without saving it, and sets it only if the server reads with it; a test still under way
  when another server is shown is dropped. The player's card opens Voices in Settings. After a 400,
  404 or 422 no backup voice takes over for what is a setting to change; after a 500, which a
  failing server gives too, a backup reads on (fallback reason `blend`) and its card says what to
  check.
- **Voice** is now a dropdown: the saved voice (if neither list has it, so it's never changed
  unasked), then your names, then any the server reports that you didn't type.
- **Model** is a text box that suggests the server's models, so any name can be entered.
- **Lookups** send the API key when one is set, give up after 5 seconds, and an older lookup's answer
  is dropped when the address or key changes. An address that doesn't answer clears the old server's
  names.
- **Error text**: FastAPI servers' plain-text `detail` and validation lists now appear in the
  player's message, not just the status code.
- **Editing the voice list** doesn't restart the sentence being read or empty the clip cache; for
  the local server only the address, model and voice count. For every engine, changing the API key
  mid-reading no longer restarts the sentence either.

### Servers on other computers, and Test

- **Any address.** The server can be on another computer on your network, or behind an https://
  address, not just this computer. Chrome asks once for access to the server's host, any port,
  when you choose the engine, read with it or test it. That's possible because the extension can
  now ask for access to any `http://` or `https://` host. It only ever asks for the one in the
  server's address. Being optional, it shouldn't add a warning when the extension is installed or
  updated (not yet checked).
- **Test server** (on the settings page, not in the popup): it saves, asks for access if needed,
  checks the server answers within 5 seconds, then has it speak one sentence, allowing up to two
  minutes for a model that is still loading, and plays it. It makes one attempt, so a wrong voice
  or model shows the server's own message at once. A timer shows while it waits, and pressing the
  button again cancels it.
- `scripts/mock-speech-server.mjs` is a stand-in server for the tests and for trying the settings
  without a real one.

### Saved servers

- **Several servers, or models, saved and switched between.** Each saved server has a name, address,
  API key, model, voice list and its own chosen voice. The settings page has a **Server** list with
  **Add server** (a copy of the current one, so the same server with another model is one change)
  and **Delete**.
- **In the popup**, the Server list appears once there's more than one, next to Voice, with a
  **Manage servers** link to the settings page. Setting servers up happens on the settings page.
- **How it's stored:** `settings.localServer` is still the server in use, so reading works as before.
  The saved servers sit beside it in `settings.localServerProfiles`, with `activeLocalProfile`.
  The first time the settings page opens, the server in use becomes the first saved server. If a
  version of Tellry without saved servers changed the server in use meanwhile, that change wins.
- **An open settings tab follows changes made elsewhere**, such as a switch in the popup, so it
  can't later save the old server back over it.
- **What each costs, said by the reader.** The settings page's **Cost** is Unknown, Free or Paid.
  It's stored on the saved server as `cost: 'paid'`, or `cost: 'free'` with `costAt`, the address
  it was said for (`serverEndpoint`); Unknown stores neither. Free counts only while the saved server
  in use is still at that address and `settings.localServer` points there too (`serverCost` in
  `src/local-profiles.js`); otherwise the server is Unknown. Paid stays whatever the address. A
  changed address takes Free away wherever it's made: on the page, in another tab, by a restore,
  through Chrome sync, or by a version of Tellry without saved servers. Backups and sync never carry
  the cost, and a server added (a copy included) starts Unknown. The Cost is on the full settings
  page only; the popup's **Manage servers** link goes there.

This completes the design reviewed for issue #1.

## Google Docs

Docs' editor draws a document on a canvas. The page holds Docs' menus, toolbar and outline, but
none of the document's text, so Tellry used to read the menus. On a document open in the editor
(`docs.google.com/document/d/…`, with or without an account slot such as `/u/1/`), the existing
**Read** button now reads the document instead. `src/google-docs.js` does the work, and
`content.js` reads it the way it reads a Kindle page: sentences without places on the page.

- **Where the text comes from.** Docs' own plain-text download (File › Download › Plain text),
  `/document/d/<id>/export?format=txt`, fetched by Tellry's script in that tab with the tab's
  cookies for `docs.google.com`. Docs redirects it to a one-time address on
  `*.googleusercontent.com`, which allows the request. No new permission is needed: the script runs
  in the tab through `activeTab`, as on any page. The document's tab (`tab=`), a link-sharing key
  (`resourcekey=`) and `authuser=` are carried over from the address. Playback uses your selected voice. Chrome does not create a download file.
- **What isn't read.** Only an answer with status 200, from `docs.google.com` or
  `*.googleusercontent.com` over HTTPS and typed `text/plain`, is read. A sign-in page, an HTML
  error or a redirect anywhere else gets a card in Tellry's own words, with no offer of another
  voice. Refused (401/403), missing (404/410), busy (429), Docs' problem (5xx), no connection and
  no answer within 30 seconds each have their own words. A document whose owner turned off
  downloading for viewers can't be read, and the card says so.
- **Limits.** Up to 4 MiB of text, which is hours of reading. A longer document is read up to the
  last whole line within the limit, and the player says it's reading the first part.
- **What's left out.** Comments: the download marks them `[a]`, `[b]`… in the text and lists them at
  the end. Both are taken out, but only when the list is in order (a, b, … z, aa…) and the text
  before it contains a marker for each listed comment. Anything else is left as
  it is. A footnote (`[1]`…) after the list ends it. Bullets and list numbers aren't read,
  so "1." isn't heard as a sentence of its own. Lines without a letter or digit, such as rules, are
  skipped. Table cells are read one by one.
- **While it reads.** Play, pause, previous and next, speed, the position bar, jumping to a paragraph
  from the bar or the popup, and resuming where you stopped all work. The saved place is kept per
  document and tab (`gdoc:<id>:<tab>`), whichever address it's open at. The text is downloaded when
  reading starts. Stop forgets it, so the next Play reads any edits. Pressing Stop while the text is
  on its way cancels the download, and a late answer is dropped.
- **Another tab of the document.** Docs changes the address without loading a page. If another tab
  opens while the text is on its way, that tab is read instead. If one opens while reading, the
  address is checked every second and before each sentence, so reading stops and says another tab
  (or document) is open. Play then reads that one.
- **Highlighting on the canvas.** `src/google-docs-highlight.js` aligns each spoken sentence onto visible `.kix-page-paginated` containers inside a `pointer-events: none` closed Shadow DOM overlay, respecting the reader's sentence highlight colour, `forced-colors: active`, and auto-scroll preference. Tier 1 uses Docs' annotated-canvas `<svg><rect aria-label="…">` geometry immediately when present. When Docs renders plain canvas tiles (the default), Tier 2 reads untainted same-origin `canvas.kix-canvas-tile-content` tiles and indexes word boxes locally with Tellry's bundled Tesseract worker (`ocr-page-image`), caching per tile by a 32×32 canvas thumbnail signature so edits or zoom changes invalidate automatically. No extra permissions, clipboard hooks, or Docs settings changes are required. **Side panel** also shows a live clickable transcript, and **Open in reader view** shows the same text with full word highlighting. **Start from…** shows the document's paragraphs on the player's bar, and **Read selection** explains that Docs draws selections on the canvas.
- **Reader view and Save as audio** use the same download, with the document's name from the tab's
  title (without " - Google Docs").
- A document published to the web (`/document/d/e/…/pub`) and the `/mobilebasic` view have their
  text on the page and are read like any page.

## Update notice

`src/update-check.js` decides, `src/update-frame.js` asks, and the popup (a line under its footer)
and the settings page (a banner over every section, and **Updates** under Shortcuts & help) show it.

- **Who asks.** Only a copy whose manifest has no `update_url`: unpacked, from a release zip or a
  build. A store copy shows its version and says the browser keeps it up to date, nothing else.
- **When.** Never the day a version first opens (an install or an update starts its day then), then
  at most once a day, when the popup or the settings page opens, under the lock
  `narro-update-check`. The time is stored before GitHub is asked, so a check that fails or hangs
  also waits a day. `settings.notifyUpdates` (synced like other preferences) turns the automatic
  check and the notice off; it's read again under the lock, so a check waiting its turn obeys it.
  **Check now** asks at once, switch on or off, and says what it found beside the button without
  touching "Not now".
- **From where.** The request is made by `update-frame.html`, a sandboxed page the popup or the
  settings page frames for the check and then removes. Its origin is opaque, so Chrome sends
  `Origin: null`. From an extension page it would send `Origin: chrome-extension://<id>`, and an
  unpacked copy's ID comes from the folder it's loaded from: the same on every check, so able to tie
  them together. The sandbox's content security policy allows connections to `api.github.com` only.
- **What's sent.** `GET https://api.github.com/repos/jayjay181818/Tellry/releases/latest` with
  `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, `cache: 'no-store'`, no headers of Tellry's
  own and a 10-second time-out. GitHub's API allows any origin, so no host permission is needed.
  GitHub sees the address and browser, as with any request.
- **What's kept.** Only the tag, when it's `v?N.N.N` and the answer says outright that the release is
  neither a draft nor a pre-release. The release page's address is made from a constant and that
  tag, never taken from the answer. An answer is written only by the check whose time is still
  stored, so one overtaken by a later check (the clock moved back, or Check now) is dropped. "Not
  now" puts off that version; a newer one shows again, and putting off an older one on another page
  never lowers it.
- **Experimental releases** are published as GitHub pre-releases (see [Workflows](#workflows)), so
  the notice never offers one.

## Workflows

- **Test** runs on pull requests and on pushes to `master`, once per change, with a read-only token.
- **Release** builds and tests in a job that can only read, with no token kept in its checkout, and
  a separate job with no install step publishes. Each release gets the zip, `SHA256SUMS.txt` and a build provenance attestation, and
  its notes are the version's section of `CHANGELOG.md`; it stops if that section is missing. A
  version whose heading there says experimental is published as a pre-release, so GitHub keeps the
  previous release as the latest, and its notes start by saying so. Run by hand, it's a dry run
  that publishes nothing.
- **Landing page** runs only in the original repository, whose site it publishes.
- **Dependencies install without running their install scripts** (`npm ci --ignore-scripts`). The
  tests and build don't need them, the output is identical, and one of them, onnxruntime-node's,
  failed on GitHub's Linux machines trying to download GPU files the extension never uses.
- **Every action is pinned to an exact commit,** with its version in a comment, and Dependabot
  proposes updates monthly.

## Dependencies

`package.json` overrides two packages that the in-browser voices' library pins to versions with
known security flaws, which Dependabot can't update past the pin:

- `sharp` to 0.35.6 or later (pinned to 0.34). The library only uses it when running in Node.js.
- `tar` to 8.0.4 or later (pinned to 7 through `onnxruntime-node`). Only `onnxruntime-node`'s install
  script uses it, and that still works with `tar` 8.

The extension never loads either, and the built extension is unchanged with the overrides.

## Build fix

`build.mjs` rewrites three library paths so the extension loads its WebAssembly and OCR files
locally. The patterns only matched forward slashes, so on Windows the rewrite was skipped. They now
match either separator.

## Tests

`npm test` covers the new request and session flows against stand-ins for the network and the
socket, plus the settings migration, the cost text and the date logic. The dummy
keys in the tests (`sk-test`, `sk-or-test`) are not real.

## Not verified

- **The OpenAI Realtime connection over a whole page.** `gpt-realtime-2.1` read a passage in Chrome,
  then failed on the next over a reused temporary key. Buying a key per session fixes that in the
  tests, but a full page hasn't been read against OpenAI since.
- **The local server changes against a real server.** They were checked with unit tests, and by
  running the built settings page in Chrome (outside the extension, with stand-ins for its APIs)
  against a mock server. The popup and the extension's permission prompt weren't exercised. What
  Kokoro-FastAPI's `/v1/audio/voices` returns, and the status and text it gives for an unknown
  voice, are assumed, not observed.
- **Voice blends against LocalAI.** LocalAI's answer to a `+` blend (an HTTP 500 that it couldn't
  download a voice file of that name) is taken from a user's report, and comma blends were checked
  only against a stand-in that answers that way (`mock-speech-server.mjs --blends comma`).
- **Google Docs signed in.** The built extension read and canvas-highlighted a public document signed out, in a
  throwaway headless Chrome 155 profile (`scripts/smoke-google-docs.mjs dist --live`): Play, canvas highlight overlay, reader view and the export's text all worked without creating a download file. A private document, a signed-in or
  second account (`/u/1/`), a document with several tabs (`tab=`; on the one-tab document tried,
  any `tab=` gave the same text), a link-sharing key and a document whose owner turned off
  downloading weren't tried live. If signed-in downloads go by another route, reading fails with the
  "check the internet connection" card.
- **How the download writes comments and footnotes.** This comes from a third-party description
  (2017), not from a document of Tellry's own. If it's wrong, comments are read aloud. The
  document's own text is left out only where it looks exactly like that list: lines at the end
  starting [a], [b]… in order, after text that has an [a] mark.

## Adding a model or changing a price

- Add the model to its engine in `src/models.json`, and a cost entry under `cost` in the same file.
  A price that starts later gets a `from` date. A provider that bills per character, like
  ElevenLabs, gets `per1kCharacters` beside its `perMinute` estimate.
- If the model needs a voice the others lack, add it in `src/settings.js`; `openaiVoicesFor` decides
  which voices a model has.
- If the provider gives a shutdown date, add it to `SHUTS_DOWN`.
- Check the providers' pricing pages when you touch the `cost` section.

## Sources

- [OpenAI: deprecations](https://developers.openai.com/api/docs/deprecations)
- [OpenAI: text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech)
- [OpenAI: Realtime over WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets)
- [OpenAI: pricing](https://developers.openai.com/api/docs/pricing)
- [Gemini API: deprecations](https://ai.google.dev/gemini-api/docs/deprecations)
- [Gemini API: speech generation](https://ai.google.dev/gemini-api/docs/speech-generation)
- [Gemini API: pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [ElevenLabs: API pricing](https://elevenlabs.io/pricing/api)
- [ElevenLabs: Text to Speech API](https://elevenlabs.io/text-to-speech-api), for its approximation a minute
- [ElevenLabs: models](https://elevenlabs.io/docs/overview/models)
