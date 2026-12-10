// Shared offline OCR engine for Tellry's offscreen document.
// Manages a single bundled Tesseract.js worker (lazy creation, 120s idle disposal, job
// serialization, AbortSignal cancellation, timeouts, image validation, HiDPI crop scaling,
// dark-background auto-inversion, and SHA-256 LRU caching). Zero network/CDN requests.
import { createWorker, PSM } from 'tesseract.js';
import { ocrParagraphs } from './kindle-text.js';
import { paragraphsToText } from './ocr-text.js';

export const MAX_DATA_URL_LENGTH = 24 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 32_000_000;
export const MAX_CANVAS_EDGE = 2400;
export const MAX_SCALE = 2;
export const IDLE_DISPOSE_MS = 120_000;
export const OCR_TIMEOUT_MS = 90_000;
export const CACHE_LIMIT = 6;
const DATA_URL_RE = /^data:image\/(png|jpeg);base64,/;

/**
 * Validates that `crop` (`{ left, top, width, height }`) lies within an image of
 * `imageWidth x imageHeight` pixels and returns a normalized copy.
 */
export function validateCrop(crop, imageWidth, imageHeight, errorMessage = 'Invalid OCR image region.') {
  if (!crop || !['left', 'top', 'width', 'height'].every((key) => Number.isFinite(crop[key]))) {
    throw new Error(errorMessage);
  }
  if (
    crop.left < 0
    || crop.top < 0
    || crop.width < 1
    || crop.height < 1
    || crop.left + crop.width > imageWidth + 1
    || crop.top + crop.height > imageHeight + 1
  ) {
    throw new Error(errorMessage);
  }
  const left = Math.max(0, Math.min(crop.left, imageWidth - 1));
  const top = Math.max(0, Math.min(crop.top, imageHeight - 1));
  const width = Math.max(1, Math.min(crop.width, imageWidth - left));
  const height = Math.max(1, Math.min(crop.height, imageHeight - top));
  return { left, top, width, height };
}

/**
 * Converts a viewport-coordinate rectangle into screenshot image pixel coordinates,
 * accounting for HiDPI devicePixelRatio and browser zoom differences between viewport and bitmap.
 */
export function scaleCropToImage(rect, viewport, imageSize, errorMessage = 'Invalid OCR image region.') {
  if (
    !rect
    || !viewport
    || !imageSize
    || !Number.isFinite(viewport.width) || viewport.width <= 0
    || !Number.isFinite(viewport.height) || viewport.height <= 0
    || !Number.isFinite(imageSize.width) || imageSize.width < 1
    || !Number.isFinite(imageSize.height) || imageSize.height < 1
    || !['left', 'top', 'width', 'height'].every((key) => Number.isFinite(rect[key]))
  ) {
    throw new Error(errorMessage);
  }
  const scaleX = imageSize.width / viewport.width;
  const scaleY = imageSize.height / viewport.height;
  return validateCrop({
    left: rect.left * scaleX,
    top: rect.top * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  }, imageSize.width, imageSize.height, errorMessage);
}

/**
 * Returns true when sampled pixels are predominantly dark (average luminance < 128),
 * so Tesseract can recognise light text on dark backgrounds via color inversion.
 */
export function shouldInvertPixels(pixels, stride = 400) {
  if (!pixels || !pixels.length) return false;
  let brightness = 0;
  let samples = 0;
  for (let index = 0; index + 2 < pixels.length; index += stride) {
    brightness += (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3;
    samples++;
  }
  return samples > 0 && brightness / samples < 128;
}

async function defaultCreateTesseractWorker() {
  const worker = await createWorker('eng', 1, {
    workerPath: chrome.runtime.getURL('ocr/worker.min.js'),
    corePath: chrome.runtime.getURL('ocr'),
    langPath: chrome.runtime.getURL('ocr'),
    workerBlobURL: false,
    cacheMethod: 'none',
    errorHandler: () => {},
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: '150' });
    return worker;
  } catch (error) {
    await worker.terminate();
    throw error;
  }
}

async function defaultDecodeImage(dataUrl) {
  // Not new Image() + decode(): decode() waits for a rendering opportunity, which an offscreen
  // document never gets, so it never resolves there.
  return createImageBitmap(await (await fetch(dataUrl)).blob());
}

function defaultCreateCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Creates an offline OCR engine instance. Dependencies are injectable for deterministic unit tests.
 */
