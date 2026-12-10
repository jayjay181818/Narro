import { ocrEngine, scaleCropToImage } from './ocr-engine.js';

export function cancelKindle({ tabId, requestId }) {
  ocrEngine.cancel({ tabId, requestId });
}

export async function recognizeKindle({ images, screenshot, viewport, tabId, requestId }) {
  if (ocrEngine.isBusy()) throw new Error('Kindle OCR is still finishing. Please retry in a moment.');
  if (!Array.isArray(images) || !images.length || images.length > 4) throw new Error('Invalid Kindle page count.');
  return ocrEngine.runJob({
    tabId,
    requestId,
    busyMessage: 'Kindle OCR is still finishing. Please retry in a moment.',
    cancelMessage: 'Kindle extraction cancelled.',
    timeoutMessage: 'Kindle OCR timed out. Try a smaller page or larger font.',
  }, async (signal) => {
    const capture = screenshot
      ? await ocrEngine.loadImage(screenshot, {
        invalidMessage: 'Invalid Kindle page image.',
        tooLargeMessage: 'Kindle page image is too large. Zoom out and retry.',
      })
      : null;
    try {
      const results = [];
      for (const image of images) {
        let crop = null;
        if (!image.dataUrl) {
          if (!capture || !viewport?.width || !viewport?.height) throw new Error('Missing Kindle screenshot.');
          crop = scaleCropToImage(
            image.rect,
            viewport,
            { width: capture.width, height: capture.height },
            'Kindle page moved. Please retry.',
          );
        }
        const { paragraphs, width, height } = await ocrEngine.recognizeBitmap(image.dataUrl || screenshot, {
          crop,
          signal,
          invalidMessage: 'Invalid Kindle page image.',
          tooLargeMessage: 'Kindle page image is too large. Zoom out and retry.',
          cropErrorMessage: 'Kindle page moved. Please retry.',
        });
        results.push({ paragraphs, width, height, source: 'ocr' });
      }
      return { pages: results };
    } finally {
      capture?.close?.();
    }
  });
}
