import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createChunk, decodeChunk } from '../src/chunk-format.js';
import { decodePhysical } from '../src/decoder.js';
import { migrateColumn } from '../src/migration.js';
import { canonicalDictionary } from '../src/codec-shared.js';
import { buildCatalogTable } from '../src/fixture.js';

const SHUFFLED_DICTIONARY = ['pending', 'shipped', 'cancelled', 'delivered'];
const SHUFFLED_ROWS = [
  'shipped', 'pending', 'delivered', 'cancelled', 'shipped', null, 'pending',
];

function buildReorderTable() {
  const legacyChunk = createChunk({
    id: 'orders-shuffled',
    range: { start: 0, end: 7 },
    encoding: 'dictionary',
    rows: SHUFFLED_ROWS,
    version: 1,
    dictionary: SHUFFLED_DICTIONARY,
    compression: 'deflate',
  });
  const untouchedChunk = createChunk({
    id: 'other-v2',
    encoding: 'dictionary',
    rows: ['alpha', 'beta', 'alpha', null],
    version: 2,
    compression: 'deflate',
  });
  return {
    name: 'reorder-demo',
    rowCount: 7,
    columns: [
      { id: 'orders', name: 'orders', dataType: 'string', encodingVersion: 1, chunks: [legacyChunk] },
      { id: 'other', name: 'other', dataType: 'string', encodingVersion: 2, chunks: [untouchedChunk] },
    ],
  };
}

describe('dictionary reordering across encoding migration', () => {
  test('canonical dictionary sorts and deduplicates for v2, keeps insertion order for v1', () => {
    assert.deepEqual(
      canonicalDictionary(['b', 'a', 'b', 'c', 'a'], 2),
      ['a', 'b', 'c'],
    );
    assert.deepEqual(
      canonicalDictionary(['b', 'a', 'b', 'c', 'a'], 1),
      ['b', 'a', 'c'],
    );
  });

  test('legacy v1 chunk resolves IDs against its physical insertion-order dictionary', () => {
    const table = buildReorderTable();
    const column = table.columns[0];
    const decoded = decodePhysical(column.chunks[0], column.id);
    assert.equal(decoded.markerVersion, 1);
    assert.deepEqual(decoded.dictionary, SHUFFLED_DICTIONARY);
    assert.deepEqual(decoded.rows, SHUFFLED_ROWS);
    // Legacy IDs follow the shuffled physical order: shipped=1, pending=0, ...
    assert.deepEqual(decoded.symbols, [1, 0, 3, 2, 1, 0]);
  });

  test('migration to v2 reorders the dictionary and remaps every ID without changing visible values', () => {
    const table = buildReorderTable();
    const column = table.columns[0];
    const truth = decodePhysical(column.chunks[0], column.id).rows;
    const otherBytesBefore = Buffer.from(table.columns[1].chunks[0].blocks[0].data).toString('hex');

    const events = [];
    const { entry } = migrateColumn(table, 'orders', 2, { events });

    assert.equal(column.encodingVersion, 2);
    assert.equal(entry.status, 'committed');
    assert.ok(events.some((event) => event.type === 'migration:committed'));

    const migratedChunk = column.chunks[0];
    assert.equal(migratedChunk.id, 'orders-shuffled');
    const decoded = decodeChunk(migratedChunk, { version: 2, columnId: 'orders' });
    assert.equal(decoded.markerVersion, 2);
    // New dictionary is canonical UTF-8 sorted and deduplicated.
    assert.deepEqual(decoded.dictionary, ['cancelled', 'delivered', 'pending', 'shipped']);
    // IDs are remapped to canonical positions: shipped=3, pending=2, delivered=1, cancelled=0.
    assert.deepEqual(decoded.symbols, [3, 2, 1, 0, 3, 2]);
    // Visible values (including the NULL at row 5) are identical.
    assert.deepEqual(decoded.rows, truth);
    assert.deepEqual(decoded.rows, SHUFFLED_ROWS);

    // Per-column atomic switch must not touch the already-v2 sibling column.
    assert.equal(table.columns[1].encodingVersion, 2);
    const otherBytesAfter = Buffer.from(table.columns[1].chunks[0].blocks[0].data).toString('hex');
    assert.equal(otherBytesAfter, otherBytesBefore);
  });

  test('migration of the catalog status column canonicalises the 200-entry dictionary', () => {
    const table = buildCatalogTable();
    const status = table.columns.find((column) => column.id === 'status');
    const truthA = decodePhysical(status.chunks[0], 'status').rows;

    migrateColumn(table, 'status', 2);

    const chunkA = status.chunks[0];
    const decoded = decodeChunk(chunkA, { version: 2, columnId: 'status' });
    assert.equal(decoded.markerVersion, 2);
    // The 16 rows reference 8 distinct dictionary values (IDs 0..5, 7, 199).
    assert.equal(decoded.dictionary.length, 8);
    assert.deepEqual(decoded.rows, truthA);
    // Canonical order is UTF-8 byte order; every dictionary entry is unique and sorted.
    const sorted = [...decoded.dictionary].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    assert.deepEqual(decoded.dictionary, sorted);
  });
});
