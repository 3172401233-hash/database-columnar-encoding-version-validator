import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BIT_ORDER,
  bitmapByteCount,
  packBitmap,
  unpackBitmap,
  nullRowsFromFlags,
  sameNullSet,
} from '../src/bitmap.js';
import { EncodingError } from '../src/errors.js';

describe('NULL bitmap codecs', () => {
  test('packs and unpacks MSB-first legacy bit order across byte boundaries', () => {
    const rowCount = 20;
    const nullRows = [0, 3, 7, 8, 10, 15, 16, 19];
    const bytes = packBitmap(rowCount, nullRows, BIT_ORDER.MSB);
    assert.equal(bytes.length, bitmapByteCount(rowCount));
    // Byte 0 rows {0,3,7}: 0x80 | (0x80>>3=0x10) | (0x80>>7=0x01) = 0x91.
    assert.equal(bytes[0], 0x91);
    // Byte 1 rows {8,10,15}: 0x80 | (0x80>>2=0x20) | 0x01 = 0xA1.
    assert.equal(bytes[1], 0xA1);
    // Byte 2 rows {16,19}: 0x80 | (0x80>>3=0x10) = 0x90.
    assert.equal(bytes[2], 0x90);
    const flags = unpackBitmap(bytes, rowCount, BIT_ORDER.MSB);
    assert.deepEqual(nullRowsFromFlags(flags), nullRows);
  });

  test('packs and unpacks LSB-first new bit order', () => {
    const rowCount = 16;
    const nullRows = [0, 1, 6, 7, 8, 15];
    const bytes = packBitmap(rowCount, nullRows, BIT_ORDER.LSB);
    assert.equal(bytes[0], 0x01 | 0x02 | 0x40 | 0x80);
    assert.equal(bytes[1], 0x01 | 0x80);
    assert.deepEqual(nullRowsFromFlags(unpackBitmap(bytes, rowCount, BIT_ORDER.LSB)), nullRows);
  });

  test('MSB vs LSB interpretation of the same bytes moves NULL rows (the misread defect)', () => {
    // Legacy v1 bitmap with a single NULL at local row 1 -> byte 0x40.
    const legacyBytes = Buffer.from([0x40, 0x00]);
    const msbFlags = unpackBitmap(legacyBytes, 14, BIT_ORDER.MSB);
    const lsbFlags = unpackBitmap(legacyBytes, 14, BIT_ORDER.LSB);
    assert.deepEqual(nullRowsFromFlags(msbFlags), [1]);
    assert.deepEqual(nullRowsFromFlags(lsbFlags), [6]);
    assert.equal(sameNullSet(msbFlags, lsbFlags), false);
  });

  test('ignores trailing padding bits in the final byte', () => {
    // rowCount=3: all three real bits set plus garbage in the padding bits.
    const bytes = Buffer.from([0xff]);
    const flags = unpackBitmap(bytes, 3, BIT_ORDER.MSB);
    assert.deepEqual(nullRowsFromFlags(flags), [0, 1, 2]);
    const lsb = unpackBitmap(Buffer.from([0xff]), 3, BIT_ORDER.LSB);
    assert.deepEqual(nullRowsFromFlags(lsb), [0, 1, 2]);
  });

  test('rejects truncated bitmaps with the nullBitmap field', () => {
    assert.throws(
      () => unpackBitmap(Buffer.from([0x80]), 20, BIT_ORDER.LSB),
      (error) => error instanceof EncodingError &&
        error.code === 'NULL_BITMAP_TRUNCATED' &&
        error.field === 'nullBitmap',
    );
  });

  test('rejects NULL row indices outside the chunk row count', () => {
    assert.throws(
      () => packBitmap(4, [4], BIT_ORDER.LSB),
      (error) => error.code === 'BITMAP_ROW_OUT_OF_RANGE' && error.field === 'nullBitmap',
    );
  });
});
