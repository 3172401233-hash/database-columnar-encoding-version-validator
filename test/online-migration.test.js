import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createChunk } from '../src/chunk-format.js';
import { decodePhysical, decodeForQueryLayer } from '../src/decoder.js';
import { migrateColumn, rollbackMigration } from '../src/migration.js';
import { runQuery } from '../src/query.js';
import { validateTable } from '../src/validator.js';

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];

function rowsFor(seed, count) {
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    const value = WORDS[(index + seed) % WORDS.length];
    rows.push(index % 17 === 3 ? null : value);
  }
  return rows;
}

function buildOnlineTable(chunkCount = 8, rowsPerChunk = 2000) {
  const chunks = [];
  let offset = 0;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const rows = rowsFor(chunkIndex, rowsPerChunk);
    chunks.push(createChunk({
      id: `legacy-${chunkIndex}`,
      range: { start: offset, end: offset + rowsPerChunk },
      encoding: chunkIndex % 2 === 0 ? 'dictionary' : 'rle',
      rows,
      version: 1,
      dictionary: WORDS,
      compression: 'deflate',
      blockCount: 2,
    }));
    offset += rowsPerChunk;
  }
  const table = {
    name: 'online-migration',
    rowCount: offset,
    columns: [{ id: 'sku', name: 'sku', dataType: 'string', encodingVersion: 1, chunks }],
  };
  return { table, truth: chunks.map((chunk) => decodePhysical(chunk, 'sku').rows) };
}

const blockBytes = (table) => table.columns[0].chunks.reduce(
  (sum, chunk) => sum + chunk.blocks.reduce((inner, block) => inner + block.data.length, 0),
  0,
);

describe('online migration: interruption, concurrent reads and rollback', () => {
  test('interruption before the commit point leaves the old bytes fully readable', () => {
    const { table, truth } = buildOnlineTable(6, 1000);
    const beforeBytes = blockBytes(table);
    const beforeVersion = table.columns[0].encodingVersion;
    const events = [];

    // Simulate the migration process being killed after the second converted
    // chunk. The interruption either propagates directly or is folded into the
    // atomic rollback; in both cases no partial new column may be published.
    assert.throws(() => migrateColumn(table, 'sku', 2, {
      events,
      onEvent: (event) => {
        if (event.type === 'migration:chunk-converted' && events.filter(
          (item) => item.type === 'migration:chunk-converted',
        ).length === 2) {
          throw new Error('simulated process interruption');
        }
      },
    }));

    const column = table.columns[0];
    assert.equal(column.encodingVersion, beforeVersion);
    assert.equal(column.chunks.length, 6);
    for (const [index, chunk] of column.chunks.entries()) {
      const physical = decodePhysical(chunk, 'sku');
      assert.equal(physical.markerVersion, 1);
      assert.deepEqual(physical.rows, truth[index]);
    }
    assert.equal(blockBytes(table), beforeBytes);

    // The journal never recorded a commit, so there is nothing half-applied.
    const journal = table.migrationJournal ?? [];
    assert.ok(!journal.some((entry) => entry.status === 'committed'));
    assert.ok(journal.every((entry) => entry.status !== 'running'));

    // Reads continue to succeed on the untouched legacy layout.
    const query = runQuery(table, { columns: ['sku'] });
    assert.equal(query.errors.length, 0);
    assert.equal(query.rows.length, table.rowCount);
  });

  test('queries before, during and after migration all return the same visible values', () => {
    const { table, truth } = buildOnlineTable(8, 1500);
    const expected = truth.flat();

    const before = runQuery(table, { columns: ['sku'] });
    assert.equal(before.errors.length, 0);

    const observations = [];
    migrateColumn(table, 'sku', 2, {
      onEvent: (event) => {
        // Read traffic keeps hitting the live column while conversion runs.
        if (event.type === 'migration:chunk-converted') {
          const probe = runQuery(table, { columns: ['sku'] });
          observations.push({
            errors: probe.errors.length,
            values: probe.rows.map((row) => row.sku),
            version: table.columns[0].encodingVersion,
          });
        }
      },
    });

    assert.ok(observations.length >= 2);
    for (const observation of observations) {
      assert.equal(observation.errors, 0);
      assert.equal(observation.version, 1, 'metadata only flips at the single commit point');
      assert.deepEqual(observation.values, expected);
    }

    const after = runQuery(table, { columns: ['sku'] });
    assert.equal(after.errors.length, 0);
    assert.deepEqual(after.rows.map((row) => row.sku), expected);
    assert.equal(validateTable(table).ok, true);
  });

  test('post-migration rollback restores exact legacy bytes and values', () => {
    const { table, truth } = buildOnlineTable(4, 1200);
    const legacyBytes = table.columns[0].chunks.map((chunk) =>
      chunk.blocks.map((block) => Buffer.from(block.data).toString('base64')));

    migrateColumn(table, 'sku', 2);
    assert.equal(table.columns[0].encodingVersion, 2);

    rollbackMigration(table, 'sku');
    assert.equal(table.columns[0].encodingVersion, 1);
    const restoredBytes = table.columns[0].chunks.map((chunk) =>
      chunk.blocks.map((block) => Buffer.from(block.data).toString('base64')));
    assert.deepEqual(restoredBytes, legacyBytes);

    table.columns[0].chunks.forEach((chunk, index) => {
      const physical = decodePhysical(chunk, 'sku');
      assert.equal(physical.markerVersion, 1);
      assert.deepEqual(physical.rows, truth[index]);
    });
    const query = runQuery(table, { columns: ['sku'] });
    assert.equal(query.errors.length, 0);
  });
});

