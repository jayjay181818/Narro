import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_LIMIT,
  MAX_DATA_URL_LENGTH,
  MAX_IMAGE_PIXELS,
  createOcrEngine,
  probeImageDimensions,
  scaleCropToImage,
  shouldInvertPixels,
  validateCrop,
} from '../src/ocr-engine.js';
import { ocrResultToBlocks, ocrResultToSentences, paragraphsToBlocks, paragraphsToText } from '../src/ocr-text.js';

const PNG = (tag = 'a') => `data:image/png;base64,${Buffer.from(tag).toString('base64')}`;

// Builds a fake 2D canvas + context recording drawImage calls and filter mutations.
function fakeCanvasFactory({ brightness = 240 } = {}) {
  const created = [];
  return {
    created,
    createCanvas(width, height) {
      const draws = [];
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = brightness;
        pixels[i + 1] = brightness;
        pixels[i + 2] = brightness;
        pixels[i + 3] = 255;
      }
      const context = {
        filter: 'none',
        drawImage(...args) {
          draws.push({ filter: this.filter, args });
        },
        getImageData: () => ({ data: pixels }),
      };
      const canvas = { width, height, draws, context, getContext: () => context };
      created.push(canvas);
      return canvas;
    },
  };
}

function fakeRecognizeData(words) {
  return {
    data: {
      text: words.map((w) => w.text).join(' '),
      blocks: [
        {
          paragraphs: [
            {
              lines: [
                {
                  words: words.map((w) => ({
                    text: w.text,
                    confidence: 96,
                    bbox: w.bbox,
                    symbols: [],
                  })),
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

test('scaleCropToImage scales viewport rects across 1x, 2x HiDPI and fractional zoom ratios', () => {
  assert.deepEqual(
    scaleCropToImage({ left: 100, top: 50, width: 300, height: 200 }, { width: 1000, height: 800 }, { width: 1000, height: 800 }),
    { left: 100, top: 50, width: 300, height: 200 },
  );
  // 2x HiDPI retina screenshot
  assert.deepEqual(
    scaleCropToImage({ left: 100, top: 50, width: 300, height: 200 }, { width: 1000, height: 800 }, { width: 2000, height: 1600 }),
    { left: 200, top: 100, width: 600, height: 400 },
  );
  // Fractional 1.25x display scaling
  assert.deepEqual(
    scaleCropToImage({ left: 80, top: 40, width: 400, height: 160 }, { width: 1280, height: 720 }, { width: 1600, height: 900 }),
    { left: 100, top: 50, width: 500, height: 200 },
  );
  // Out-of-bounds or invalid dimensions are rejected
  assert.throws(() => scaleCropToImage({ left: -10, top: 0, width: 100, height: 100 }, { width: 1000, height: 800 }, { width: 2000, height: 1600 }), /Invalid OCR/);
  assert.throws(() => scaleCropToImage({ left: 950, top: 0, width: 100, height: 100 }, { width: 1000, height: 800 }, { width: 2000, height: 1600 }), /Invalid OCR/);
  assert.throws(() => scaleCropToImage({ left: 0, top: 0, width: 100, height: 100 }, { width: 0, height: 800 }, { width: 2000, height: 1600 }), /Invalid OCR/);
  assert.throws(() => validateCrop({ left: 0, top: 0, width: 0, height: 10 }, 500, 500), /Invalid OCR/);
});

test('shouldInvertPixels detects dark backgrounds and leaves light backgrounds unchanged', () => {
  const makePixels = (value) => {
    const arr = new Uint8ClampedArray(400 * 4);
    for (let i = 0; i < arr.length; i += 4) {
      arr[i] = value;
      arr[i + 1] = value;
      arr[i + 2] = value;
      arr[i + 3] = 255;
    }
    return arr;
  };
  assert.equal(shouldInvertPixels(makePixels(24)), true);
  assert.equal(shouldInvertPixels(makePixels(127)), true);
  assert.equal(shouldInvertPixels(makePixels(128)), false);
  assert.equal(shouldInvertPixels(makePixels(245)), false);
  assert.equal(shouldInvertPixels(new Uint8ClampedArray(0)), false);
});

test('recognizeImage applies HiDPI crop scaling, upscales canvas and maps word boxes back', async () => {
  const canvases = fakeCanvasFactory({ brightness: 240 });
  let closed = 0;
  let workerCreated = 0;
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 2000, height: 1600, close: () => { closed++; } }),
    makeWorker: async () => {
      workerCreated++;
      return {
        recognize: async () => fakeRecognizeData([
          { text: 'Hello', bbox: { x0: 20, y0: 40, x1: 120, y1: 80 } },
          { text: 'world.', bbox: { x0: 140, y0: 40, x1: 260, y1: 80 } },
        ]),
        terminate: async () => {},
      };
    },
  });

  const result = await engine.recognizeImage({
    dataUrl: PNG('hidpi'),
    crop: { left: 100, top: 50, width: 300, height: 200 },
    viewport: { width: 1000, height: 800 },
    tabId: 1,
    requestId: 'r1',
  });
  assert.equal(workerCreated, 1);
  assert.equal(closed, 1, 'decoded ImageBitmap is closed');
  // 2x HiDPI crop -> 600x400 image region; OCR upscales by 2x -> 1200x800 canvas
  assert.equal(canvases.created[0].width, 1200);
  assert.equal(canvases.created[0].height, 800);
  assert.equal(canvases.created[0].draws.length, 1, 'light background is drawn once without inversion');
  assert.deepEqual(canvases.created[0].draws[0].args.slice(1), [200, 100, 600, 400, 0, 0, 1200, 800]);
  assert.equal(result.width, 600);
  assert.equal(result.height, 400);
  assert.equal(result.text, 'Hello world.');
  assert.deepEqual(result.paragraphs[0].words[0].box, { x0: 10, y0: 20, x1: 60, y1: 40 });
  engine.disposeWorker();
});

test('dark-mode images are automatically inverted before Tesseract recognition', async () => {
  const canvases = fakeCanvasFactory({ brightness: 20 });
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 500, height: 300, close() {} }),
    makeWorker: async () => ({
      recognize: async () => fakeRecognizeData([{ text: 'Dark', bbox: { x0: 10, y0: 10, x1: 80, y1: 40 } }]),
      terminate: async () => {},
    }),
  });

  const result = await engine.recognizeImage({ dataUrl: PNG('dark'), tabId: 2, requestId: 'd1' });
  assert.equal(result.text, 'Dark');
  assert.equal(canvases.created[0].draws.length, 2, 'drawn once to inspect, once inverted');
  assert.equal(canvases.created[0].draws[0].filter, 'none');
  assert.equal(canvases.created[0].draws[1].filter, 'invert(1)');
  engine.disposeWorker();
});

test('SHA-256 LRU cache reuses hits and evicts least-recently-used entries past cacheLimit', async () => {
  let recognitions = 0;
  const canvases = fakeCanvasFactory();
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    cacheLimit: 2,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 400, height: 200, close() {} }),
    makeWorker: async () => ({
      recognize: async () => {
        recognitions++;
        return fakeRecognizeData([{ text: `Hit${recognitions}.`, bbox: { x0: 10, y0: 10, x1: 90, y1: 40 } }]);
      },
      terminate: async () => {},
    }),
  });

  const a1 = await engine.recognizeImage({ dataUrl: PNG('A'), tabId: 1, requestId: '1' });
  const b1 = await engine.recognizeImage({ dataUrl: PNG('B'), tabId: 1, requestId: '2' });
  assert.equal(recognitions, 2);
  // Touch A so B becomes least-recently-used.
  const a2 = await engine.recognizeImage({ dataUrl: PNG('A'), tabId: 1, requestId: '3' });
  assert.equal(recognitions, 2, 'cached A returned without re-running OCR');
  assert.equal(a2.text, a1.text);
  // Add C -> evicts B, keeps A and C.
  await engine.recognizeImage({ dataUrl: PNG('C'), tabId: 1, requestId: '4' });
  assert.equal(engine.cacheSize(), 2);
  assert.equal(recognitions, 3);
  await engine.recognizeImage({ dataUrl: PNG('A'), tabId: 1, requestId: '5' });
  assert.equal(recognitions, 3, 'A remained in cache');
  const b2 = await engine.recognizeImage({ dataUrl: PNG('B'), tabId: 1, requestId: '6' });
  assert.equal(recognitions, 4, 'B was evicted and re-recognised');
  assert.notEqual(b2.text, b1.text);
  assert.equal(CACHE_LIMIT, 6);
  engine.disposeWorker();
});

