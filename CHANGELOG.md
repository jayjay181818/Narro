# Changelog

What changed in each version of Tellry, a fork of [Narro](https://github.com/swrdfish/Narro) (called Narro here up to 2.1.0). Versions up
to 1.3.1 are the original project's; see its releases for those. [FORK_CHANGES.md](FORK_CHANGES.md)
explains the fork's changes in more depth.

## 3.1.0 (11 December 2026)

- **UI visual refresh across every surface**:
  - Refined shared surface tokens, borders, tactile shadows, `Geist` display headings, and cohesive green live-status indicators in both light and dark themes (keeping all six theme accent colours, WCAG 2.1 AA contrast, and `forced-colors` support).
  - Compacted the **toolbar popup** so every action, utility tool, reading queue, voice, speed, per-site bar, and sleep timer fits comfortably inside Chrome's 600 px popup height with zero scrolling — both idle and while reading — with zero layout shift.
  - Upgraded the **floating player** with a translucent frosted-glass surface, layered elevation, and a calmer tonal **Start from…** button so Play/Pause stays the unmistakable primary focal point.
  - Polished the **Side panel listening hub** (elevated Now Playing header, pill speed controls, subtle green **Following** indicator, smoother multi-line active transcript highlight, and elevated Continue Listening cards), **Settings** (sidebar hairline divider, elevated engine cards, cohesive green checkboxes and calmer row Delete controls under Listening), **Reader view** (frosted bar and dashed file dropzone), and **Welcome onboarding**.
- **Refreshed store assets & demo media**: Regenerated the silent demo video (`docs/demo.mp4`), posters, README screenshots, Open Graph preview, and Chrome Web Store artwork using the refreshed Tellry 3.1 UI.
- **Parser, OCR & document hardening**:
  - Inflates EPUB and DOCX ZIP entries through bounded backpressured 4 KB slices so oversized entries stop immediately before exceeding memory caps.
  - Bundled PDF.js's OpenJPEG and JBIG2 non-WASM decoder fallbacks (with licences) so JPEG 2000 and CCITT Group 4 scanned PDFs render reliably for offline OCR, and enforced canvas edge and pixel limits strictly before allocation.
  - Added PNG/JPEG header dimension probing and browser-side region cropping for high-DPI/8K screen OCR captures, single-use tab+URL-bound grants for screen-region OCR requests, and serialized Reader document session storage eviction.
  - Made Markdown link/image parsing linear-time, filtered Word hidden text (`w:vanish`) in DOCX files, preserved scientific/numeric superscripts (such as `10 m²`) in HTML and EPUB extraction, honoured UTF-16/UTF-8 BOMs for plain text files, added content-derived resume keys for pasted/local Reader documents, and fixed Google Docs canvas tile-budget accounting and repeated one-word sentence advancement.
- **Privacy, sync, speech rules & playback fixes**:
  - Kept per-site overrides local-only (never synced to Chrome sync) and gated backup restores that add paid or unknown-cost per-site voices behind explicit opt-in.
  - Stopped storing page sentence preview snippets in saved reading positions, suppressed position and session transcript persistence in Incognito tabs, and masked Incognito page titles as `"Private page"`.
  - Eliminated word-highlighting and progress drift when pronunciation or skip rules alter spoken text, and fixed whitespace handling next to closing quotes and apostrophes.
  - Added live speed controls and OCR source support in the Side panel, same-origin iframe `CSS.highlights` and injected styles, mid-fade sleep-timer renewal volume recovery, synchronous `chrome.sidePanel.open()` in Welcome onboarding, and protected an active reading tab's transcript/state from being overwritten by idle or pick-mode tabs.
- **Live multi-site extraction improvements**: Refined site rules and content filtering for cleaner reading across GitHub Issues/PRs, MDN, web.dev, Kubernetes docs, Ars Technica, DEV.to, TechCrunch, The Guardian, and Wikipedia references.

## 3.0.0 (10 December 2026)

- **Google Docs reading with in-editor highlighting**: Press **Read this document** while a Google Doc is open to hear it in the same tab without saving a file. Pause, resume, speed, and paragraph jumps work as usual, comments and list markers are skipped, and Google's download restrictions apply. Tellry now highlights the current sentence directly on the visible Docs canvas (using annotated SVG runs when present, or local offline OCR on the visible canvas tile with zero extra permissions) and scrolls smoothly with the editor. You can also follow along in the **Side panel** live transcript or open the document in **Reader view**.
- **Side panel listening hub**: Open Tellry's persistent Chrome side panel from the toolbar popup or the right-click menu (**Open Tellry side panel**). See Now Playing controls, follow a live clickable sentence transcript (click any sentence to jump straight there), manage your reading queue, and jump back into saved pages with **Continue listening**.
- **Broader website compatibility**: Reads text inside open Shadow DOM trees, slots, and same-origin iframes; adds site-aware rules for major newsrooms, Wikipedia, Substack, Medium, GitHub, Reddit, Notion, Gmail, Outlook, and documentation sites; automatically skips cookie banners, newsletter sign-up widgets, sticky headers, and share bars.
- **More file formats in Reader view**: Open local **EPUB**, **DOCX**, **Markdown**, **HTML**, and **plain text** files directly in Reader view (including drag-and-drop), or paste text or Markdown straight in with headings and structure preserved.
- **Offline OCR beyond Kindle**: Recognise text entirely on your computer with Tellry's bundled Tesseract engine (no network or CDN requests):
  - **Scanned PDFs**: PDFs without a text layer in Reader view offer local page-by-page OCR.
  - **Screen region OCR**: Choose **Read screen region (OCR)** from the popup or right-click menu, drag over any area of the tab, and hear it aloud or open it in Reader view.
  - **Image OCR**: Right-click any image on a page and choose **Read text in image**.
- **Listening controls** (**Settings → Listening**):
  - **Pronunciation & skip rules**: Replace words or acronyms before speech, optionally skip URLs, bracketed citations (`[1]`), or parentheticals, and preview changes live with **Try it** without altering the page.
  - **Sleep timer**: Pause or stop automatically after 5, 10, 15, 30, 45, or 60 minutes (with optional gentle fade-out and +5 min extend), or at the end of the current paragraph or page. Survives service-worker restarts.
  - **Per-site voice & speed overrides**: Save a custom speed or voice for individual sites from the popup or **Settings → Listening**, respecting host permissions, key locks, and spending limits.
  - **Global shortcuts**: Adds optional **Stop reading** and **Read selected text aloud** commands at `chrome://extensions/shortcuts`.
- **Accessibility, onboarding & performance**: WCAG 2.1 AA focus/contrast and Windows High Contrast (`forced-colors`) improvements across every surface, responsive 320 px floating player wrapping, dedicated Voice Previews controls in Settings, a Quick-start guide (**Settings → Shortcuts & help**), and explicit ONNX/Transformers session and tensor disposal when local voice models unload.
- **Reliability & security fixes**:
  - Pressing Play after pausing between paragraphs continues from the next clip instead of replaying the previous paragraph.
  - System voices (`chrome.tts`) clear Chrome's paused state before speaking a new sentence, preventing Play or jumping after a pause from stalling.
  - Closing or reloading a tab mid-synthesis no longer starts an extra un-stoppable (or billable) clip.
  - Raising your monthly spending limit mid-month resets warnings so each new limit gets its own 80% warning and limit-reached notice.
  - Chrome sync keeps non-syncable saved servers (such as addresses missing `http://`) instead of deleting them or spreading invalid edits to other computers, and backups report any left-out server.
  - Fixed an MV3 offscreen creation race when concurrent speech and OCR requests start together, and stopped paused tabs from reconnecting the MV3 keepalive port in an idle loop.

## 2.2.0 (7 December 2026)

- This fork is now **Tellry**, so it can be listed on the Chrome Web Store without being mistaken for the original Narro, which is listed there already. Updating a copy you already have keeps your settings, keys, usage and reading positions. A copy installed from the Chrome Web Store is a separate extension and starts empty: bring your data across with a backup and an API keys file (**Backups & sync**) and a usage file (**Usage & spend**). Release files are now `tellry-<version>.zip`.
- **Theme colour**: under **Display**, choose green, teal, blue, purple, pink or graphite for Tellry's buttons and switches, the player on the page, the reader view and the logo. The toolbar icon changes with it. Green is the default. The highlight colours for the sentence, paragraph and word are separate and stay as you set them. The colour is part of backups and of Chrome sync.
- **Usage & spend** can show what you used on all your computers. Download a usage file and merge it on another computer, which works in any Chromium browser, including ones without Chrome sync. Or turn on **Also sync usage** under **Backups & sync** to share counts through Chrome sync. Choose **All computers** or **This computer** to see either. Each computer's counts are kept apart and added up only for showing; the spending limit still counts each computer alone. Name this computer, and forget another, under **Other computers**.
- **API keys in Chrome sync**: put your keys in Chrome sync, encrypted on this computer with a passphrase of at least 12 characters, and take them on another computer with the same passphrase. Google holds only the encrypted copy. Nothing goes automatically: a key changed later is sent when you put the keys there again. Turning sync off and deleting the synced copy removes them too.
- Chrome sync only reaches copies of Tellry that share an extension ID: copies installed from the Chrome Web Store do, while copies loaded unpacked from different folders don't. Browsers without Google sync, such as Helium, keep synced data on the computer; use the usage and keys files there.
- Fixed: pressing Stop while the voice was getting ready could still send that sentence (possibly to a paid voice), and a stopped reading queue started its page once the page finished loading. Both now stay stopped.
- Fixed: on Chrome 116 to 123, cloud voices, the server test and voice lists failed before sending anything.
- Fixed: a saved server's key goes only to the address it's kept for, even if the server is changed while a sentence is being prepared.
- Fixed: turning sync off said this computer's usage was deleted from Chrome sync even when Chrome refused; it now says so and tries again. A usage copy dated in the future can no longer freeze another computer's counts. Deleting the synced copy also deletes every computer's usage and any keys put there.
- Hardened: only Tellry's own pages can drive its background audio page, player events and the reader view; Chrome sync storage is closed to page scripts.
- Downloaded backups, keys files and usage files are now named `tellry-…`. Files made before still import.
- The privacy policy now says that each cloud request carries that provider's key, that some system voices are online voices, that Kindle pages are captured as an image to recognise their text, and that PDFs are fetched with your cookies for their site.

## 2.1.0 (7 December 2026, experimental)

- Local servers: a name in square brackets or double quotes keeps its commas in the Voices list, so a blend for LocalAI and other servers built on the Kokoro library, such as `[af_heart,bf_emma]`, is one voice. `+` blends for Kokoro-FastAPI work as before.
- Each saved server has a **Voice blends** setting, shown once a blend is listed: send blends as written, joined with `+`, or joined with commas. Narro rewrites a blend written the other way and keeps its proportions.
- If a server turns a blend down, **Test server** offers to try the other way in one click, and sets **Voice blends** only if that works. The player says the server may write blends the other way and opens Voices in Settings. After an error 500, which a failing server gives too, a backup voice still reads on, and its card says what to check.
- Narro tells you when a new version is out. A copy loaded from a release zip or a build asks GitHub for the newest version number about once a day, when you open the popup or the settings page, though never on the day it's installed or updated. The popup shows a line and the settings page a notice, with what's new and how to update. **Not now** hides it until a newer version comes out. GitHub sees your IP address and browser, as any website does; Narro sends nothing else, not even its extension ID. Turn it off, or check at once, under **Updates** in **Shortcuts & help**. A copy installed from a store updates itself and never asks. Experimental releases aren't announced.
- **Send feedback or report an issue**, in **Shortcuts & help**, opens forms for a bug report or an idea, which ask for the details that help.

## 2.0.1 (5 December 2026)

- On Discord, ChatGPT, Claude and Gemini, automatic reading follows message text and skips unsent drafts, hidden copies and chat controls. Select text explicitly to read part of a draft.
- Sentence and word highlights follow the conversation when a site redraws a message. If the passage changes or disappears, Narro pauses so you can choose where to resume. Auto-scroll follows the text inside the message pane.

## 2.0.0 (3 December 2026)

- Follow each spoken word and choose colours for the word, sentence and paragraph. Use a reading ruler or dim the surrounding text. Word timing uses the voice's timing data where available and estimates it for other recorded speech.
- Open articles and text-based PDFs in reader view. Adjust the typeface, text size, line length and spacing. Atkinson Hyperlegible and OpenDyslexic are included. Open a PDF from a website or choose a file on your computer. Scans without a text layer and password-protected documents need a readable copy.
- Add pages to the reading queue, reorder them and play them in sequence. The queue stays on this device between browser sessions. You can grant site access for a skipped page and try it again.
- Choose **Save as audio…** in the popup to make an MP3. Review the quote before synthesis. Paid and unknown-cost voices ask for agreement. Each new clip is checked against the spending limit. If an export stops partway, you can save the finished portion and request a fresh quote for the rest.
- Backups and optional Chrome sync now include reading display preferences. Queue entries, documents, quotes and MP3s stay outside preference backups and sync.

## 1.9.0 (3 December 2026)

- The player names the fallback voice that is reading, including when fallback notices are turned off.
- **Usage & spend** in the settings counts the speech each voice made and how much you heard, by
  day and voice, with an estimated cost. Download the counts as CSV, or delete them. Previews a
  voice makes count too.
- Set a monthly spending limit. When it's reached, Narro can warn you, stop paid voices, or switch
  to a free fallback voice. Paid previews, prefetching and paid backup voices are held to the limit
  too, and a paid backup the limit would refuse is skipped rather than offered. Set to stop or
  switch, the limit holds back saved servers you haven't marked Free as well. If the limit can't
  be checked, nothing is sent to a paid voice, and the player says so with a way to retry.
- Set what a saved server costs: **Cost** in **Settings → Voices** is Unknown until you choose Free
  or Paid. Free holds only for the address it was set for; a changed address, whether edited, restored
  or synced, makes the server Unknown again. A server you add starts Unknown. The cost stays on this
  computer: backups and Chrome sync never carry it, and can't mark a server free.
- **Backups & sync**: download your preferences to a file and restore them, or keep them in step
  with Chrome sync. Saved servers go only when you choose. A restore leaves paid previews, asking
  before paid backups and your spending limit as they are unless you tick the box that lists those
  changes. Backup voices and anything that agrees to spend never sync.
- Export API keys to a file encrypted with a passphrase, and import them on another computer. A
  server's key goes only to a server at the address it was entered for.

## 1.8.0 (3 December 2026)

- Search voices from the popup, player or settings. Gemini's 30 built-in voices appear first,
  with Google's extended voice library available using your key. Filter by language and accent
  where the catalog provides them.
- Preview voices before choosing one. Free voices can preview automatically. Paid voices and
  local servers with unknown costs have separate opt-ins for automatic previews.
- Choose up to three fallback voices. When a voice fails, the player can continue at the same
  sentence and asks before using a paid or unknown-cost backup by default.
- Choose Kitten TTS 2 Nano in eight languages or Mini in 16. Both offer 4-bit and 8-bit weights.
  Mini reads Japanese using a dictionary bundled with the extension. Existing Nano 0.8 voices
  stay available. Non-English Piper voices use the multilingual phonemizer too.
- English in-browser voices now get their pronunciations from the same eSpeak NG as the other
  languages, whose exact source ships with each release. British English is unchanged. US English
  says the vowel in words like "four", "more" and "board" as in "horse", as current eSpeak NG does.
- English playback with Kokoro, Piper and Kitten Nano 0.8 works on Chrome 116 again. The old
  pronunciation library could leave these voices waiting for audio. Kitten TTS 2 also benefits
  when it encounters a word outside its dictionary.
- Pausing as audio starts or resumes keeps your place. Resuming uses the existing clip.
  Opening the popup during a seek shows the latest reading position.
- Pressing **Lock now** while a vault setting is being saved locks the keys when that save finishes.
- Supertonic and Piper preview the chosen language. The chooser names the Kitten model alongside
  its voice.

The extension is the `narro-1.8.0.zip` download. The separate
`narro-espeak-source-1.8.0.tar.gz` archive contains the source and build scripts for the bundled
pronunciation engine. Both downloads have SHA-256 checksums and GitHub build attestations.

## 1.7.0 (3 December 2026)

- If you change voices or switch saved servers while Chrome is asking for access, granting the
  earlier request no longer switches you back.
- The on-page player can be dragged or moved with the arrow keys from its handle. Pressing the
  handle opens **Position**, to put it at the bottom centre or in a corner, where it stays when the
  window changes size. Its place is saved immediately for each host name, including when you leave
  the page straight after a move. Double-click or Home forgets it for that site. It can be minimised to a play
  button that shows how much has been read.
- A position bar under the player is split into the page's paragraphs, for web pages, selections
  and Kindle. Clicking a part, or moving along it with the arrow keys and pressing Enter, reads from
  the start of that paragraph. Previous and next still step one sentence. The popup can jump to a
  paragraph too.
- When a voice fails, a card says what happened and offers what can be done: try again, open the
  settings, or switch to a free voice that runs on this computer. **Copy details** copies a short
  bug report of known facts only (Narro and Chrome versions, the engine, a listed model or voice,
  the kind of problem and HTTP status). It never includes keys, addresses, server messages, saved
  names or what you're reading.
- A new popup for reading: read the page or just the selection (with its word count and reading
  time), pause, stop, jump to the start of any paragraph, and change the voice, its model, the
  saved server and the speed. When something stops a voice (no key, locked keys, access Chrome
  hasn't given), the popup says so and offers the way out.
- A full settings page in a tab, with sections for Voices, Reading, API keys and Shortcuts & help.
  Voice engines are cards that say what each costs (from the chosen model's price, and for
  ElevenLabs its rate per 1,000 characters), whether it works offline and what it downloads; a
  local server's cost is shown as unknown. The arrow keys move between the cards and Space or Enter
  chooses one, so looking never asks Chrome for access. API keys lists every saved key, without
  showing it, with Delete. Feedback now goes to the fork's issues.

## 1.6.0 (3 December 2026)

- Pin the downloads for Kokoro, Supertonic, Piper and Kitten to specific revisions. Narro checks
  each file against its bundled SHA-256 before loading it, including previously cached files.
- Release the in-browser model after five idle minutes. The full settings page lets you change
  the delay or keep the model loaded. The next passage uses the cached model files.
- Add Eleven v4 and Eleven v4 Turbo. The picker shows their rates of $0.08 and $0.04 per
  1,000 characters alongside estimates per minute based on 1,000 characters of narration.
  Prices and scheduled changes wrap in the picker. Existing Turbo v2.5 selections move to Flash v2.5.
- The picker updates prices and removes retired models at local midnight or when settings reopen
  after sleep. It keeps the dropdown open and preserves edits in progress.
- Move provider and saved-server keys out of speech preferences. Keys can be remembered on this
  device, kept for one browser session, or encrypted with a passphrase.
- The project website directs readers to the fork's release ZIP and explains unpacked installation.
  The site no longer loads the original project's analytics.

## 1.5.0 (1 December 2026)

### Added

- **Local server: saved servers.** Save several servers, or the same server with different models,
  each with its own name, voice list and chosen voice, and switch between them from the popup's
  **Server** list. Set them up on the settings page with **Add server** and **Delete**.
- **Local server: servers on other computers.** The server can be on another computer on your
  network, or at an https:// address. Chrome asks once for access to its address.
- **Local server: Test server**, on the settings page. It checks the server answers, has it speak a
  sentence and plays it, or shows the server's own error, such as an unknown voice.

### Fixed

- Saved settings can no longer reach the built-in object prototypes (found by CodeQL), and a retry
  never waits more than 10 seconds, whatever a server asks for.
- Dependencies with security alerts updated: `puppeteer-core` 25, and `sharp` and `tar` overridden to
  fixed versions. None of them is part of the built extension.

### Changed

- Releases are built by GitHub from the repository's code, with a checksum file and a provenance
  attestation, and their notes come from this changelog.

## 1.4.0 (1 December 2026)

The first release of this fork.

### Added

- **Read just the selection.** Select text, then press **Read selection** in the toolbar popup (the
  main button changes when text is selected) or right-click → **Read selection aloud**. Narro reads
  exactly what's highlighted, even outside the main article, stops at its end, and leaves the
  page's saved position alone.
- **The 2026 speech models.** OpenAI's `gpt-realtime-2.1-mini` (the new default) and
  `gpt-realtime-2.1`, and Google's Gemini 3.8 Flash TTS and Flash-Lite TTS.
- **Cost per minute in the model picker**, with the date each later price starts.
- **Models retire on schedule.** A model past its shutdown date leaves the picker, and a saved choice
  moves to its replacement. `tts-1` and `tts-1-hd` move to `gpt-realtime-2.1-mini`, and
  `gpt-4o-mini-tts` goes on 6 January 2027.
- **Local server: your own voice names.** A Voices field takes the names your server accepts,
  separated by commas (a blend such as `af_bella+af_sky` counts as one), and Voice is now a dropdown
  of those and any the server reports. Model is a text box, so any model name can be entered.

### Changed

- **The Realtime models read a whole paragraph per request,** up to 1,000 characters, so a paragraph
  is spoken as one thought. Longer paragraphs are split at sentence ends into parts of about equal
  length. Other voices keep requests of up to four sentences or 400 characters.
- **New default voices:** Leda for Gemini 3.8 Flash TTS (the Gemini engine and OpenRouter), and marin
  for the OpenAI Realtime models. A voice you've already chosen is kept.
- **Local server:**
  - Voice and model lookups send the API key when one is set, and give up after 5 seconds.
  - Error messages show the server's own text, such as an unknown voice.
  - Editing the voice list or an API key no longer restarts the sentence being read.
- **Install from an unpacked build.** This fork isn't on the Chrome Web Store. See
  [Install](README.md#install).

### Fixed

- **OpenAI Realtime stopped after the first passage** with "Ephemeral token already used". Each
  session now gets its own temporary key, as OpenAI requires.
- **The popup's settings were off-centre and cut off on the right** when a long model name was
  chosen.
- **The build wrote broken paths on Windows.**

### Removed

- **OpenAI's GPT-Live models.** For reading aloud they were slower, dearer and less exact than the
  Realtime models. A saved GPT-Live choice moves to `gpt-realtime-2.1-mini`. See
  [FORK_CHANGES.md](FORK_CHANGES.md#gpt-live-not-offered).
