// Safe in-browser ZIP archive reader (no dependencies, Chrome 116+ and Node 22+).
//
// Parses End of Central Directory, Central Directory headers, and Local File Headers from a
// Uint8Array or ArrayBuffer. Supports compression method 0 (STORE) and method 8 (DEFLATE via the
// standard DecompressionStream('deflate-raw')). Enforces strict bounds against zip bombs,
// path traversal, encrypted entries, and malformed headers.

export const ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 50 * 1024 * 1024, // 50 MB compressed archive
  maxEntries: 2000,
  maxEntryBytes: 50 * 1024 * 1024, // 50 MB single uncompressed entry
  maxTotalBytes: 50 * 1024 * 1024, // 50 MB total uncompressed bytes
  maxCompressionRatio: 200, // refuse extreme expansion ratios (zip bombs)
  minRatioCheckBytes: 64 * 1024, // only apply ratio check above 64 KB
});

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX_COMMENT = 65535;
const UTF8_DECODER = new TextDecoder('utf-8');

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipError(code, message) {
  return Object.assign(new Error(message), { code });
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw zipError('invalid', 'Expected binary data for ZIP archive.');
}

/**
 * Normalizes a raw ZIP entry path and rejects path traversal, absolute paths, drive letters, and
 * null bytes. Returns the normalized forward-slash path (without leading `./`), or `''` for an
 * explicit empty/directory-only root marker after validation.
 */
export function normalizeZipPath(rawPath, { allowDirectory = false } = {}) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw zipError('path-traversal', 'ZIP entry has an empty path.');
  }
  if (rawPath.includes('\0')) {
    throw zipError('path-traversal', 'ZIP entry path contains a null byte.');
  }
  const slash = rawPath.replace(/\\/g, '/');
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash)) {
    throw zipError('path-traversal', `ZIP entry uses an absolute path: ${rawPath}`);
  }
  const isDir = slash.endsWith('/');
  const parts = slash.split('/');
  const clean = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw zipError('path-traversal', `ZIP entry contains path traversal: ${rawPath}`);
    }
    clean.push(part);
  }
  if (!clean.length) {
    if (allowDirectory && isDir) return '';
    throw zipError('path-traversal', `ZIP entry has an invalid path: ${rawPath}`);
  }
  return clean.join('/');
}

/**
 * Safely resolves a relative URI/path `relPath` against a normalized archive directory `baseDir`
 * (e.g. `OEBPS` or `''`). Strips `#fragment` and `?query`, decodes percent-encoding, and rejects
 * absolute paths, drive letters, null bytes, or any `..` climbing past the archive root.
 */
export function resolveZipPath(baseDir, relPath) {
  if (typeof relPath !== 'string') {
    throw zipError('path-traversal', 'Relative archive path must be a string.');
  }
  const withoutFragment = relPath.split('#')[0].split('?')[0].trim();
  let decoded;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    decoded = withoutFragment;
  }
  if (!decoded || decoded.includes('\0')) {
    throw zipError('path-traversal', 'Archive path is empty or invalid.');
  }
  const slash = decoded.replace(/\\/g, '/');
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(slash)) {
    throw zipError('path-traversal', `Archive path escapes the archive: ${relPath}`);
  }
  const stack = baseDir ? normalizeZipPath(baseDir).split('/') : [];
  for (const segment of slash.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!stack.length) {
        throw zipError('path-traversal', `Archive path escapes the archive root: ${relPath}`);
      }
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  if (!stack.length) {
    throw zipError('path-traversal', `Archive path resolves to empty: ${relPath}`);
  }
  return stack.join('/');
}

// Finds the End of Central Directory (EOCD) record, validating that its comment ends at EOF.
function findEocd(bytes, view) {
  if (bytes.byteLength < 22) {
    throw zipError('invalid', 'This file is too small to be a valid ZIP archive.');
  }
  const minPos = Math.max(0, bytes.byteLength - 22 - MAX_COMMENT);
  for (let pos = bytes.byteLength - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) !== SIG_EOCD) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLength !== bytes.byteLength) continue;
    return pos;
  }
  throw zipError('invalid', 'This file is not a valid ZIP archive.');
}

