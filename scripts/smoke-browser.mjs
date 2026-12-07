// Starting Chrome for Testing with Tellry's build for the smoke tests: a temporary profile, every
// host name resolving to nothing except 127.0.0.1 (and any `map`ped to a loopback mock), so no
// request can reach a real service.
import puppeteer from 'puppeteer-core';

/**
 * Launches Chrome with the extension in `extensionDir` and opens its settings page. `map`: host
 * names to send to a loopback address instead, as { 'api.example.com': '127.0.0.1:8443' }.
 * Chrome before 126 can't install an extension over the DevTools protocol, so older versions (such
 * as 116, Tellry's minimum) load it from the command line instead.
 */
export async function launch(executablePath, extensionDir, { map = {}, args: extra = [] } = {}) {
  const rules = [...Object.entries(map).map(([host, to]) => `MAP ${host} ${to}`), 'MAP * ~NOTFOUND', 'EXCLUDE 127.0.0.1'];
  const args = ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-proxy-server', `--host-resolver-rules=${rules.join(', ')}`, ...extra];
  const probe = await puppeteer.launch({ executablePath, headless: true, pipe: true });
  const major = Number(/\/(\d+)\./.exec(await probe.version())?.[1]);
  await probe.close();
  let browser;
  let id;
  if (major >= 126) {
    browser = await puppeteer.launch({ executablePath, headless: true, pipe: true, enableExtensions: true, args });
    id = await browser.installExtension(extensionDir);
  } else {
    browser = await puppeteer.launch({
      executablePath, headless: true, pipe: true, enableExtensions: true,
      args: [...args, `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
    id = new URL(worker.url()).host;
  }
  console.log(`Chrome ${major}, extension ${id}`);
  const options = await browser.newPage();
  await options.goto(`chrome-extension://${id}/options.html`);
  // The settings page saves once as it opens (its first saved server); let that land first.
  await new Promise((r) => setTimeout(r, 1500));
  return { browser, id, options, major };
}

/**
 * Evaluates `expression` in the service worker and resolves with its value. `wake` is one of
 * Tellry's pages: a message from it starts a worker that has gone idle. Over the protocol directly:
 * Puppeteer's own worker evaluate never answers in Chrome 116.
 */
export async function evaluateInWorker(browser, expression, { wake } = {}) {
  if (wake) await wake.evaluate(() => chrome.runtime.sendMessage({ type: 'export-status', exportId: '' }).catch(() => {}));
  const target = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 10_000 });
  const session = await target.createCDPSession();
  try {
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  } finally {
    await session.detach().catch(() => {});
  }
}

/**
 * Sends `message` with chrome.runtime.sendMessage from the service worker, as background.js does.
 * The offscreen document takes its commands from nowhere else: one of Tellry's pages sending
 * { target: 'offscreen', … } is ignored.
 */
export const sendAsWorker = (browser, message, options) => evaluateInWorker(browser, `chrome.runtime.sendMessage(${JSON.stringify(message)})`, options);
