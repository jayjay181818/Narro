// A PDF in Tellry's reader page (reader.html?pdf): chosen with the file picker (or dropped on the
// page), or from a web address (?pdf=<address>, from Tellry's menus, or typed here). Its text is read
// by the offscreen document's PDF.js ('pdf-read', see pdf-extract.js) and shown as the reader
// view's text, page by page, to be read aloud like any page. A file chosen stays on this computer:
// the offscreen document reads it from a blob: address that only Tellry's pages can open.
//
// A web address is downloaded with Tellry's access to that site. Pressing Tellry's toolbar button on
// a PDF's tab gives that, until the tab moves on (Chrome doesn't count it as granted, so it's tried
// first); otherwise it's asked for, on a click, when the download fails without it.
//
// A file:// address opens the same way: pressing Tellry's button on the PDF's tab lets Tellry read it,
// when Chrome allows Tellry file URLs ("Allow access to file URLs" on its details page). Otherwise a
// PDF on this computer is chosen with the picker, which needs neither.
import { MAX_READER_BLOCKS, MAX_READER_CHARS } from './reader-doc.js';
import { formatProblem, isPdfFileHint, readLocalFile, readPastedText } from './reader-files.js';

/**
 * A 'pdf-read' result ({ sentences: [{ text, blockIndex, page }] }) as the reader view's blocks:
 * one paragraph a block, on the page it starts on, with the text cut short (and said so) at the
 * reader view's limit. Resolves { blocks: [{ kind: 'p', text, page }], truncated }.
 */
export function pdfBlocks(result, { maxChars = MAX_READER_CHARS, maxBlocks = MAX_READER_BLOCKS } = {}) {
  const paragraphs = [];
  for (const sentence of result?.sentences ?? []) {
    const text = String(sentence?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const last = paragraphs.at(-1);
    if (last && last.index === sentence.blockIndex) last.parts.push(text);
    else paragraphs.push({ index: sentence.blockIndex, page: sentence.page, parts: [text] });
  }
  const blocks = [];
  let chars = 0;
  let truncated = false;
  for (const { page, parts } of paragraphs) {
    const text = parts.join(' ');
    if (blocks.length >= maxBlocks || chars + text.length > maxChars) {
      truncated = true;
      break;
    }
    chars += text.length;
    blocks.push({ kind: 'p', text, ...(Number.isInteger(page) && page > 0 ? { page } : {}) });
  }
  return { blocks, truncated };
}

/** The name to show for a PDF at `url`: its file name, without .pdf. */
export function pdfName(url) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return name.replace(/\.pdf$/i, '') || new URL(url).host;
  } catch {
    return '';
  }
}