test('busy check rejects overlapping OCR jobs and idle timer disposes the worker', async () => {
  let release;
  let terminated = 0;
  const canvases = fakeCanvasFactory();
  const engine = createOcrEngine({
    idleDisposeMs: 40,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 400, height: 200, close() {} }),
    makeWorker: async () => ({
      recognize: () => new Promise((resolve) => {
        release = () => resolve(fakeRecognizeData([{ text: 'Done.', bbox: { x0: 10, y0: 10, x1: 60, y1: 40 } }]));
      }),
      terminate: async () => { terminated++; },
    }),
  });

  const first = engine.recognizeImage({ dataUrl: PNG('busy-1'), tabId: 1, requestId: 'req-1' });
  assert.equal(engine.isBusy(), true);
  await assert.rejects(
    engine.recognizeImage({ dataUrl: PNG('busy-2'), tabId: 2, requestId: 'req-2' }),
    /still finishing/,
  );
  // Wait a tick for recognize() to bind `release`.
  for (let i = 0; i < 20 && !release; i++) await new Promise((r) => setTimeout(r, 5));
  release();
  assert.equal((await first).text, 'Done.');
  assert.equal(engine.isBusy(), false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(terminated, 1, 'idle worker disposed after idle timeout');
});

test('cancel aborts only the matching job/tab, disposes the worker, and frees the engine', async () => {
  let terminated = 0;
  let recognizeStarted;
  const started = new Promise((resolve) => { recognizeStarted = resolve; });
  const canvases = fakeCanvasFactory();
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 400, height: 200, close() {} }),
    makeWorker: async () => ({
      recognize: () => {
        recognizeStarted();
        return new Promise(() => {}); // hangs until cancelled
      },
      terminate: async () => { terminated++; },
    }),
  });

  const job = engine.recognizeImage({ dataUrl: PNG('hang'), tabId: 5, requestId: 'c-1' });
  await started;
  // Wrong tab or wrong requestId must not cancel another tab's job.
  assert.equal(engine.cancel({ tabId: 99, requestId: 'c-1' }), false);
  assert.equal(engine.cancel({ tabId: 5, requestId: 'other' }), false);
  assert.equal(engine.isBusy(), true);

  assert.equal(engine.cancel({ tabId: 5, requestId: 'c-1' }), true);
  await assert.rejects(job, /OCR cancelled/);
  assert.equal(engine.isBusy(), false);
  assert.equal(terminated, 1, 'cancelled worker is terminated');
});

