// Where an export's MP3 goes as it's made: a file in the extension's origin-private file system
// (OPFS), which only Tellry's own pages can open. Written clip by clip, so a long export never sits
// in memory, and handed to Tellry's pages as a blob: URL for the file once it's closed.
//
// Files live in one folder, EXPORT_DIR, named by export id. They're deleted when the export is
// released or expires (offscreen.js). Nothing else keeps them: when the offscreen document starts,
// none of its exports exist any more (their blob: URLs went with the document that made them), so
// whatever is in the folder is left over from before (a closed document, a crash, a restart of
// Chrome) and is deleted (clearExportFiles).
//
// The parts it needs from the browser are passed in, so the tests can run it on a fake directory.

export const EXPORT_DIR = 'narro-exports';

/** The export folder, made if needed. `storage`: navigator.storage. */
export async function exportDirectory(storage = navigator.storage) {
  const root = await storage.getDirectory();
  return root.getDirectoryHandle(EXPORT_DIR, { create: true });
}

/** The file name for an export: its id, made safe for a file name. */
export function exportFileName(exportId) {
  return `${String(exportId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)}.mp3`;
}

/**
 * Opens a new, empty file for an export, as the sink audio-export.js exportAudio writes to:
 *   write(bytes): appends bytes.
 *   close(): finishes the file; resolves { file, bytes } (file: a File read from disk, not memory).
 *   discard(): drops what was written and deletes the file.
 * Writes go through a FileSystemWritableFileStream, which keeps them in a swap file until close():
 * the export's file is empty until it's finished (a document that dies mid-export leaves that empty
 * file and the swap file, which clearExportFiles removes next time).
 */
export async function createExportFile(directory, exportId) {
  const name = exportFileName(exportId);
  const handle = await directory.getFileHandle(name, { create: true });
  let writable;
  try {
    writable = await handle.createWritable({ keepExistingData: false });
  } catch (error) {
    await removeExportFile(directory, name).catch(() => {});
    throw error;
  }
  let open = true;
  let written = 0;
  return {
    name,
    async write(bytes) {
      if (!open) throw new Error('The export file is closed.');
      if (!bytes?.byteLength) return;
      await writable.write(bytes);
      written += bytes.byteLength;
    },
    async close() {
      if (!open) throw new Error('The export file is closed.');
      open = false;
      await writable.close();
      const file = await handle.getFile();
      if (file.size !== written) throw new Error(`The export file holds ${file.size} bytes, not ${written}.`);
      return { file, bytes: file.size, name };
    },
    async discard() {
      if (open) {
        open = false;
        await writable.abort().catch(() => {});
      }
      await removeExportFile(directory, name);
    },
  };
}

/** Deletes an export's file by its name; a file already gone is fine. */
export async function removeExportFile(directory, name) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (error?.name !== 'NotFoundError') throw error;
  }
}

/** Deletes every file in the export folder except those named in `keep`. Resolves with the names deleted. */
export async function clearExportFiles(directory, keep = new Set()) {
  const names = [];
  for await (const name of directory.keys()) if (!keep.has(name)) names.push(name);
  const removed = [];
  for (const name of names) {
    try {
      await directory.removeEntry(name, { recursive: true });
      removed.push(name);
    } catch {}
  }
  return removed;
}

/** Bytes in the export folder, by file name: for checking what's left behind. */
export async function exportFileSizes(directory) {
  const sizes = {};
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === 'file') sizes[name] = (await handle.getFile()).size;
  }
  return sizes;
}
