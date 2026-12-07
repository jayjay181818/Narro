// Shared parts of the real-Chrome smokes for Tellry's pages, written so the same script runs on
// Chrome 116 (Tellry's minimum) and a current Chrome:
//   - the extension is loaded with --load-extension (116 has no Extensions.loadUnpacked over the
//     debugging protocol, which Puppeteer's installExtension uses);
//   - everything is driven from Tellry's own pages, never the service worker's console (Puppeteer's
//     worker.evaluate hangs on 116);
//   - speech comes from a loopback stand-in for a local speech server (the Local server voice), and
//     every other host name resolves to nothing, so nothing leaves the computer and nothing is paid for.
// CHROME_FOR_TESTING names the browser; otherwise Puppeteer's cache is searched.
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import { inflateSync } from 'node:zlib';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function chromePath() {
  if (process.env.CHROME_FOR_TESTING) return process.env.CHROME_FOR_TESTING;
  const cache = join(homedir(), '.cache', 'puppeteer', 'chrome');
  for (const version of existsSync(cache) ? readdirSync(cache).sort().reverse() : []) {
    for (const file of ['chrome-win64/chrome.exe', 'chrome-linux64/chrome', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']) {
      if (existsSync(join(cache, version, file))) return join(cache, version, file);
    }
  }
  throw new Error('Set CHROME_FOR_TESTING to the Chrome for Testing executable.');
}

export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Waits for `selector` on `page` to be shown: there, and not hidden. Safe to begin before the page's
 * document has it (a tab picked up as it opens, still loading): Puppeteer reports a wait whose check
 * throws as an uncaught error of the page itself, so a bare `!document.querySelector(s).hidden`
 * there is counted as the page's own error, even though the wait passes once the page is in.
 */
export function whenShown(page, selector, options = {}) {
  return page.waitForFunction((s) => document.querySelector(s)?.hidden === false, options, selector);
}

/** Resolves with `page` once its document, at an address starting with `prefix`, has loaded. */
export async function loadedAt(page, prefix, { timeout = 15000 } = {}) {
  await page.waitForFunction((p) => location.href.startsWith(p) && document.readyState === 'complete', { timeout }, prefix);
  return page;
}

export async function until(check, what, { timeout = 15000, every = 50 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(every);
  }
}

// Speech-like audio: bursts of tone ("words") between silences, as 16-bit mono WAV.
export function speechLikeWav(rate = 24000) {
  const parts = [[0.15, 0], [0.35, 1], [0.1, 0], [0.4, 1], [0.1, 0], [0.35, 1], [0.45, 0], [0.4, 1], [0.1, 0], [0.5, 1], [0.2, 0]];
  const samples = Math.round(parts.reduce((sum, [seconds]) => sum + seconds, 0) * rate);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
  let i = 0;
  for (const [seconds, loud] of parts) {
    for (let n = 0; n < Math.round(seconds * rate); n++, i++) buf.writeInt16LE(loud ? Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 8000) : 0, 44 + i * 2);
  }
  return buf;
}

/**
 * A loopback server: `pages` ({ '/path': { type, body } }) and an OpenAI-compatible
 * /v1/audio/speech answering with speech-like audio. `speech` lists the texts asked for.
 * `speechAnswer`: { type, body } to answer with instead (an MP3, for exports); `speechDelay` (ms),
 * how long each answer takes (can be changed on the result).
 */
export function startServer(pages = {}, { speechAnswer = null, speechDelay = 0 } = {}) {
  const audio = speechAnswer?.body ?? speechLikeWav();
  const audioType = speechAnswer?.type ?? 'audio/wav';
  const speech = [];
  const control = { speechDelay };
  const requests = []; // every path asked for, in order
  const server = http.createServer((req, res) => {
    requests.push(new URL(req.url, 'http://x').pathname);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' };
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'POST' && path === '/v1/audio/speech') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        speech.push(JSON.parse(body).input);
        const answer = () => res.writeHead(200, { ...cors, 'content-type': audioType }).end(audio);
        if (control.speechDelay) setTimeout(answer, control.speechDelay);
        else answer();
      });
      return;
    }
    const page = pages[path];
    // A page may be given `delay` (ms) before it's sent, as a slow site's would be.
    const send = () => res.writeHead(200, { 'content-type': page.type || 'text/html; charset=utf-8', ...(page.headers || {}) }).end(page.body);
    if (page) return page.delay ? setTimeout(send, page.delay) : send();
    res.writeHead(404, cors).end();
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    control, origin: `http://127.0.0.1:${server.address().port}`, port: server.address().port, speech, requests,
    close: () => new Promise((closed) => { server.closeAllConnections(); server.close(closed); }),
  })));
}

