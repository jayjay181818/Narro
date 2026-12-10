// Minimal in-memory ZIP archive builder for tests (supports STORE and DEFLATE, custom headers,
// data descriptors, comments, encryption flags, and intentionally malformed/bomb entries).
import { deflateRawSync } from 'node:zlib';

const encoder = new TextEncoder();

// Standard IEEE 802.3 CRC-32 table.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function asBytes(content) {
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return encoder.encode(String(content ?? ''));
}

/**
 * Builds a real ZIP archive Uint8Array from an array of entries:
 *   { name, data, method?: 0 | 8, flags?: number, dataDescriptor?: boolean,
 *     declaredUncompressed?: number, declaredCompressed?: number, extra?: Uint8Array }
 */
export function makeZip(entries, { comment = '' } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const raw = asBytes(entry.data);
    const method = entry.method ?? 8;
    const compressed = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = crc32(raw);
    const flags = (entry.flags ?? 0) | (entry.dataDescriptor ? 0x08 : 0) | 0x0800;
    const extra = entry.extra ? asBytes(entry.extra) : new Uint8Array(0);
    const cdCompressed = entry.declaredCompressed ?? compressed.byteLength;
    const cdUncompressed = entry.declaredUncompressed ?? raw.byteLength;

    // Local file header (30 + name + extra)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength + extra.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, entry.dataDescriptor ? 0 : crc, true);
    lv.setUint32(18, entry.dataDescriptor ? 0 : cdCompressed, true);
    lv.setUint32(22, entry.dataDescriptor ? 0 : cdUncompressed, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, extra.byteLength, true);
    localHeader.set(nameBytes, 30);
    localHeader.set(extra, 30 + nameBytes.byteLength);

    localParts.push(localHeader, compressed);
    let dataDescLen = 0;
    if (entry.dataDescriptor) {
      const dd = new Uint8Array(16);
      const dv = new DataView(dd.buffer);
      dv.setUint32(0, 0x08074b50, true);
      dv.setUint32(4, crc, true);
      dv.setUint32(8, cdCompressed, true);
      dv.setUint32(12, cdUncompressed, true);
      localParts.push(dd);
      dataDescLen = 16;
    }

    // Central directory header (46 + name)
    const cdHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, cdCompressed, true);
    cv.setUint32(24, cdUncompressed, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);
    centralParts.push(cdHeader);

    offset += localHeader.byteLength + compressed.byteLength + dataDescLen;
  }

  const cdOffset = offset;
  const cdSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const commentBytes = encoder.encode(comment);
  const eocd = new Uint8Array(22 + commentBytes.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, commentBytes.byteLength, true);
  eocd.set(commentBytes, 22);

  const all = [...localParts, ...centralParts, eocd];
  const total = all.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
