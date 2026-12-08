import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshotFile, loadSnapshotDocument, serializeTable } from '../src/snapshot.js';
import { validateTable } from '../src/validator.js';
import { runQuery } from '../src/query.js';
import { buildCatalogTable } from '../src/fixture.js';

const here = dirname(fileURLToPath(import.meta.url));
const snapshotPath = resolve(here, '../fixtures/catalog.snapshot.json');

describe('JSON snapshot consumption', () => {
  test('loads the committed catalog snapshot with base64 compressed blocks', async () => {
    const table = await loadSnapshotFile(snapshotPath);
    assert.equal(table.name, 'catalog');
    assert.equal(table.rowCount, 30);
    assert.equal(table.columns.length, 3);

    const status = table.columns.find((column) => column.id === 'status');
    assert.equal(status.encodingVersion, 2);
    assert.equal(status.chunks.length, 2);
    for (const chunk of status.chunks) {
      assert.ok(chunk.blocks.length >= 1);
      assert.ok(Buffer.isBuffer(chunk.blocks[0].data));
      assert.ok(chunk.blocks[0].data.length > 0);
    }

    const report = validateTable(table);
    assert.equal(report.ok, false);
    const chunkA = report.columns
      .find((column) => column.id === 'status').chunks
      .find((chunk) => chunk.chunkId === 'status-a');
    assert.equal(chunkA.queryView.error.code, 'DICTIONARY_ID_OUT_OF_RANGE');
    assert.equal(chunkA.queryView.error.field, 'dictionary.ids[2]');

    const query = runQuery(table, { columns: ['status'] });
    assert.equal(query.errors.length, 1);
    assert.equal(query.errors[0].chunkId, 'status-a');
  });

  test('serialize -> load round-trips block bytes and metadata', () => {
    const table = buildCatalogTable();
    const document = serializeTable(table);
    assert.equal(document.format, 'columnar-encoding-validator-snapshot');
    const restored = loadSnapshotDocument(JSON.stringify(document));

    const originalStatusA = table.columns.find((c) => c.id === 'status').chunks[0];
    const restoredStatusA = restored.columns.find((c) => c.id === 'status').chunks[0];
    assert.equal(restoredStatusA.blocks.length, originalStatusA.blocks.length);
    originalStatusA.blocks.forEach((block, index) => {
      assert.deepEqual(
        Buffer.from(restoredStatusA.blocks[index].data),
        Buffer.from(block.data),
      );
    });
    assert.equal(restored.columns[1].encodingVersion, 2);
  });

  test('rejects documents without a columns array', () => {
    assert.throws(() => loadSnapshotDocument({ name: 'bad' }), /columns array/);
  });
});
