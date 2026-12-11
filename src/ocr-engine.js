// Shared offline OCR engine for Tellry's offscreen document.
// Manages a single bundled Tesseract.js worker (lazy creation, 120s idle disposal, job
// serialization, AbortSignal cancellation, timeouts, image validation, HiDPI crop scaling,
// dark-background auto-inversion, and SHA-256 LRU caching). Zero network/CDN requests.
import { createWorker, PSM } from 'tesseract.js';
import { ocrParagraphs } from './kindle-text.js';
import { paragraphsToText } from './ocr-text.js';

export const MAX_DATA_URL_LENGTH = 24 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 32_000_000;
// Allows cropping a small region out of an 8K / HiDPI tab capture (e.g. 7680x4320 = 33.2 MP)
// while still refusing extreme decompression-bomb image dimensions.
export const MAX_CROPPED_SOURCE_PIXELS = 64_000_000;
export const MAX_CANVAS_EDGE = 2400;
export const MAX_SCALE = 2;
export const IDLE_DISPOSE_MS = 120_000;
export const OCR_TIMEOUT_MS = 90_000;
export const CACHE_LIMIT = 6;
const DATA_URL_RE = /^data:image\/(png|jpeg);base64,/;

/** Reads image dimensions directly from PNG (IHDR) or JPEG (SOF) header bytes, or returns null. */
export function probeImageDimensions(bytes) {
  if (!bytes || bytes.byteLength < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PNG signature + IHDR chunk
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG SOI (FF D8) -> scan for SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 3 < bytes.byteLength) {
      if (bytes[i] !== 0xff) { i++; continue; }
      while (i < bytes.byteLength && bytes[i] === 0xff) i++;
      if (i >= bytes.byteLength) break;
      const marker = bytes[i++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 1 >= bytes.byteLength) break;
      const len = view.getUint16(i, false);
      if (len < 2 || i + len > bytes.byteLength) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && len >= 7) {
        const height = view.getUint16(i + 3, false);
        const width = view.getUint16(i + 5, false);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += len;
    }
  }
  return null;
}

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

async function defaultDecodeImage(
  dataUrl,
  { crop = null, viewport = null, maxPixels = MAX_IMAGE_PIXELS, tooLargeMessage, cropErrorMessage } = {},
) {
  // Not new Image() + decode(): decode() waits for a rendering opportunity, which an offscreen
  // document never gets, so it never resolves there.
  const blob = await (await fetch(dataUrl)).blob();
  const headerBuf = await blob.slice(0, 65536).arrayBuffer();
  const dims = probeImageDimensions(new Uint8Array(headerBuf));
  if (dims) {
    if (dims.width * dims.height > maxPixels) {
      throw new Error(tooLargeMessage || 'Image is too large for OCR. Try a smaller area or zoom out.');
    }
    if (crop) {
      const region = viewport
        ? scaleCropToImage(crop, viewport, dims, cropErrorMessage)
        : validateCrop(crop, dims.width, dims.height, cropErrorMessage);
      if (region.width * region.height > MAX_IMAGE_PIXELS) {
        throw new Error(tooLargeMessage || 'Image is too large for OCR. Try a smaller area or zoom out.');
      }
      const sx = Math.floor(region.left);
      const sy = Math.floor(region.top);
      const sw = Math.max(1, Math.min(dims.width - sx, Math.ceil(region.left + region.width) - sx));
      const sh = Math.max(1, Math.min(dims.height - sy, Math.ceil(region.top + region.height) - sy));
      const bitmap = await createImageBitmap(blob, sx, sy, sw, sh);
      return { bitmap, width: dims.width, height: dims.height, offsetX: sx, offsetY: sy, close: () => bitmap.close() };
    }
  }
  return createImageBitmap(blob);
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
      crop = null,
      viewport = null,
      maxPixels = MAX_IMAGE_PIXELS,
      invalidMessage = 'Invalid OCR image.',
      tooLargeMessage = 'Image is too large for OCR. Try a smaller area or zoom out.',
      cropErrorMessage = 'Invalid OCR image region.',
    } = {},
  ) {
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_DATA_URL_LENGTH || !DATA_URL_RE.test(dataUrl)) {
      throw new Error(invalidMessage);
    }
    const image = await decodeImage(dataUrl, { crop, viewport, maxPixels, tooLargeMessage, cropErrorMessage });
    if (!image || !Number.isFinite(image.width) || !Number.isFinite(image.height) || image.width < 1 || image.height < 1) {
      image?.close?.();
      throw new Error(invalidMessage);
    }
    if (image.width * image.height > maxPixels) {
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
    const image = await loadImage(dataUrl, {
      crop,
      viewport,
      maxPixels: crop ? MAX_CROPPED_SOURCE_PIXELS : MAX_IMAGE_PIXELS,
      invalidMessage,
      tooLargeMessage,
      cropErrorMessage,
    });
    try {
      signal?.throwIfAborted();
      const region = crop && viewport
        ? scaleCropToImage(crop, viewport, { width: image.width, height: image.height }, cropErrorMessage)
        : crop
          ? validateCrop(crop, image.width, image.height, cropErrorMessage)
          : { left: 0, top: 0, width: image.width, height: image.height };
      if (region.width * region.height > MAX_IMAGE_PIXELS) {
        throw new Error(tooLargeMessage);
      }
      const scale = Math.min(MAX_SCALE, MAX_CANVAS_EDGE / Math.max(region.width, region.height));
      const canvasWidth = Math.max(1, Math.round(region.width * scale));
      const canvasHeight = Math.max(1, Math.round(region.height * scale));
      const canvas = createCanvas(canvasWidth, canvasHeight);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const drawable = image.bitmap ?? image;
      const sx = region.left - (image.offsetX ?? 0);
      const sy = region.top - (image.offsetY ?? 0);
      context.drawImage(drawable, sx, sy, region.width, region.height, 0, 0, canvasWidth, canvasHeight);
      const pixels = context.getImageData(0, 0, canvasWidth, canvasHeight).data;
      if (shouldInvertPixels(pixels)) {
        context.filter = 'invert(1)';
        context.drawImage(drawable, sx, sy, region.width, region.height, 0, 0, canvasWidth, canvasHeight);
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
