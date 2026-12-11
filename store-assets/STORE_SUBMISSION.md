# Tellry — Chrome Web Store submission copy

## Store listing

**Category:** Productivity (Accessibility is also a reasonable alternative)

**Short description**

Read the current webpage aloud with natural AI or on-device voices, with sentence highlighting and resume.

**Detailed description** (plain text; paste as is)

```text
Tellry reads the web page you're on aloud in a natural voice and highlights each sentence as it's spoken, so you can listen, follow along, or look away and keep going. Use a voice that runs entirely in your browser (a one-time model download, then no text leaves your computer, and no account), or a cloud voice with your own API key.

LISTEN TO ANY PAGE
• Click the Tellry icon and press Read this page. Tellry finds the article and skips menus, sidebars and footers.
• Each sentence is highlighted as it's read, and the page scrolls to keep it in view.
• Sentences are voiced together, with short pauses between headings and paragraphs, so it sounds like someone reading rather than a list of sentences.
• Pick where to start: click Start from… and choose a sentence, select text and right-click Read aloud from here, or Alt-click (Option-click on a Mac) any sentence while reading.
• Tellry remembers your place on each page and picks up where you left off.

EASY TO CONTROL
• A small player on the page: play/pause, previous and next sentence, and speed from 0.5× to 3× without changing the voice's pitch. Drag it anywhere; it remembers where you put it.
• Keyboard keys while the player is showing: Alt+Shift+R to play or pause, Alt+Shift+← and → to move between sentences, Alt+Shift+S to stop. Tellry takes no keys from other pages or apps.
• Control reading from any tab with the toolbar popup. A red ▶︎ on the icon shows which tab is reading, and it keeps reading when that tab is in the background.
• If a voice service fails, the player says what went wrong, with a Retry button.

VOICES THAT RUN IN YOUR BROWSER
No account, no API key, and the text never leaves your computer. Each model downloads once and then works offline.
• Kokoro: natural English voices, the default (92 MB download on CPU, 326 MB with WebGPU).
• Supertonic 2: 10 voices in English, Spanish, French, Portuguese and Korean (263 MB).
• Piper: voices in many languages, including German, French, Spanish, Italian, Portuguese and Hindi (63–121 MB per voice).
• Kitten TTS 2: small, quick voices in several languages.
They use about 500 MB to 1 GB of memory while reading. Kokoro and Supertonic use your graphics card through WebGPU when it's available. The settings show the exact download and memory for your choice.

CLOUD VOICES, WITH YOUR OWN KEY
• OpenAI's speech models, with style instructions such as "calm audiobook narration".
• ElevenLabs, with the voices in your own library.
• Google Gemini text-to-speech voices.
• OpenRouter: one key for speech models from many providers.
• Or any OpenAI-compatible speech server on your own computer, such as Kokoro-FastAPI.
• Your computer's built-in system voices work too (some are online voices, marked as such).

MORE WAYS TO READ
• Side panel listening hub: keep Now Playing, a live clickable sentence transcript (click any sentence to jump there), your reading queue, and Continue Listening open beside any tab.
• Google Docs: press Read on an open Google Doc to hear it in place without saving a file, with in-editor sentence highlighting on the canvas.
• Reader view and local documents: open articles, text-based or scanned PDFs (with on-device OCR), local EPUB, DOCX, Markdown, HTML, and plain text files, or pasted text in a clean layout with adjustable typeface, size, spacing and line length. Atkinson Hyperlegible and OpenDyslexic are included.
• Offline OCR beyond Kindle: right-click any image to read text inside it, or drag over any screen region to recognise and read it aloud completely offline.
• Broader site support: reads content inside Shadow DOM trees and same-origin iframes while skipping cookie banners, newsletter widgets, and page chrome.
• Listening controls: add pronunciation and skip rules (optionally skip URLs, citations or parentheticals), set a sleep timer (timed with optional fade-out, end of paragraph or end of page), and save per-site speed or voice overrides.
• Reading queue: add pages and links, then hear them in order. Chrome asks for access to each site the first time.
• Follow each word as it's spoken, dim the rest of the page or add a reading ruler, and choose the highlight colours.
• Save as audio: make an MP3 of an article or document with the voice you chose, after seeing what it will cost.
• Usage counts and a monthly spending limit for paid voices. They stay on your computer unless you choose to sync the usage counts.
• A theme colour for Tellry's own controls, player and toolbar icon.

KINDLE CLOUD READER
Tellry can read the book page you have open in Kindle Cloud Reader: it recognises the text on your computer, reads it with your chosen voice and turns to the next page. It never saves, copies or exports book text. English only for now. Tellry is not affiliated with or endorsed by Amazon.

PRIVATE BY DEFAULT
• With an in-browser voice, nothing you read leaves your computer.
• With a cloud voice, only the text you ask Tellry to read is sent, and only to the provider you chose, using your own key.
• API keys stay in your browser, and leave it only when you ask: encrypted with your passphrase, in a file or in Chrome sync.
• No accounts, no analytics, no servers of our own.
Privacy policy: https://jayjay181818.github.io/Tellry/privacy.html

FREE AND OPEN SOURCE
Tellry is free and open source: its own code is MIT-licensed, and some bundled components (eSpeak NG and a port of phonemizer) are GPL-3.0-or-later. Source code for every version, including those components: https://github.com/jayjay181818/Tellry/releases. Tellry is an independent fork of the open-source Narro by swrdfish, and isn't made or endorsed by Narro's author.
```

