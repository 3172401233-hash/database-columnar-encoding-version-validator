import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createChunk } from '../src/chunk-format.js';
import { migrateColumn, rollbackMigration } from '../src/migration.js';
import { decodePhysical } from '../src/decoder.js';
import { MigrationError } from '../src/errors.js';

const base64Blocks = (chunks) => chunks.map((chunk) =>
  chunk.blocks.map((block) => Buffer.from(block.data).toString('base64')));

function buildFailureTable() {
  const good = createChunk({
    id: 'legacy-good', range: { start: 0, end: 4 }, encoding: 'dictionary',
    rows: ['a', 'b', null, 'a'], version: 1, dictionary: ['a', 'b'], compression: 'deflate',
  });
  // Declared deflate but payload is garbage -> block decompression must fail.
  const bad = {
    id: 'legacy-bad', range: { start: 4, end: 8 }, rowCount: 4, encoding: 'dictionary',
    compression: 'deflate',
    blocks: [{ compression: 'deflate', data: Buffer.from([0x78, 0x9c, 0xde, 0xad, 0xbe, 0xef]) }],
  };
  const keep = createChunk({
    id: 'keep-v2', encoding: 'dictionary', rows: ['x', 'y'], version: 2, compression: 'deflate',
  });
  return {
    name: 'rollback-demo',
    rowCount: 8,
    columns: [
      { id: 'legacy', name: 'legacy', dataType: 'string', encodingVersion: 1, chunks: [good, bad] },
      { id: 'keep', name: 'keep', dataType: 'string', encodingVersion: 2, chunks: [keep] },
    ],
  };
}

function buildCleanLegacyTable() {
  const chunk0 = createChunk({
    id: 'clean-0', range: { start: 0, end: 4 }, encoding: 'dictionary',
    rows: ['east', 'west', null, 'east'], version: 1,
    dictionary: ['east', 'west'], compression: 'deflate', blockCount: 2,
  });
  const chunk1 = createChunk({
    id: 'clean-1', range: { start: 4, end: 6 }, encoding: 'rle',
    rows: ['north', 'north'], version: 1,
    dictionary: ['east', 'west', 'north'], compression: 'deflate',
  });
  return {
    name: 'clean-legacy',
    rowCount: 6,
    columns: [
      { id: 'clean', name: 'clean', dataType: 'string', encodingVersion: 1, chunks: [chunk0, chunk1] },
    ],
  };
}

describe('atomic per-column migration and rollback', () => {
  test('a failing chunk rolls the whole column back and names chunk + block field', () => {
    const table = buildFailureTable();
    const column = table.columns[0];
    const goodBytesBefore = base64Blocks([column.chunks[0]]);
    const badBytesBefore = base64Blocks([column.chunks[1]]);
    const siblingVersion = table.columns[1].encodingVersion;
    const events = [];

    assert.throws(
      () => migrateColumn(table, 'legacy', 2, { events }),
      (error) => {
        assert.ok(error instanceof MigrationError);
        assert.equal(error.columnId, 'legacy');
        assert.equal(error.fromVersion, 1);
        assert.equal(error.toVersion, 2);
        assert.equal(error.failures.length, 1);
        const failure = error.failures[0];
        assert.equal(failure.chunkId, 'legacy-bad');
        assert.equal(failure.code, 'BLOCK_DECOMPRESS_FAILED');
        assert.match(failure.field, /^blocks\[\d+\]\.data$/);
        return true;
      },
    );

    // Metadata version and every block byte are untouched after the failed switch.
    assert.equal(column.encodingVersion, 1);
    assert.deepEqual(base64Blocks([column.chunks[0]]), goodBytesBefore);
    assert.deepEqual(base64Blocks([column.chunks[1]]), badBytesBefore);
    // Sibling column is unaffected by the per-column switch.
    assert.equal(table.columns[1].encodingVersion, siblingVersion);
    assert.equal(table.columns[1].chunks[0].id, 'keep-v2');

    assert.ok(events.some((event) => event.type === 'migration:rollback'));
    assert.ok(events.some((event) => event.type === 'migration:chunk-failed'));
    assert.ok(!events.some((event) => event.type === 'migration:committed'));
    assert.equal(table.migrationJournal.at(-1).status, 'failed');
  });

  test('successful v1->v2 migration can be explicitly rolled back to the exact old bytes', () => {
    const table = buildCleanLegacyTable();
    const column = table.columns[0];
    const truthBefore = column.chunks.map((chunk) => decodePhysical(chunk, column.id).rows);
    const bytesBefore = base64Blocks(column.chunks);
    const events = [];

    const migrated = migrateColumn(table, 'clean', 2, { events });
    assert.equal(migrated.entry.status, 'committed');
    assert.equal(column.encodingVersion, 2);
    assert.deepEqual(
      column.chunks.map((chunk) => decodePhysical(chunk, column.id).markerVersion),
      [2, 2],
    );
    assert.deepEqual(
      column.chunks.map((chunk) => decodePhysical(chunk, column.id).rows),
      truthBefore,
    );

    const rolledBack = rollbackMigration(table, 'clean', { events });
    assert.equal(rolledBack.rolledBack, true);
    assert.equal(column.encodingVersion, 1);
    assert.deepEqual(base64Blocks(column.chunks), bytesBefore);
    assert.deepEqual(
      column.chunks.map((chunk) => decodePhysical(chunk, column.id).rows),
      truthBefore,
    );
    assert.ok(events.some((event) => event.type === 'migration:rolled-back'));

    // The committed snapshot is consumed; a second rollback has nothing to restore.
    assert.throws(
      () => rollbackMigration(table, 'clean'),
      (error) => error instanceof MigrationError && /No committed migration/.test(error.message),
    );
  });

  test('migration rejects unknown columns and unsupported target versions without mutating', () => {
    const table = buildCleanLegacyTable();
    assert.throws(
      () => migrateColumn(table, 'does-not-exist', 2),
      (error) => error instanceof MigrationError && error.columnId === 'does-not-exist',
    );
    assert.throws(
      () => migrateColumn(table, 'clean', 9),
      (error) => error instanceof MigrationError && error.toVersion === 9,
    );
    assert.equal(table.columns[0].encodingVersion, 1);
    assert.throws(
      () => rollbackMigration(table, 'missing'),
      (error) => error instanceof MigrationError,
    );
  });
});