export function createOcrEngine({
  makeWorker = defaultCreateTesseractWorker,
  decodeImage = defaultDecodeImage,
  createCanvas = defaultCreateCanvas,
  digest = sha256Hex,
  idleDisposeMs = IDLE_DISPOSE_MS,
  timeoutMs = OCR_TIMEOUT_MS,
  cacheLimit = CACHE_LIMIT,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const cache = new Map();
  let workerPromise = null;
  let activeJob = null;
  let idleTimer = null;

  function getWorker() {
    workerPromise ??= Promise.resolve().then(() => makeWorker());
    return workerPromise;
  }

  function disposeWorker() {
    clearTimer(idleTimer);
    idleTimer = null;
    const previous = workerPromise;
    workerPromise = null;
    previous?.then((worker) => worker.terminate()).catch(() => {});
  }

  async function loadImage(
    dataUrl,
    {
      invalidMessage = 'Invalid OCR image.',
      tooLargeMessage = 'Image is too large for OCR. Try a smaller area or zoom out.',
    } = {},
  ) {
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_DATA_URL_LENGTH || !DATA_URL_RE.test(dataUrl)) {
      throw new Error(invalidMessage);
    }
    const image = await decodeImage(dataUrl);
    if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) || image.width < 1 || image.height < 1) {
      image?.close?.();
      throw new Error(invalidMessage);
    }
    if (image.width * image.height > MAX_IMAGE_PIXELS) {
      image.close?.();
      throw new Error(tooLargeMessage);
    }
    return image;
  }

  async function recognizeBitmap(
    dataUrl,
    {
      crop = null,
      viewport = null,
      signal,
      invalidMessage = 'Invalid OCR image.',
      tooLargeMessage = 'Image is too large for OCR. Try a smaller area or zoom out.',
      cropErrorMessage = 'Invalid OCR image region.',
    } = {},
  ) {
    signal?.throwIfAborted();
    const key = await digest(`${JSON.stringify(crop ?? null)}:${JSON.stringify(viewport ?? null)}:${dataUrl}`);
    if (cache.has(key)) {
      const cached = cache.get(key);
      // Refresh LRU recency.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const image = await loadImage(dataUrl, { invalidMessage, tooLargeMessage });
    try {
      signal?.throwIfAborted();
      const region = crop && viewport
        ? scaleCropToImage(crop, viewport, { width: image.width, height: image.height }, cropErrorMessage)
        : crop
          ? validateCrop(crop, image.width, image.height, cropErrorMessage)
          : { left: 0, top: 0, width: image.width, height: image.height };
      const scale = Math.min(MAX_SCALE, MAX_CANVAS_EDGE / Math.max(region.width, region.height));
      const canvasWidth = Math.max(1, Math.round(region.width * scale));
      const canvasHeight = Math.max(1, Math.round(region.height * scale));
      const canvas = createCanvas(canvasWidth, canvasHeight);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, region.left, region.top, region.width, region.height, 0, 0, canvasWidth, canvasHeight);
      const pixels = context.getImageData(0, 0, canvasWidth, canvasHeight).data;
      if (shouldInvertPixels(pixels)) {
        context.filter = 'invert(1)';
        context.drawImage(image, region.left, region.top, region.width, region.height, 0, 0, canvasWidth, canvasHeight);
      }
      const worker = await getWorker();
      signal?.throwIfAborted();
      const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
      signal?.throwIfAborted();
      const paragraphs = ocrParagraphs(data, scale);
      const text = paragraphsToText(paragraphs) || (typeof data?.text === 'string' ? data.text.trim() : '');
      const result = { paragraphs, width: region.width, height: region.height, text };
      cache.set(key, result);
      while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
      return result;
    } finally {
      image.close?.();
    }
  }

  function cancel({ tabId, requestId } = {}) {
    if (!activeJob || activeJob.requestId !== requestId) return false;
    if (tabId !== undefined && activeJob.tabId !== tabId) return false;
    activeJob.cancel();
    return true;
  }

  async function runJob(
    {
      tabId,
      requestId,
      busyMessage = 'OCR is still finishing. Please retry in a moment.',
      cancelMessage = 'OCR cancelled.',
      timeoutMessage = 'OCR timed out. Try a smaller area or clearer image.',
      jobTimeoutMs = timeoutMs,
    },
    workFn,
  ) {
    if (activeJob) throw new Error(busyMessage);
    clearTimer(idleTimer);
    idleTimer = null;
    const controller = new AbortController();
    let rejectCancellation;
    const cancellation = new Promise((_, reject) => { rejectCancellation = reject; });
    const job = {
      tabId,
      requestId,
      cancel() {
        controller.abort();
        rejectCancellation(new Error(cancelMessage));
      },
    };
    activeJob = job;
    let deadline = null;
    try {
      return await Promise.race([
        workFn(controller.signal),
        cancellation,
        new Promise((_, reject) => {
          deadline = setTimer(() => {
            controller.abort();
            reject(new Error(timeoutMessage));
          }, jobTimeoutMs);
        }),
      ]);
    } catch (error) {
      controller.abort();
      disposeWorker();
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimer(deadline);
      if (activeJob === job) {
        activeJob = null;
        if (workerPromise) idleTimer = setTimer(disposeWorker, idleDisposeMs);
      }
    }
  }

  async function recognizeImage({ dataUrl, crop, viewport, tabId, requestId } = {}) {
    return runJob({ tabId, requestId }, (signal) => recognizeBitmap(dataUrl, { crop, viewport, signal }));
  }

  return {
    loadImage,
    recognizeBitmap,
    recognizeImage,
    runJob,
    cancel,
    disposeWorker,
    isBusy: () => !!activeJob,
    cacheSize: () => cache.size,
  };
}

export const ocrEngine = createOcrEngine();

export function recognizeOcrImage(msg) {
  return ocrEngine.recognizeImage(msg);
}

export function cancelOcr(msg) {
  return ocrEngine.cancel(msg);
}