## Assets to upload

- `tellry-promo-440x280.png` — required small promo tile (440×280).
- `tellry-reading-1280x800.png` — product screenshot 1 (1280×800): reading with sentence highlighting.
- `tellry-voices-1280x800.png` — product screenshot 2 (1280×800): the popup and voice choices.
- `tellry-marquee-1400x560.png` — marquee promo tile (1400×560).
- `../icons/icon-128.png` — store icon (128×128).

## Privacy tab

**Single purpose**

Text-to-speech for web content and documents: Tellry reads aloud the page, selection, Google Doc, PDF, local document, OCR region/image, or queued pages the user chooses, with sentence highlighting, side panel transcript, playback controls and optional export of that speech to MP3.

**Permission justifications**

- `storage`: save voice and listening settings (including pronunciation/skip rules, sleep timer fade-out default, and local-only per-site speed/voice overrides by host name), locally stored API keys, playback state, session-only live transcript and active sleep timer, usage counts and up to 200 local reading positions (address, title, and sentence index only; suppressed in Incognito). `chrome.storage.sync` is used only after the user turns on Chrome sync: preferences (never per-site overrides), and, each only when chosen, usage counts and API keys encrypted with the user's passphrase.
- `alarms`: wake the service worker to pause reading when a user-set sleep timer expires, to retry a Chrome sync that failed, to send this computer's usage counts to Chrome sync at most every 15 minutes (only when chosen), to lock passphrase-protected API keys after the idle time the user sets, and to expire a saved MP3 cost quote after ten minutes.
- `activeTab`: access only the tab the user explicitly chooses to read, and take a screenshot of the visible tab (`tabs.captureVisibleTab`) only on user action — on Kindle Cloud Reader, or when the user invokes **Read screen region (OCR)** or **Read text in image** — so the text can be recognised on the device and the image discarded. On a Google Docs document, Tellry's script in that tab asks Docs for the open document's plain text (as Docs' own Download › Plain text) and reads same-origin canvas tiles locally for in-editor highlighting; no extra host permission is used for it.
- `scripting`: inject Tellry's reader, OCR region selector, and highlighting code into that user-selected tab, and into pages the user added to the reading queue.
- `offscreen`: play synthesized audio, run the on-device voice models, run bundled offline Tesseract OCR (Kindle pages, scanned PDFs, images, screen regions, and Google Docs canvas tiles), and encode MP3 exports in workers while the service worker is inactive.
- `tts`: offer Chrome's installed system voices.
- `contextMenus`: context-menu items to read the selection aloud, start reading from a point, open reader view, open Tellry's side panel, read text in a right-clicked image or drag-selected screen region (OCR), open a linked PDF, and add a page or link to the reading queue.
- `sidePanel`: display Tellry's persistent side panel listening hub (Now Playing controls, live clickable sentence transcript, reading queue, and Continue Listening for saved reading positions) when opened by the user from the popup or context menu.
- Optional host access: make speech requests only to the cloud voice provider selected by the user, or to a speech server at the address the user enters (on this computer or their own network). Optional access to other sites (`http://*/*`, `https://*/*`) is requested per site, only when the user adds a page to the reading queue that Tellry must open and read in the background, opens a PDF from a site in reader view, or points it at a server on their network. Each is requested only when the user chooses that engine or page. (On-device voice models download from Hugging Face, which needs no host permission.)

**Remote code**

Select **No, I am not using remote code**. All executable extension logic is packaged in the ZIP. Tellry downloads voice-model data from Hugging Face only after the user selects an on-device voice: ONNX weights and JSON or binary data, pinned by SHA-256 in model-pins.json and run by the bundled ONNX Runtime. No JavaScript or WebAssembly is downloaded. The GitHub update check (update-frame.html) is turned off whenever the manifest has an update_url, which every store install has.

**Data disclosure**

Tick three boxes: **Website content** (the page text Tellry reads, sent to a user-selected cloud speech provider when one is chosen), **Authentication information** (the user's own API key, sent only to that provider) and **Web history** (the addresses of up to 200 pages with a saved reading position, and of pages in the reading queue, kept on the computer only). The store's FAQ says data must be disclosed even when it is only stored or processed on the device. All are necessary for the read-aloud feature and never sold or used for anything else. Then tick the three certifications. Keep the dashboard disclosure consistent with the privacy policy. Personal communications is left unticked: a chat page read aloud at the user's request is treated as website content. API keys, reading positions and usage counts are stored locally; with Chrome sync on, preferences, and when chosen usage counts and passphrase-encrypted keys, go through the user's own Chrome sync. Tellry does not operate analytics, servers or an account service.

## Test instructions for reviewers

1. Install Tellry and open any ordinary article webpage.
2. Click the toolbar icon and choose **Read this page**. The default Kokoro voice may download its model on first use, then it reads and highlights the article.
3. Test with **System voices** for an immediate, network-free option.
4. Cloud providers require the reviewer's own API key; select an engine, grant the optional host permission prompt, enter a key, and click **Read this page**.
5. Select text, right-click, and choose **Read aloud from here** to test the context-menu flow.
6. Open **Side panel** from the popup (or right-click → **Open Tellry side panel**) while reading to verify the live clickable transcript, reading queue, and Continue Listening.
7. Open a public Google Doc and click **Read this document** in the popup to verify in-tab playback and on-canvas sentence highlighting without creating a file download.
8. Open **Reader view** from the popup and choose or drop a local EPUB, DOCX, Markdown, or PDF file (or paste text) to verify local parsing and playback.
9. Right-click a page and choose **Read screen region (OCR)** (or right-click an image → **Read text in image**) to test offline on-device OCR.
10. Open **Settings → Listening** to test pronunciation/skip rules (**Try it**), per-site speed/voice overrides, and sleep timer controls.
11. Right-click a page and choose **Add page to reading queue**, then play the queue from the popup: Chrome asks for access to that one site the first time.
12. Open a PDF link with **Open in reader view** from the context menu: Chrome asks for access to that site.
13. Kindle Cloud Reader support needs the reviewer's own Amazon account: open a book at read.amazon.com and press **Read this page**.

## Release checklist

- Upload `tellry-<version>.zip` from that version's GitHub release (https://github.com/jayjay181818/Tellry/releases), the file the release's checksum and attestation cover: check it with `gh attestation verify tellry-<version>.zip --repo jayjay181818/Tellry`. Upload it as it is, with no `key` in its manifest. (`npm run package` makes the same package from a checkout, but that copy isn't the one checked.)
- Publish the `site/` changes to GitHub Pages before submission so the privacy URL (https://jayjay181818.github.io/Tellry/privacy.html) is live.
- Confirm the package version and every listing claim match the uploaded ZIP.
