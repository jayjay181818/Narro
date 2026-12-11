import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeZipPath, openZip, resolveZipPath } from '../src/zip-reader.js';
import { makeZip } from './helpers/zip-fixture.js';

test('ZIP reader: reads STORE (0) and DEFLATE (8) entries, UTF-8 text, BOM, and comments', async () => {
  const archive = makeZip([
    { name: 'mimetype', data: 'application/epub+zip', method: 0 },
    { name: 'dir/', data: '', method: 0 },
    { name: 'dir/hello.txt', data: '\uFEFFHello, café & 日本語!', method: 8 },
    { name: 'streamed.txt', data: 'Streamed entry with data descriptor.', method: 8, dataDescriptor: true },
    { name: 'binary.bin', data: new Uint8Array([0, 1, 2, 254, 255]), method: 0, extra: new Uint8Array([9, 9, 9, 9]) },
  ], { comment: 'Archive comment with PK\x05\x06 lookalike' });

  // Accepts both Uint8Array and ArrayBuffer.
  const zip = openZip(archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength));
  assert.deepEqual(zip.list(), ['mimetype', 'dir/hello.txt', 'streamed.txt', 'binary.bin']);
  assert.equal(zip.has('mimetype'), true);
  assert.equal(zip.has('dir/hello.txt'), true);
  assert.equal(zip.has('missing.txt'), false);
  assert.equal(zip.has('../escape.txt'), false);

  assert.equal(await zip.readText('mimetype'), 'application/epub+zip');
  assert.equal(await zip.readText('dir/hello.txt'), 'Hello, café & 日本語!', 'UTF-8 decoded and BOM stripped');
  assert.equal(await zip.readText('streamed.txt'), 'Streamed entry with data descriptor.');
  assert.deepEqual(await zip.readBytes('binary.bin'), new Uint8Array([0, 1, 2, 254, 255]));
  await assert.rejects(zip.readText('missing.txt'), (err) => err.code === 'not-found');
});

test('ZIP reader: normalizes and resolves safe paths, rejects traversal and absolute paths', () => {
  assert.equal(normalizeZipPath('./OEBPS/content.opf'), 'OEBPS/content.opf');
  assert.equal(normalizeZipPath('word\\document.xml'), 'word/document.xml');
  assert.equal(resolveZipPath('OEBPS/opf', '../Text/chapter%201.xhtml#sec1'), 'OEBPS/Text/chapter 1.xhtml');
  assert.equal(resolveZipPath('', 'content.opf'), 'content.opf');

  for (const bad of ['../secret.txt', 'a/../../secret.txt', '/etc/passwd', '\\Windows\\system.ini', 'C:/secret.txt', 'a\0b.txt', '']) {
    assert.throws(() => normalizeZipPath(bad), (err) => err.code === 'path-traversal', bad);
  }
  for (const bad of ['../../outside.xhtml', '/absolute.xhtml', 'https://evil.test/x', 'C:/x', 'a\0b']) {
    assert.throws(() => resolveZipPath('OEBPS', bad), (err) => err.code === 'path-traversal', bad);
  }
});

test('ZIP reader: rejects archives containing path-traversal or absolute entry names', () => {
  for (const badName of ['../evil.txt', 'OEBPS/../../evil.txt', '/etc/passwd', 'C:\\evil.txt', 'dir\\..\\evil.txt', '../evil-dir/']) {
    const archive = makeZip([{ name: badName, data: 'x', method: 0 }]);
    assert.throws(() => openZip(archive), (err) => err.code === 'path-traversal', badName);
  }
});

test('ZIP reader: enforces archive size, entry count, single-entry, and total uncompressed limits', () => {
  const small = makeZip([{ name: 'a.txt', data: 'a'.repeat(500), method: 0 }]);
  assert.throws(() => openZip(small, { maxArchiveBytes: 200 }), (err) => err.code === 'too-large');

  const many = makeZip([
    { name: '1.txt', data: 'a', method: 0 },
    { name: '2.txt', data: 'b', method: 0 },
    { name: '3.txt', data: 'c', method: 0 },
  ]);
  assert.throws(() => openZip(many, { maxEntries: 2 }), (err) => err.code === 'too-large');

  const bigEntry = makeZip([{ name: 'big.txt', data: 'x'.repeat(2000), method: 8 }]);
  assert.throws(() => openZip(bigEntry, { maxEntryBytes: 1000 }), (err) => err.code === 'too-large');

  const bigTotal = makeZip([
    { name: 'a.txt', data: 'x'.repeat(800), method: 8 },
    { name: 'b.txt', data: 'y'.repeat(800), method: 8 },
  ]);
  assert.throws(() => openZip(bigTotal, { maxTotalBytes: 1200 }), (err) => err.code === 'too-large');
});