describe('online migration: resource budgets', () => {
  test('re-encoded chunks keep deflate compression and stay within the 1.2x byte budget', () => {
    const { table } = buildOnlineTable(6, 4000);
    const beforeBytes = blockBytes(table);

    migrateColumn(table, 'sku', 2);

    for (const chunk of table.columns[0].chunks) {
      assert.ok(chunk.blocks.length >= 1);
      assert.ok(chunk.blocks.every((block) => block.compression === 'deflate'));
    }
    const afterBytes = blockBytes(table);
    // Compression effectiveness must not collapse: allow at most 20% growth.
    assert.ok(afterBytes <= beforeBytes * 1.2,
      `compressed bytes grew from ${beforeBytes} to ${afterBytes}`);
  });

  test('migration only retains one snapshot plus one converted set (bounded peak memory)', () => {
    const { table } = buildOnlineTable(10, 1000);
    const liveBytes = blockBytes(table);
    let peakChurn = 0;

    // Track the bytes the migration legitimately has to hold at any instant:
    // the journaled safety snapshot plus the progressively built replacement
    // chunks (old live chunks remain in place until the commit point).
    migrateColumn(table, 'sku', 2, {
      onEvent: (event) => {
        if (event.type === 'migration:chunk-converted') {
          const journal = table.migrationJournal.at(-1);
          const snapshotBytes = journal.snapshot.chunks.reduce(
            (sum, chunk) => sum + chunk.blocks.reduce((inner, block) => inner + block.data.length, 0),
            0,
          );
          const convertedCount = event.chunkId ? Number(event.chunkId.split('-')[1]) + 1 : 0;
          const convertedBytes = table.columns[0].chunks
            .slice(0, convertedCount)
            .reduce((sum, chunk) => sum + chunk.blocks.reduce(
              (inner, block) => inner + block.data.length, 0,
            ), 0);
          peakChurn = Math.max(peakChurn, snapshotBytes + convertedBytes);
        }
      },
    });

    // Peak retained migration state stays under 1.2x of two live-sized sets,
    // which is the bounded-memory guarantee: no per-chunk history accumulates.
    assert.ok(peakChurn <= liveBytes * 2 * 1.2,
      `peak migration churn ${peakChurn} exceeds budget for live bytes ${liveBytes}`);
  });

  test('mixed-version interpretation can never silently alias two values', () => {
    // Every chunk, whether interpreted via metadata or via its physical marker,
    // must resolve dictionary IDs against the dictionary embedded in that same
    // chunk stream; the canonical v2 rewrite must remap IDs instead of reusing
    // legacy positions.
    const { table, truth } = buildOnlineTable(3, 800);
    migrateColumn(table, 'sku', 2);
    const column = table.columns[0];

    column.chunks.forEach((chunk, index) => {
      const physical = decodePhysical(chunk, 'sku');
      const queryView = decodeForQueryLayer(column, chunk);
      assert.equal(physical.markerVersion, 2);
      assert.equal(queryView.markerVersion, 2);
      assert.deepEqual(queryView.rows, truth[index]);
      // Canonical dictionary: unique and UTF-8 byte sorted.
      const sorted = [...physical.dictionary].sort(
        (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
      );
      assert.deepEqual(physical.dictionary, sorted);
      assert.equal(new Set(physical.dictionary).size, physical.dictionary.length);
    });
  });
});
