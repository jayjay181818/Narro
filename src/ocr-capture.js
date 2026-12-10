// Validates screen-region / image OCR capture requests from a tab's top frame and takes a
// screenshot of the active tab using Chrome's captureVisibleTab (granted by activeTab on user
// gesture from the popup or context menu — no extra host permissions required).

export async function captureOcrRegion(msg, sender, chromeApi = chrome) {
  if (!sender?.tab || sender.frameId !== 0) {
    throw new Error('Screen region OCR is only available in the top frame of a tab.');
  }
  const { viewport, rect } = msg ?? {};
  if (
    !viewport
    || ![viewport.width, viewport.height].every((value) => Number.isFinite(value) && value >= 50 && value <= 10000)
  ) {
    throw new Error('Invalid viewport for screen region OCR.');
  }
  if (
    !rect
    || !['left', 'top', 'width', 'height'].every((key) => Number.isFinite(rect[key]))
    || rect.left < 0
    || rect.top < 0
    || rect.width < 4
    || rect.height < 4
    || rect.left + rect.width > viewport.width + 1
    || rect.top + rect.height > viewport.height + 1
  ) {
    throw new Error('Invalid screen region for OCR.');
  }
  const checkActive = async () => {
    const [active] = await chromeApi.tabs.query({ active: true, windowId: sender.tab.windowId });
    if (active?.id !== sender.tab.id || (sender.url && active.url && active.url !== sender.url)) {
      throw new Error('Keep the tab active while capturing text.');
    }
  };
  await checkActive();
  const screenshot = await chromeApi.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' });
  await checkActive();
  return { screenshot, crop: rect, viewport };
}
