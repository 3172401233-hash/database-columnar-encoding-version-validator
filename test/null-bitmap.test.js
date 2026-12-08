import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogTable } from '../src/fixture.js';
import { decodeForQueryLayer, decodePhysical, inspectChunk } from '../src/decoder.js';
import { decodeChunk, createChunkFromStream } from '../src/chunk-format.js';
import { ByteWriter } from '../src/binary.js';
import { writeHeader, writeDictionarySection } from '../src/codec-shared.js';
import { migrateColumn } from '../src/migration.js';

describe('NULL bitmap layout compatibility', () => {
  const table = buildCatalogTable();
  const status = table.columns.find((column) => column.id === 'status');
  const statusB = status.chunks.find((chunk) => chunk.id === 'status-b');

  test('legacy MSB bitmap decodes correctly under v1 with NULL at local row 1', () => {
    const physical = decodePhysical(statusB, 'status');
    assert.equal(physical.markerVersion, 1);
    assert.deepEqual(physical.nullFlags.map((flag, i) => (flag ? i : -1)).filter((i) => i >= 0), [1]);
    assert.equal(physical.rows[1], null);
    assert.equal(physical.rows[6], 'new');
    assert.equal(physical.rows[0], 'open');
  });

  test('the same bytes interpreted as v2 silently move the NULL to local row 6 and shift values', () => {
    const queryView = decodeForQueryLayer(status, statusB);
    assert.equal(queryView.markerVersion, 1, 'chunk header still marks legacy layout');
    assert.deepEqual(
      queryView.nullFlags.map((flag, i) => (flag ? i : -1)).filter((i) => i >= 0),
      [6],
    );
    // Compact symbol stream is re-interleaved against the wrong bitmap.
    assert.equal(queryView.rows[6], null);
    assert.equal(queryView.rows[1], 'new');
    assert.notEqual(queryView.rows[1], null);
  });

  test('inspectChunk reports the bitmap field with both NULL sets and first divergence row', () => {
    const report = inspectChunk(status, statusB);
    const bitmapFinding = report.findings.find((finding) => finding.code === 'NULL_BITMAP_MISINTERPRETED');
    assert.ok(bitmapFinding, 'expected a NULL_BITMAP_MISINTERPRETED finding');
    assert.equal(bitmapFinding.field, 'nullBitmap');
    assert.equal(bitmapFinding.firstDiffRow, 1);
    assert.deepEqual(bitmapFinding.queryNullRows, [6]);
    assert.deepEqual(bitmapFinding.physicalNullRows, [1]);
    assert.equal(report.queryView.ok, true);
    assert.equal(report.physicalView.ok, true);
    assert.equal(report.queryView.decodableRange.endRow, 14);
    assert.equal(report.physicalView.decodableRange.endRow, 14);
  });

  test('migration to v2 rewrites the bitmap LSB-first and preserves exact NULL positions', () => {
    const freshTable = buildCatalogTable();
    const freshStatus = freshTable.columns.find((column) => column.id === 'status');
    const before = decodePhysical(freshStatus.chunks[1], 'status').rows;

    migrateColumn(freshTable, 'status', 2);

    const migratedB = freshStatus.chunks[1];
    const decoded = decodeChunk(migratedB, { version: 2, columnId: 'status' });
    assert.equal(decoded.markerVersion, 2);
    assert.deepEqual(decoded.nullFlags.map((flag, i) => (flag ? i : -1)).filter((i) => i >= 0), [1]);
    assert.deepEqual(decoded.rows, before);
    assert.equal(decoded.rows[1], null);
  });

  test('truncated bitmap bytes fail with field nullBitmap and a decodable prefix of zero rows', () => {
    // Hand-craft a v2 stream whose bitmap section has only 1 of the 3 required bytes.
    const writer = new ByteWriter();
    writeHeader(writer, { layoutVersion: 2, encoding: 'dictionary', hasBitmap: true, rowCount: 20 });
    writeDictionarySection(writer, ['a', 'b']);
    writer.u8(0x80); // partial LSB bitmap (need ceil(20/8)=3 bytes)
    const chunk = createChunkFromStream({
      id: 'bitmap-truncated', rowCount: 20, encoding: 'dictionary',
      stream: writer.toBuffer(), compression: 'none',
    });
    assert.throws(
      () => decodeChunk(chunk, { version: 2, columnId: 'bitmap-col' }),
      (error) => error.code === 'TRUNCATED_STREAM' && error.field === 'nullBitmap',
    );
  });
});