/**
 * Chrome with a copy of the built extension (`dist`), given access to `hosts` up front, as if the
 * person had allowed those sites when Chrome asked. Resolves to { browser, id, version, close }.
 * To open Chrome again on the same profile, as after a restart: pass `userDataDir`, and the same
 * `extension` (a copy made with copyExtension, which keeps its id; the caller deletes it).
 */
export async function launchWithExtension(dist, { hosts = ['http://127.0.0.1/*'], args = [], userDataDir, extension: kept } = {}) {
  const extension = kept ?? copyExtension(dist, hosts);
  const browser = await puppeteer.launch({
    executablePath: chromePath(), headless: 'new', pipe: true, ...(userDataDir ? { userDataDir } : {}),
    ignoreDefaultArgs: ['--disable-extensions'],
    // Every host name resolves to nothing but 127.0.0.1, so no request can reach a real service.
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', ...args],
  });
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'));
  const id = new URL(worker.url()).host;
  return {
    browser, id, version: await browser.version(),
    close: async () => {
      try { await browser.close(); } finally { if (!kept) rmSync(extension, { recursive: true, force: true }); }
    },
  };
}

/** A copy of the built extension in a new folder, given access to `hosts` up front. Resolves to its path. */
export function copyExtension(dist, hosts = ['http://127.0.0.1/*']) {
  const extension = mkdtempSync(join(tmpdir(), 'narro-smoke-'));
  cpSync(resolve(dist), extension, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
  manifest.host_permissions = hosts;
  writeFileSync(join(extension, 'manifest.json'), JSON.stringify(manifest));
  return extension;
}

/**
 * Opens Tellry's settings page and, once it has settled (it saves its own settings as it opens),
 * stores `settings` from it. Resolves to the page.
 */
export async function openSettings(browser, id, settings, { query = '' } = {}) {
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${id}/options.html${query}`, { waitUntil: 'load' });
  await wait(1500);
  if (settings) {
    await page.evaluate(async (value) => {
      const { settings: stored } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...stored, ...value } });
    }, settings);
    await wait(500);
  }
  return page;
}

/** The tab id of the page at `url`, found from one of Tellry's pages. */
export function tabIdOf(extensionPage, url) {
  return extensionPage.evaluate(async (address) => (await chrome.tabs.query({ url: address })).at(0)?.id, url);
}

/**
 * Pixels of `page` in `box` ({ left, top, right, bottom }, CSS pixels), from a screenshot, as
 * { width, height, at(x, y) -> [r, g, b] }.
 */
export async function pixels(page, box) {
  const clip = { x: Math.max(0, Math.floor(box.left)), y: Math.max(0, Math.floor(box.top)) };
  clip.width = Math.ceil(box.right) - clip.x;
  clip.height = Math.ceil(box.bottom) - clip.y;
  await page.bringToFront();
  return decodePng(Buffer.from(await page.screenshot({ clip })));
}

/**
 * The pixels of a PNG as Chrome's screenshots are made (8 bits a channel, RGB or RGBA, not
 * interlaced), decoded here rather than in a page (a page in the background may never decode it).
 */
export function decodePng(png) {
  let at = 8;
  let header = null;
  const compressed = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') header = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colour: data[9], interlace: data[12] };
    if (type === 'IDAT') compressed.push(data);
    at += 12 + length;
  }
  const channels = { 2: 3, 6: 4 }[header.colour];
  if (header.depth !== 8 || !channels || header.interlace) throw new Error('Not a PNG this can read.');
  const raw = inflateSync(Buffer.concat(compressed));
  const { width, height } = header;
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[y * stride + x - channels] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? out[(y - 1) * stride + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[y * stride + x] = value & 255;
    }
  }
  return { width, height, at: (x, y) => [...out.subarray((y * width + x) * channels, (y * width + x) * channels + 3)] };
}

/** The commonest colour in `image` (its background, as a rule), as [r, g, b]. */
export function commonest(image) {
  const counts = new Map();
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const key = image.at(x, y).join(',');
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number);
}

/** The rows of `image` in which at least `share` of the pixels pass `test(rgb)`: a line drawn across. */
export function linesIn(image, test, share = 0.8) {
  const rows = [];
  for (let y = 0; y < image.height; y++) {
    let hits = 0;
    for (let x = 0; x < image.width; x++) if (test(image.at(x, y))) hits++;
    if (hits >= image.width * share) rows.push(y);
  }
  return rows;
}
