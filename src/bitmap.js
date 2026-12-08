// NULL bitmap codec.
//
// v1 packs NULL bits MSB-first inside each byte (row 0 -> 0x80 of byte 0).
// v2 packs them LSB-first (row 0 -> 0x01 of byte 0). Decoding a v1 bitmap with
// the v2 rule silently relocates NULL rows, which is one of the core defects
// the validator must detect, so both orders are first-class here.

import { EncodingError } from './errors.js';

export const BIT_ORDER = Object.freeze({ MSB: 'msb', LSB: 'lsb' });

export function bitmapByteCount(rowCount) {
  return Math.ceil(Math.max(0, rowCount) / 8);
}

export function packBitmap(rowCount, nullRows, order) {
  const bytes = Buffer.alloc(bitmapByteCount(rowCount));
  for (const row of nullRows) {
    if (!Number.isInteger(row) || row < 0 || row >= rowCount) {
      throw new EncodingError('BITMAP_ROW_OUT_OF_RANGE',
        `NULL row index ${row} is outside chunk rowCount=${rowCount}`, { field: 'nullBitmap' });
    }
    const byteIndex = row >> 3;
    const bitIndex = row & 7;
    bytes[byteIndex] |= order === BIT_ORDER.MSB ? (0x80 >> bitIndex) : (1 << bitIndex);
  }
  return bytes;
}

// Returns a boolean[] (true = NULL). Padding bits of the final byte are ignored.
export function unpackBitmap(bytes, rowCount, order, { field = 'nullBitmap' } = {}) {
  const required = bitmapByteCount(rowCount);
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new EncodingError('NULL_BITMAP_TYPE', 'NULL bitmap must be a byte array', { field });
  }
  if (bytes.length < required) {
    throw new EncodingError('NULL_BITMAP_TRUNCATED',
      `NULL bitmap needs ${required} byte(s) for ${rowCount} rows but only ${bytes.length} available`,
      { field, offset: bytes.length });
  }
  const flags = new Array(rowCount);
  for (let row = 0; row < rowCount; row += 1) {
    const byte = bytes[row >> 3];
    const bit = row & 7;
    flags[row] = order === BIT_ORDER.MSB
      ? ((byte >> (7 - bit)) & 1) === 1
      : ((byte >> bit) & 1) === 1;
  }
  return flags;
}

export function nullRowsFromFlags(flags) {
  const rows = [];
  for (let row = 0; row < flags.length; row += 1) {
    if (flags[row]) rows.push(row);
  }
  return rows;
}

export function sameNullSet(a, b) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (Boolean(a[index]) !== Boolean(b[index])) return false;
  }
  return true;
}