test('timeout aborts hung OCR jobs and rejects oversized or invalid images', async () => {
  let terminated = 0;
  const canvases = fakeCanvasFactory();
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    timeoutMs: 30,
    createCanvas: canvases.createCanvas,
    decodeImage: async (url) => (url.includes('huge') ? { width: 8000, height: 5000, close() {} } : { width: 300, height: 200, close() {} }),
    makeWorker: async () => ({
      recognize: () => new Promise(() => {}),
      terminate: async () => { terminated++; },
    }),
  });

  await assert.rejects(engine.recognizeImage({ dataUrl: 'https://example.com/a.png', tabId: 1, requestId: 'inv' }), /Invalid OCR image/);
  await assert.rejects(engine.recognizeImage({ dataUrl: `data:image/png;base64,${'A'.repeat(MAX_DATA_URL_LENGTH)}`, tabId: 1, requestId: 'big-str' }), /Invalid OCR image/);
  await assert.rejects(engine.recognizeImage({ dataUrl: `data:image/png;base64,huge`, tabId: 1, requestId: 'big-px' }), /too large/);
  assert.equal(MAX_IMAGE_PIXELS, 32_000_000);

  await assert.rejects(engine.recognizeImage({ dataUrl: PNG('slow'), tabId: 1, requestId: 'to' }), /timed out/);
  assert.equal(terminated, 1);
});

