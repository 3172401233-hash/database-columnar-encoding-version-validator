import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createChunk,
  createChunkFromStream,
  encodePlanStream,
  decodeChunk,
} from '../src/chunk-format.js';
import { decodeBlocks } from '../src/blocks.js';
import { EncodingError } from '../src/errors.js';
import { ByteWriter } from '../src/binary.js';
import { writeHeader, writeDictionarySection } from '../src/codec-shared.js';

describe('RLE and integer-width boundaries', () => {
  test('v2 varint run lengths cover 127/128/16383/16384 boundaries exactly', () => {
    const runs = [
      { length: 1, id: 0 },
      { length: 127, id: 1 },
      { length: 128, id: 0 },
      { length: 16383, id: 1 },
      { length: 16384, id: 0 },
      { length: 1, id: 1 },
    ];
    const total = runs.reduce((sum, run) => sum + run.length, 0);
    assert.equal(total, 33024);
    const plan = {
      encoding: 'rle', rowCount: total, dictionary: ['a', 'b'],
      nullFlags: new Array(total).fill(false), symbols: null, runs,
    };
    const stream = encodePlanStream(plan, 2);
    // LEB128 boundary signatures: 16383 -> ff 7f ; 16384 -> 80 80 01.
    assert.ok(stream.includes(Buffer.from([0xff, 0x7f])));
    assert.ok(stream.includes(Buffer.from([0x80, 0x80, 0x01])));

    const chunk = createChunkFromStream({
      id: 'rle-varint-boundaries', rowCount: total, encoding: 'rle',
      stream, compression: 'none',
    });
    const decoded = decodeChunk(chunk, { version: 2 });
    assert.equal(decoded.rows.length, total);
    assert.equal(decoded.rows[0], 'a');
    assert.equal(decoded.rows[1], 'b');
    assert.equal(decoded.rows[127], 'b');   // last row of the length-127 run
    assert.equal(decoded.rows[128], 'a');   // first row of the length-128 run
    assert.equal(decoded.rows[255], 'a');   // last row of length-128 run
    assert.equal(decoded.rows[256], 'b');   // first row of length-16383 run
    assert.equal(decoded.rows[16638], 'b'); // last row of length-16383 run
    assert.equal(decoded.rows[16639], 'a'); // first row of length-16384 run
    assert.equal(decoded.rows[33022], 'a'); // last row of length-16384 run
    assert.equal(decoded.rows[33023], 'b'); // final length-1 run
  });

  test('v1 RLE uses u16 run lengths with the 255/256 boundary', () => {
    const runs = [{ length: 255, id: 0 }, { length: 256, id: 1 }];
    const total = 511;
    const plan = {
      encoding: 'rle', rowCount: total, dictionary: ['a', 'b'],
      nullFlags: new Array(total).fill(false), symbols: null, runs,
    };
    const stream = encodePlanStream(plan, 1);
    // Header is 11 bytes; dictionary section is 8 bytes (count + two 1-byte entries);
    // runCount at offset 19; run0 length ff 00 at 21; run1 length 00 01 at offset 24.
    assert.equal(stream[19], 0x02); // runCount = 2 (u16 low byte)
    assert.equal(stream[21], 0xff);
    assert.equal(stream[22], 0x00);
    assert.equal(stream[24], 0x00); // 256 low byte
    assert.equal(stream[25], 0x01); // 256 high byte

    const chunk = createChunkFromStream({
      id: 'rle-u16-boundary', rowCount: total, encoding: 'rle',
      stream, compression: 'none',
    });
    const decoded = decodeChunk(chunk, { version: 1 });
    assert.equal(decoded.rows[254], 'a');
    assert.equal(decoded.rows[255], 'b');
    assert.equal(decoded.rows[510], 'b');
  });

  test('v1 dictionary IDs wider than one byte use u16 LE', () => {
    const dictionary = Array.from({ length: 257 }, (_, index) => `d${index}`);
    const rows = ['d0', 'd256', 'd1', 'd255'];
    const chunk = createChunk({
      id: 'dictionary-u16-ids', rows, version: 1, dictionary, compression: 'none',
    });
    const stream = decodeBlocks(chunk.blocks);
    // ID 256 must be encoded as u16 LE 00 01 somewhere in the ID tail.
    assert.ok(stream.includes(Buffer.from([0x00, 0x01])));
    const decoded = decodeChunk(chunk, { version: 1 });
    assert.deepEqual(decoded.rows, rows);
  });

  test('RLE run overrunning the bitmap non-null count fails at the exact run field with a prefix range', () => {
    const plan = {
      encoding: 'rle', rowCount: 12, dictionary: ['a', 'b'],
      nullFlags: new Array(12).fill(false), symbols: null,
      runs: [{ length: 10, id: 0 }, { length: 5, id: 1 }],
    };
    const stream = encodePlanStream(plan, 2);
    const chunk = createChunkFromStream({
      id: 'rle-overrun', rowCount: 12, encoding: 'rle', stream, compression: 'none',
    });
    assert.throws(
      () => decodeChunk(chunk, { version: 2, columnId: 'boundary-column' }),
      (error) => {
        assert.ok(error instanceof EncodingError);
        assert.equal(error.code, 'RLE_RUN_OVERRUN');
        assert.equal(error.columnId, 'boundary-column');
        assert.equal(error.chunkId, 'rle-overrun');
        assert.equal(error.field, 'rle.runs[1].length');
        assert.deepEqual(error.partial.decodableRange, { startRow: 0, endRow: 10 });
        assert.deepEqual(error.partial.visibleValues, Array(10).fill('a'));
        return true;
      },
    );
  });

  test('zero-length RLE run and out-of-range run id are localised to run fields', () => {
    // Craft malformed bytes by hand: the encoder deliberately rejects these,
    // so the decoder must still localise them when reading untrusted chunks.
    const zeroWriter = new ByteWriter();
    writeHeader(zeroWriter, { layoutVersion: 2, encoding: 'rle', hasBitmap: false, rowCount: 4 });
    writeDictionarySection(zeroWriter, ['a']);
    zeroWriter.varint(1); // runCount
    zeroWriter.varint(0); // run[0].length = 0 (invalid)
    zeroWriter.varint(0); // run[0].id
    const zeroChunk = createChunkFromStream({
      id: 'rle-zero', rowCount: 4, encoding: 'rle',
      stream: zeroWriter.toBuffer(), compression: 'none',
    });
    assert.throws(
      () => decodeChunk(zeroChunk, { version: 2 }),
      (error) => error.code === 'RLE_ZERO_LENGTH' && error.field === 'rle.runs[0].length',
    );

    const badIdWriter = new ByteWriter();
    writeHeader(badIdWriter, { layoutVersion: 2, encoding: 'rle', hasBitmap: false, rowCount: 3 });
    writeDictionarySection(badIdWriter, ['a']);
    badIdWriter.varint(1); // runCount
    badIdWriter.varint(3); // run[0].length
    badIdWriter.varint(9); // run[0].id out of range (dictionary size 1)
    const badIdChunk = createChunkFromStream({
      id: 'rle-bad-id', rowCount: 3, encoding: 'rle',
      stream: badIdWriter.toBuffer(), compression: 'none',
    });
    assert.throws(
      () => decodeChunk(badIdChunk, { version: 2 }),
      (error) => error.code === 'DICTIONARY_ID_OUT_OF_RANGE' &&
        error.field === 'rle.runs[0].id',
    );
  });

  test('RLE varint symbols survive a split that cuts inside a varint across compressed blocks', () => {
    const runs = [{ length: 1, id: 0 }, { length: 127, id: 1 }, { length: 128, id: 0 }];
    const total = 256;
    const plan = {
      encoding: 'rle', rowCount: total, dictionary: ['a', 'b'],
      nullFlags: new Array(total).fill(false), symbols: null, runs,
    };
    const stream = encodePlanStream(plan, 2);
    // Offset 25 splits the length-128 varint (80 01 at offsets 24-25) across blocks.
    const chunk = createChunkFromStream({
      id: 'rle-split-blocks', rowCount: total, encoding: 'rle',
      stream, compression: 'deflate', offsets: [25],
    });
    assert.equal(chunk.blocks.length, 2);
    assert.ok(chunk.blocks.every((block) => block.compression === 'deflate'));
    const decoded = decodeChunk(chunk, { version: 2 });
    assert.equal(decoded.rows[127], 'b');
    assert.equal(decoded.rows[128], 'a');
    assert.equal(decoded.rows[255], 'a');
  });
});