test('ZIP reader: blocks zip bombs by compression ratio and by lying uncompressed-size headers', async () => {
  // 200 KB of zeros compresses to ~220 bytes (ratio ~900:1 > default 200:1).
  const bombData = new Uint8Array(200 * 1024);
  const declaredBomb = makeZip([{ name: 'bomb.txt', data: bombData, method: 8 }]);
  assert.throws(() => openZip(declaredBomb), (err) => err.code === 'zip-bomb', 'caught at header scan');

  // Lying header claims only 128 bytes uncompressed, while deflate stream expands to 200 KB.
  const lyingBomb = makeZip([{ name: 'sneaky.txt', data: bombData, method: 8, declaredUncompressed: 128 }]);
  const zip = openZip(lyingBomb);
  await assert.rejects(zip.readBytes('sneaky.txt'), (err) => err.code === 'zip-bomb' || err.code === 'too-large');
});

test('ZIP reader: rejects encrypted entries, unsupported methods, and malformed/corrupt archives', async () => {
  const encrypted = makeZip([{ name: 'secret.txt', data: 'hidden', method: 0, flags: 0x0001 }]);
  await assert.rejects(openZip(encrypted).readText('secret.txt'), (err) => err.code === 'encrypted');

  const badMethod = makeZip([{ name: 'lzma.txt', data: 'data', method: 14 }]);
  await assert.rejects(openZip(badMethod).readBytes('lzma.txt'), (err) => err.code === 'unsupported');

  assert.throws(() => openZip(new TextEncoder().encode('not a zip')), (err) => err.code === 'invalid');
  assert.throws(() => openZip(new Uint8Array(10)), (err) => err.code === 'invalid');

  // Corrupt DEFLATE payload fails cleanly.
  const corrupt = makeZip([{ name: 'bad.txt', data: 'hello world'.repeat(20), method: 8 }]);
  // Flip bytes inside the compressed payload right after local header (30 + 7 = 37).
  corrupt[38] ^= 0xff;
  corrupt[39] ^= 0xff;
  await assert.rejects(openZip(corrupt).readText('bad.txt'), (err) => err.code === 'invalid');
});

test('ZIP reader: inflates in bounded backpressured slices and stops feeding once output limit is hit', async () => {
  const OriginalDS = globalThis.DecompressionStream;
  const writtenSliceLengths = [];
  // Build a multi-chunk compressed entry (> 16 KB compressed) with a lying declared size of 4096 bytes.
  const pseudoRandom = new Uint8Array(64 * 1024);
  for (let i = 0; i < pseudoRandom.length; i++) pseudoRandom[i] = (i * 131 + (i >> 3)) & 0xff;
  const archive = makeZip([{ name: 'stream.bin', data: pseudoRandom, method: 8, declaredUncompressed: 4096 }]);

  globalThis.DecompressionStream = class SpyDecompressionStream extends OriginalDS {
    constructor(format) {
      super(format);
      const origWritable = this.writable;
      const writer = origWritable.getWriter();
      Object.defineProperty(this, 'writable', {
        value: new WritableStream({
          write(chunk) {
            writtenSliceLengths.push(chunk.byteLength);
            return writer.write(chunk);
          },
          close() { return writer.close(); },
          abort(reason) { return writer.abort(reason); },
        }),
      });
    }
  };
  try {
    const zip = openZip(archive);
    await assert.rejects(zip.readBytes('stream.bin'), (err) => err.code === 'zip-bomb' || err.code === 'too-large');
    assert.ok(writtenSliceLengths.length >= 1, 'wrote at least one slice');
    assert.ok(writtenSliceLengths.every((len) => len <= 4096), `all slices bounded <= 4096 bytes, saw ${writtenSliceLengths}`);
    const totalFed = writtenSliceLengths.reduce((sum, n) => sum + n, 0);
    assert.ok(totalFed < pseudoRandom.byteLength / 2, `stopped feeding early after ${totalFed} bytes`);
  } finally {
    globalThis.DecompressionStream = OriginalDS;
  }
});