test('cropped OCR succeeds on 8K screenshots while rejecting oversized crops, and probeImageDimensions reads PNG/JPEG headers', async () => {
  // Minimal PNG header declaring 7680 x 4320
  const pngHdr = new Uint8Array(24);
  pngHdr.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const pngView = new DataView(pngHdr.buffer);
  pngView.setUint32(16, 7680, false);
  pngView.setUint32(20, 4320, false);
  assert.deepEqual(probeImageDimensions(pngHdr), { width: 7680, height: 4320 });

  // Minimal JPEG header with SOF0 declaring 1920 x 1080
  const jpgHdr = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03, 0x01, 0x11, 0x00,
    0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  assert.deepEqual(probeImageDimensions(jpgHdr), { width: 1920, height: 1080 });

  const canvases = fakeCanvasFactory();
  const engine = createOcrEngine({
    idleDisposeMs: 50,
    createCanvas: canvases.createCanvas,
    decodeImage: async () => ({ width: 7680, height: 4320, close() {} }),
    makeWorker: async () => ({
      recognize: async () => fakeRecognizeData([{ text: 'Sharp', bbox: { x0: 10, y0: 10, x1: 90, y1: 40 } }]),
      terminate: async () => {},
    }),
  });

  // Small crop on 8K screenshot succeeds!
  const res = await engine.recognizeImage({
    dataUrl: PNG('8k-small-crop'),
    crop: { left: 100, top: 100, width: 120, height: 50 },
    viewport: { width: 3840, height: 2160 },
    tabId: 1,
    requestId: 'ok-8k',
  });
  assert.equal(res.text, 'Sharp');
  assert.equal(res.width, 240);
  assert.equal(res.height, 100);

  // Full-frame crop exceeding MAX_IMAGE_PIXELS is still rejected!
  await assert.rejects(
    engine.recognizeImage({
      dataUrl: PNG('8k-full-crop'),
      crop: { left: 0, top: 0, width: 3840, height: 2160 },
      viewport: { width: 3840, height: 2160 },
      tabId: 1,
      requestId: 'big-crop',
    }),
    /too large/,
  );
  engine.disposeWorker();
});

test('ocr-text rejoins hyphenated lines, keeps multi-column reading order, and falls back to plain text', () => {
  const word = (text, x0, y0, line) => ({ text, box: { x0, y0, x1: x0 + text.length * 10, y1: y0 + 20 }, line });
  const paragraphs = [
    { words: [word('Right', 400, 20, 0), word('column.', 460, 20, 0)] },
    { words: [word('An', 10, 20, 0), word('extraor-', 40, 20, 0), word('dinary', 10, 50, 1), word('day.', 80, 50, 1)] },
  ];
  assert.deepEqual(paragraphsToBlocks(paragraphs), ['An extraordinary day.', 'Right column.']);
  assert.equal(paragraphsToText(paragraphs), 'An extraordinary day.\n\nRight column.');

  const fromText = ocrResultToSentences({ paragraphs: [], text: 'First heading\n\nSecond sentence. Third one!' });
  assert.deepEqual(fromText.blocks, ['First heading', 'Second sentence. Third one!']);
  assert.deepEqual(fromText.sentences, [
    { text: 'First heading', blockIndex: 0 },
    { text: 'Second sentence.', blockIndex: 1 },
    { text: 'Third one!', blockIndex: 1 },
  ]);
  assert.deepEqual(ocrResultToBlocks({ paragraphs: [], text: '   ...   ' }), []);
});

test('kindle-ocr exports remain backwards-compatible and validate inputs cleanly', async () => {
  const { recognizeKindle, cancelKindle } = await import('../src/kindle-ocr.js');
  assert.equal(typeof recognizeKindle, 'function');
  assert.equal(typeof cancelKindle, 'function');
  assert.doesNotThrow(() => cancelKindle({ tabId: 1, requestId: 'none' }));
  await assert.rejects(recognizeKindle({ images: [], tabId: 1, requestId: 'bad' }), /Invalid Kindle page count/);
  await assert.rejects(recognizeKindle({ images: [{}, {}, {}, {}, {}], tabId: 1, requestId: 'bad' }), /Invalid Kindle page count/);
});