// Streams raw DEFLATE bytes through DecompressionStream('deflate-raw') in bounded input slices
// under pull-based backpressure, with strict byte and ratio caps so a lying header or zip bomb is
// aborted immediately rather than expanding unbounded memory in a single write.
const INFLATE_SLICE_BYTES = 4 * 1024;

async function inflateRaw(compressed, { expectedSize, maxBytes, maxCompressionRatio, minRatioCheckBytes, signal }) {
  if (typeof DecompressionStream !== 'function') {
    throw zipError('unsupported', 'This browser does not support in-browser ZIP decompression.');
  }
  const hardCap = Math.min(maxBytes, expectedSize);
  const sliceSize = Math.max(512, Math.min(INFLATE_SLICE_BYTES, Math.ceil(Math.max(1, hardCap) / 4)));
  let offset = 0;
  let stopped = false;

  const source = new ReadableStream({
    pull(controller) {
      if (stopped || signal?.aborted) {
        controller.close();
        return;
      }
      if (offset >= compressed.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + sliceSize, compressed.byteLength);
      controller.enqueue(compressed.subarray(offset, end));
      offset = end;
    },
    cancel() {
      stopped = true;
    },
  });

  const ds = new DecompressionStream('deflate-raw');
  const readable = source.pipeThrough(ds);
  const reader = readable.getReader();
  const chunks = [];
  let total = 0;
  const compressedLen = Math.max(1, compressed.byteLength);

  try {
    for (;;) {
      if (signal?.aborted) throw zipError('cancelled', 'Reading the file was cancelled.');
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total >= minRatioCheckBytes && total / compressedLen > maxCompressionRatio) {
        throw zipError('zip-bomb', 'This archive exceeds safe decompression limits.');
      }
      if (total > maxBytes) {
        throw zipError('too-large', 'This archive expands past the safety limit.');
      }
      if (total > hardCap) {
        throw zipError('zip-bomb', 'Archive entry expanded beyond its declared size.');
      }
      chunks.push(value);
    }
  } catch (error) {
    stopped = true;
    await reader.cancel().catch(() => {});
    if (error?.code) throw error;
    throw zipError('invalid', 'This archive is damaged and could not be decompressed.');
  } finally {
    stopped = true;
    reader.releaseLock();
  }

  if (total !== expectedSize) {
    throw zipError('invalid', 'Archive entry size does not match its header.');
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Opens a ZIP archive from `input` (ArrayBuffer or Uint8Array), validating its directory structure
 * and enforcing safety limits. Returns `{ list(), has(path), readBytes(path), readText(path) }`.
 */
export function openZip(input, limits = {}) {
  const bytes = toBytes(input);
  const cfg = { ...ZIP_LIMITS, ...limits };
  if (bytes.byteLength > cfg.maxArchiveBytes) {
    throw zipError('too-large', `This file is over ${Math.round(cfg.maxArchiveBytes / 1024 / 1024)} MB.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdPos = findEocd(bytes, view);

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdDisk = view.getUint16(eocdPos + 6, true);
  const entriesOnDisk = view.getUint16(eocdPos + 8, true);
  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw zipError('invalid', 'ZIP64 archives are not supported.');
  }
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw zipError('invalid', 'Multi-part ZIP archives are not supported.');
  }
  if (totalEntries > cfg.maxEntries) {
    throw zipError('too-large', 'This archive contains too many files to open safely.');
  }
  if (cdOffset + cdSize > eocdPos) {
    throw zipError('invalid', 'The ZIP archive directory is truncated or malformed.');
  }

  const entries = new Map();
  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;
  let declaredTotal = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw zipError('invalid', 'The ZIP archive directory is damaged.');
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nextPos = pos + 46 + nameLength + extraLength + commentLength;
    if (nextPos > cdEnd) {
      throw zipError('invalid', 'A ZIP directory entry extends past the central directory.');
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw zipError('invalid', 'ZIP64 entries are not supported.');
    }

    const rawName = UTF8_DECODER.decode(bytes.subarray(pos + 46, pos + 46 + nameLength));
    const isDirEntry = /[\\/]$/.test(rawName) && compressedSize === 0 && uncompressedSize === 0;
    const path = normalizeZipPath(rawName, { allowDirectory: isDirEntry });

    pos = nextPos;
    if (isDirEntry) continue;

    if (uncompressedSize > cfg.maxEntryBytes) {
      throw zipError('too-large', 'A file inside this archive is too large to open safely.');
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > cfg.maxTotalBytes) {
      throw zipError('too-large', 'This archive expands past the safety limit.');
    }
    if (method !== 0 && uncompressedSize >= cfg.minRatioCheckBytes && uncompressedSize / Math.max(1, compressedSize) > cfg.maxCompressionRatio) {
      throw zipError('zip-bomb', 'This archive exceeds safe decompression limits.');
    }
    if (localHeaderOffset + 30 > cdOffset) {
      throw zipError('invalid', 'A ZIP entry points outside the archive.');
    }

    if (!entries.has(path)) {
      entries.set(path, { path, flags, method, crc32: expectedCrc, compressedSize, uncompressedSize, localHeaderOffset });
    }
  }

  // Track unique entries extracted so repeated reads of the same small file don't double-count,
  // while total distinct uncompressed output across the archive can never exceed maxTotalBytes.
  let extractedTotal = 0;
  const counted = new Set();

  function lookup(path) {
    const normalized = normalizeZipPath(path);
    return entries.get(normalized) ?? null;
  }

  async function readBytes(path, { signal } = {}) {
    if (signal?.aborted) throw zipError('cancelled', 'Reading the file was cancelled.');
    const entry = lookup(path);
    if (!entry) throw zipError('not-found', `Archive entry not found: ${path}`);

    const off = entry.localHeaderOffset;
    if (off + 30 > bytes.byteLength || view.getUint32(off, true) !== SIG_LOCAL) {
      throw zipError('invalid', 'A ZIP file header is damaged.');
    }
    const localFlags = view.getUint16(off + 6, true);
    if ((entry.flags & 0x0001) !== 0 || (localFlags & 0x0001) !== 0) {
      throw zipError('encrypted', 'This archive is encrypted and cannot be opened.');
    }
    const localNameLen = view.getUint16(off + 26, true);
    const localExtraLen = view.getUint16(off + 28, true);
    const dataStart = off + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart < off + 30 || dataEnd > bytes.byteLength) {
      throw zipError('invalid', 'A ZIP entry extends past the end of the archive.');
    }

    const alreadyCounted = counted.has(entry.path);
    const remainingBudget = alreadyCounted ? cfg.maxTotalBytes : cfg.maxTotalBytes - extractedTotal;
    if (!alreadyCounted && entry.uncompressedSize > remainingBudget) {
      throw zipError('too-large', 'This archive expands past the safety limit.');
    }

    let out;
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw zipError('invalid', 'Stored ZIP entry has mismatched sizes.');
      }
      out = bytes.slice(dataStart, dataEnd);
    } else if (entry.method === 8) {
      const compressed = bytes.subarray(dataStart, dataEnd);
      out = await inflateRaw(compressed, {
        expectedSize: entry.uncompressedSize,
        maxBytes: Math.min(cfg.maxEntryBytes, remainingBudget),
        maxCompressionRatio: cfg.maxCompressionRatio,
        minRatioCheckBytes: cfg.minRatioCheckBytes,
        signal,
      });
    } else {
      throw zipError('unsupported', `Unsupported ZIP compression method (${entry.method}).`);
    }

    if (entry.crc32 !== 0 && crc32(out) !== entry.crc32) {
      throw zipError('invalid', 'Archive entry failed integrity check (corrupt data).');
    }

    if (!alreadyCounted) {
      counted.add(entry.path);
      extractedTotal += out.byteLength;
    }
    return out;
  }

  async function readText(path, { encoding = 'utf-8', signal } = {}) {
    const data = await readBytes(path, { signal });
    const decoder = encoding.toLowerCase() === 'utf-8' ? UTF8_DECODER : new TextDecoder(encoding);
    const text = decoder.decode(data);
    return text.startsWith('\uFEFF') ? text.slice(1) : text;
  }

  return {
    list: () => [...entries.keys()],
    has: (path) => {
      try {
        return lookup(path) !== null;
      } catch {
        return false;
      }
    },
    readBytes,
    readText,
  };
}