/** The address to ask Chrome for access to, for a PDF at `url` (http or https), as a match pattern. */
export function siteOf(url) {
  const { protocol, hostname } = new URL(url);
  return `${protocol}//${hostname}/*`;
}
const hostOf = (site) => site.replace(/^[a-z]+:\/\//, '').replace(/\/\*$/, '');

/** What to say when a PDF didn't open: `result` is { code, error } from 'pdf-read', or one of this page's own codes. */
export function pdfProblem(result) {
  switch (result?.code) {
    case 'not-an-address': return "That isn't a PDF's address. It starts with https:// or http://, or file:// for one on this computer.";
    case 'local-file': return "Tellry can open a PDF on this computer by its address only after you press Tellry's button on that PDF's own tab. Or choose it with Choose a PDF file: it stays on this computer.";
    case 'file-access': return "To open PDFs on this computer from their tab, Chrome needs to let Tellry: turn on “Allow access to file URLs” on Tellry's details page. Or choose the file with Choose a PDF file: it stays on this computer.";
    case 'denied': return `Tellry wasn't given access to ${hostOf(result.site)}, so it can't download the PDF. You can download it and choose the file instead.`;
    case 'fetch': return `${result.error || "The PDF couldn't be downloaded."} Check the address, or open the PDF in a tab first if the site needs you to sign in.`;
    case 'too-large': return `${result.error || 'The PDF is too large.'} Tellry can't open PDFs that large.`;
    case 'invalid': return "This file can't be opened as a PDF. It may be damaged, not finished downloading, or not a PDF.";
    case 'password': return "This PDF is locked with a password, and Tellry can't open locked PDFs yet.";
    case 'no-text': return "This PDF has no text Tellry can read: its pages are probably scanned pictures of text. You can run offline OCR to recognise it on this computer.";
    case 'ocr-no-text': return "Offline OCR couldn't find any readable text in this PDF.";
    case 'cancelled': return 'Stopped.';
    default: return `This PDF couldn't be opened${result?.error ? `: ${result.error}` : '.'}`;
  }
}

/**
 * Sets up the Reader view file/PDF/paste opener panel. `url`: ?pdf's value ('' for none).
 * `file`: ?pdf-file's (the name of a PDF chosen before reload). `openFile`: ?open-file's (the name
 * of another file chosen before reload). `read`: 'toggle' or 'pick' to start reading once the text
 * is in (asked for with Tellry's Read on a PDF's own tab).
 * `show(doc, { source, heading })` shows { title, lang, blocks, truncated, url }; `say(text)` shows
 * a message; `loading(on)` marks the page as still getting its text (see content.js);
 * `startReading(mode)` reads this page. Resolves once the first PDF given is shown ('shown') or has
 * failed (its problem's code, once said).
 */
export function setUpPdf(
  { url = '', file = '', openFile: rememberedFile = '', read = '' } = {},
  {
    show,
    say,
    loading,
    startReading,
    send = (msg) => chrome.runtime.sendMessage(msg),
    loadPdfOcr = () => import(chrome.runtime.getURL('pdf-ocr.js')),
  },
) {
  const $ = (selector) => document.querySelector(selector);
  const panel = $('#reader-pdf');
  const fileInput = $('#pdf-file');
  const urlForm = $('#pdf-address');
  const urlInput = $('#pdf-url');
  const pasteForm = $('#reader-paste');
  const pasteTitle = $('#paste-title');
  const pasteText = $('#paste-text');
  const pasteFormat = $('#paste-format');
  const access = $('#pdf-access');
  const allow = $('#pdf-allow');
  const ocrBox = $('#pdf-ocr');
  const runOcrButton = $('#pdf-run-ocr');
  const barOcrButton = $('#reader-ocr');
  const progress = $('#pdf-progress');
  const progressBar = progress?.querySelector('progress');
  const progressText = $('#pdf-progress-text');

  let requestId = '';
  let requestKind = ''; // 'pdf' | 'file'
  let activeAbort = null;
  let wanted = ''; // an address waiting for access to its site, or 'file-access' for Chrome's switch
  let readMode = ['toggle', 'pick'].includes(read) ? read : '';
  let ocrTarget = null; // { kind: 'file' | 'url', file?, url?, title, shownUrl, source }
  let ocrController = null;

  panel.hidden = false;
  const idle = (message) => {
    requestId = '';
    requestKind = '';
    activeAbort = null;
    progress.hidden = true;
    loading(false);
    if (message !== undefined) say(message);
  };
  const problem = (result) => idle(pdfProblem(result));
  function busy(text, kind = 'pdf') {
    cancel();
    requestId = crypto.randomUUID();
    requestKind = kind;
    activeAbort = new AbortController();
    access.hidden = true;
    if (ocrBox) ocrBox.hidden = true;
    if (barOcrButton) barOcrButton.hidden = true;
    progress.hidden = false;
    progressBar?.removeAttribute('value');
    progressBar?.removeAttribute('max');
    progressText.textContent = text;
    loading(true);
    say('');
    return requestId;
  }
  function cancel() {
    if (activeAbort) activeAbort.abort();
    if (requestId && requestKind === 'pdf') send({ type: 'pdf-cancel', requestId }).catch(() => {});
    requestId = '';
    requestKind = '';
    activeAbort = null;
    if (ocrController) {
      ocrController.abort();
      ocrController = null;
    }
  }

  // The offscreen document reads a PDF. Resolves 'shown', 'replaced' (cancelled, or another
  // request started since: its answer is dropped) or the problem's code, once it's said.
  async function readFrom(address, { title, url: shownUrl = '', source = '', file: chosenFile = null }) {
    const id = busy('Reading the PDF…', 'pdf');
    ocrTarget = chosenFile
      ? { kind: 'file', file: chosenFile, title, shownUrl, source }
      : { kind: 'url', url: address, title, shownUrl, source };
    const result = await send({ type: 'pdf-read', url: address, requestId: id }).catch((error) => ({ error: error.message }));
    if (requestId !== id) return 'replaced';
    if (!result || result.error) {
      problem(result ?? {});
      if (result?.code === 'no-text' && ocrBox && ocrTarget) ocrBox.hidden = false;
      return result?.code ?? 'failed';
    }
    const { blocks, truncated } = pdfBlocks(result);
    if (!blocks.length) {
      problem({ code: 'no-text' });
      if (ocrBox && ocrTarget) ocrBox.hidden = false;
      return 'no-text';
    }
    // The text first, then done loading: reading waiting for it starts on the text.
    await show({ title, blocks, truncated, url: shownUrl }, { source });
    panel.hidden = true;
    if (ocrBox) ocrBox.hidden = true;
    if (result.mostlyImages && barOcrButton) {
      barOcrButton.hidden = false;
      idle(truncated ? undefined : 'Most pages in this PDF appear to be scanned images. Use Run offline OCR to recognise every page on this computer.');
    } else {
      if (barOcrButton) barOcrButton.hidden = true;
      idle();
    }
    if (readMode) startReading(readMode);
    readMode = '';
    return 'shown';
  }

  async function runOcr() {
    const target = ocrTarget;
    if (!target) return '';
    cancel();
    const controller = new AbortController();
    ocrController = controller;
    panel.hidden = false;
    access.hidden = true;
    if (ocrBox) ocrBox.hidden = true;
    if (barOcrButton) barOcrButton.hidden = true;
    progress.hidden = false;
    progressBar?.removeAttribute('value');
    progressBar?.removeAttribute('max');
    progressText.textContent = 'Preparing offline OCR…';
    loading(true);
    say('');
    try {
      const { ocrPdfPages } = await loadPdfOcr();
      if (controller.signal.aborted || ocrController !== controller) return 'cancelled';
      const sourceData = target.kind === 'file' ? new Uint8Array(await target.file.arrayBuffer()) : target.url;
      const base = typeof chrome?.runtime?.getURL === 'function' ? chrome.runtime.getURL('pdf/') : undefined;
      const result = await ocrPdfPages(sourceData, {
        signal: controller.signal,
        base,
        send,
        onProgress: ({ page, total, text }) => {
          if (ocrController !== controller) return;
          if (progressBar) {
            progressBar.max = total;
            progressBar.value = page;
          }
          progressText.textContent = text;
        },
      });
      if (ocrController !== controller) return 'replaced';
      await show({ title: target.title, blocks: result.blocks, truncated: result.truncated, url: target.shownUrl }, { source: target.source });
      panel.hidden = true;
      ocrController = null;
      idle();
      if (readMode) startReading(readMode);
      readMode = '';
      return 'shown';
    } catch (error) {
      if (ocrController !== controller) return 'replaced';
      ocrController = null;
      if (controller.signal.aborted || error?.code === 'cancelled') {
        idle(pdfProblem({ code: 'cancelled' }));
        if (ocrBox) ocrBox.hidden = false;
        return 'cancelled';
      }
      problem(error?.code ? error : { error: error?.message });
      if (ocrBox) ocrBox.hidden = false;
      return error?.code ?? 'failed';
    }
  }

  async function openPdfFile(chosen) {
    const name = chosen.name || 'PDF file';
    history.replaceState(null, '', `?pdf-file=${encodeURIComponent(name)}`);
    const address = URL.createObjectURL(chosen);
    try {
      return await readFrom(address, { title: name.replace(/\.pdf$/i, ''), source: name, file: chosen });
    } finally {
      URL.revokeObjectURL(address);
    }
  }

  async function openFile(chosen) {
    if (isPdfFileHint(chosen)) return openPdfFile(chosen);
    const id = busy('Reading the file…', 'file');
    const signal = activeAbort.signal;
    const Parser = document.defaultView?.DOMParser ?? globalThis.DOMParser;
    let result;
    try {
      result = await readLocalFile(chosen, { signal, DOMParser: Parser });
    } catch (error) {
      if (requestId !== id) return 'replaced';
      idle(formatProblem(error));
      return error?.code ?? 'failed';
    }
    if (requestId !== id) return 'replaced';
    if (result.isPdf) return openPdfFile(chosen);
    ocrTarget = null;
    if (ocrBox) ocrBox.hidden = true;
    if (barOcrButton) barOcrButton.hidden = true;
    history.replaceState(null, '', `?open-file=${encodeURIComponent(result.source)}`);
    await show(result.doc, { source: result.source, heading: true });
    panel.hidden = true;
    idle();
    if (readMode) startReading(readMode);
    readMode = '';
    return 'shown';
  }

  async function openPasted() {
    cancel();
    access.hidden = true;
    ocrTarget = null;
    if (ocrBox) ocrBox.hidden = true;
    if (barOcrButton) barOcrButton.hidden = true;
    let result;
    try {
      result = await readPastedText({
        text: pasteText?.value ?? '',
        title: pasteTitle?.value ?? '',
        format: pasteFormat?.value ?? 'auto',
      });
    } catch (error) {
      idle(formatProblem(error));
      return error?.code ?? 'failed';
    }
    history.replaceState(null, '', '?open');
    await show(result.doc, { source: result.source, heading: true });
    panel.hidden = true;
    idle();
    return 'shown';
  }

  async function openAddress(value) {
    let address;
    try {
      address = new URL(String(value).trim());
    } catch {
      problem({ code: 'not-an-address' });
      return 'not-an-address';
    }
    if (!['http:', 'https:', 'file:'].includes(address.protocol)) {
      problem({ code: 'not-an-address' });
      return 'not-an-address';
    }
    const local = address.protocol === 'file:';
    if (!local) urlInput.value = address.href;
    history.replaceState(null, '', `?pdf=${encodeURIComponent(address.href)}`);
    const outcome = await readFrom(address.href, { title: pdfName(address.href), url: address.href });
    if (outcome !== 'fetch') return outcome;
    // Not read from this computer: Chrome's switch, if it's off, or else the picker.
    if (local) {
      const allowed = await new Promise((resolve) => chrome.extension.isAllowedFileSchemeAccess(resolve)).catch(() => true);
      if (allowed) {
        problem({ code: 'local-file' });
        return 'local-file';
      }
      offer('file-access', pdfProblem({ code: 'file-access' }), "Open Tellry's details page");
      return 'file-access';
    }
    // Not downloaded, and Tellry hasn't been given the site: that's what to offer.
    const site = siteOf(address.href);
    if (await chrome.permissions.contains({ origins: [site] }).catch(() => true)) return outcome;
    offer(address.href, `Tellry needs your permission to download PDFs from ${hostOf(site)}.`, `Allow access to ${hostOf(site)}`);
    return 'needs-access';
  }

  function offer(what, text, button) {
    wanted = what;
    $('#pdf-access-text').textContent = text;
    allow.textContent = button;
    access.hidden = false;
    say('');
  }

  // Anything unexpected is said, and the page stops waiting for text.
  const attempt = (opening) => opening.catch((error) => {
    problem({ error: error?.message });
    return 'failed';
  });

  fileInput.addEventListener('change', () => {
    const [chosen] = fileInput.files;
    if (chosen) attempt(openFile(chosen));
    fileInput.value = ''; // the same file can be chosen again
  });
  // A file dropped anywhere on the page, while the panel is shown.
  document.addEventListener('dragover', (event) => {
    if (panel.hidden || ![...(event.dataTransfer?.types ?? [])].includes('Files')) return;
    event.preventDefault();
    panel.classList.add('dropping');
  });
  document.addEventListener('dragleave', () => panel.classList.remove('dropping'));
  document.addEventListener('drop', (event) => {
    panel.classList.remove('dropping');
    if (panel.hidden || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    attempt(openFile(event.dataTransfer.files[0]));
  });
  urlForm.addEventListener('submit', (event) => {
    event.preventDefault();
    attempt(openAddress(urlInput.value));
  });
  if (pasteForm) {
    pasteForm.addEventListener('submit', (event) => {
      event.preventDefault();
      attempt(openPasted());
    });
  }
  // Asked for on this click, before anything else: Chrome allows it only in answer to one.
  allow.addEventListener('click', () => {
    const address = wanted;
    if (!address) return;
    // Chrome's own page for Tellry, where file URLs are allowed (it reloads Tellry when changed).
    if (address === 'file-access') {
      chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }).catch((error) => problem({ error: error.message }));
      return;
    }
    const site = siteOf(address);
    chrome.permissions.request({ origins: [site] }).then((granted) => {
      if (!granted) return problem({ code: 'denied', site });
      access.hidden = true;
      return attempt(openAddress(address));
    }, (error) => problem({ error: error.message }));
  });
  runOcrButton?.addEventListener('click', () => {
    attempt(runOcr());
  });
  barOcrButton?.addEventListener('click', () => {
    attempt(runOcr());
  });
  $('#pdf-cancel').addEventListener('click', () => {
    const wasOcr = !!ocrController;
    cancel();
    idle(pdfProblem({ code: 'cancelled' }));
    if (wasOcr && ocrBox && ocrTarget) ocrBox.hidden = false;
  });
  addEventListener('pagehide', cancel);

  if (url) return attempt(openAddress(url));
  const remembered = file || rememberedFile;
  if (remembered) say(`Choose “${remembered}” again to read it: Tellry doesn't keep files.`);
  idle();
  return Promise.resolve('');
}
