import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogTable } from '../src/fixture.js';
import { validateTable } from '../src/validator.js';
import { runQuery, consumeQueryEvents, analyzeEventLog } from '../src/query.js';
import { migrateColumn } from '../src/migration.js';
import { decodePhysical } from '../src/decoder.js';
import { QueryExecutionError } from '../src/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const sampleEventsPath = resolve(here, '../fixtures/query-events.sample.json');

describe('validation report and query events', () => {
  test('validateTable localises the dictionary-ID and bitmap defects to chunk + field', () => {
    const report = validateTable(buildCatalogTable());
    assert.equal(report.ok, false);
    assert.equal(report.summary.mismatchedChunks, 2);
    assert.equal(report.summary.failedQueryChunks, 1);

    const status = report.columns.find((column) => column.id === 'status');
    const chunkA = status.chunks.find((chunk) => chunk.chunkId === 'status-a');
    assert.equal(chunkA.declaredVersion, 2);
    assert.equal(chunkA.physicalVersion, 1);
    assert.equal(chunkA.versionMismatch, true);
    assert.equal(chunkA.queryView.ok, false);
    assert.equal(chunkA.queryView.error.code, 'DICTIONARY_ID_OUT_OF_RANGE');
    assert.equal(chunkA.queryView.error.field, 'dictionary.ids[2]');
    assert.equal(chunkA.queryView.error.chunkId, 'status-a');
    assert.deepEqual(chunkA.queryView.decodableRange, { startRow: 0, endRow: 2 });
    assert.deepEqual(chunkA.queryView.visibleValues, ['status-0', 'status-5']);
    assert.equal(chunkA.physicalView.ok, true);
    assert.equal(chunkA.physicalView.visibleValues[2], 'status-199');

    const chunkB = status.chunks.find((chunk) => chunk.chunkId === 'status-b');
    assert.equal(chunkB.queryView.ok, true);
    assert.equal(chunkB.physicalView.ok, true);
    const bitmapFinding = chunkB.findings.find((finding) => finding.code === 'NULL_BITMAP_MISINTERPRETED');
    assert.ok(bitmapFinding);
    assert.equal(bitmapFinding.field, 'nullBitmap');
    assert.deepEqual(bitmapFinding.queryNullRows, [6]);
    assert.deepEqual(bitmapFinding.physicalNullRows, [1]);

    // Consistent columns report no errors.
    assert.equal(report.columns.find((c) => c.id === 'region').ok, true);
    assert.equal(report.columns.find((c) => c.id === 'tier').ok, true);

    // Flattened findings carry the exact chunk id and field for the failure query.
    assert.ok(report.findings.some((f) =>
      f.chunkId === 'status-a' && f.field === 'dictionary.ids[2]' && f.code === 'DICTIONARY_ID_OUT_OF_RANGE'));
    assert.ok(report.findings.some((f) =>
      f.chunkId === 'status-b' && f.code === 'NULL_BITMAP_MISINTERPRETED'));
  });

  test('runQuery emits chunk events and the consumer reduces failures with ranges', () => {
    const table = buildCatalogTable();
    const result = runQuery(table, { columns: ['status'] });

    assert.equal(result.degraded, true);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].columnId, 'status');
    assert.equal(result.errors[0].chunkId, 'status-a');
    assert.equal(result.errors[0].field, 'dictionary.ids[2]');

    const consumed = consumeQueryEvents(result.events);
    assert.equal(consumed.started, true);
    assert.equal(consumed.completed, true);
    assert.equal(consumed.counts.chunkScan, 2);
    assert.equal(consumed.counts.chunkDecoded, 1);
    assert.equal(consumed.counts.chunkError, 1);
    assert.equal(consumed.failures[0].field, 'dictionary.ids[2]');
    const stateA = consumed.chunks.find((chunk) => chunk.chunkId === 'status-a');
    assert.equal(stateA.error.code, 'DICTIONARY_ID_OUT_OF_RANGE');
    assert.deepEqual(stateA.decodableRange, { startRow: 0, endRow: 2 });
    const stateB = consumed.chunks.find((chunk) => chunk.chunkId === 'status-b');
    assert.equal(stateB.decoded, true);
    assert.deepEqual(stateB.decodableRange, { startRow: 16, endRow: 30 });
  });

  test('strict query throws an error that names the failed chunk and field', () => {
    assert.throws(
      () => runQuery(buildCatalogTable(), { columns: ['status'] }, { strict: true }),
      (error) => {
        assert.ok(error instanceof QueryExecutionError);
        assert.equal(error.errors[0].chunkId, 'status-a');
        assert.equal(error.errors[0].field, 'dictionary.ids[2]');
        assert.match(error.message, /status-a/);
        assert.match(error.message, /dictionary\.ids\[2\]/);
        return true;
      },
    );
  });

  test('metadata-aware query over the healthy region column aligns chunk ranges and NULLs', () => {
    const result = runQuery(buildCatalogTable(), { columns: ['region'] });
    assert.equal(result.errors.length, 0);
    const values = new Map(result.rows.map((row) => [row.__row, row.region]));
    assert.equal(values.size, 30);
    assert.equal(values.get(0), null);
    assert.equal(values.get(7), null);
    assert.equal(values.get(8), null);
    assert.equal(values.get(20), null);
    assert.equal(values.get(29), null);
    assert.equal(values.get(16), 'east');
    assert.equal(values.get(21), 'west');
    assert.equal(values.get(25), 'north');

    const nullOnly = runQuery(buildCatalogTable(), {
      columns: ['region'], where: { column: 'region', op: 'isNull' },
    });
    assert.deepEqual(nullOnly.rows.map((row) => row.__row), [0, 7, 8, 20, 29]);

    const west = runQuery(buildCatalogTable(), {
      columns: ['region'], where: { column: 'region', op: 'eq', value: 'west' },
    });
    assert.equal(west.rows.length, 8);
  });

  test('analyzeEventLog joins a recorded external event log with metadata and physical bytes', async () => {
    const document = JSON.parse(await readFile(sampleEventsPath, 'utf8'));
    const analysis = analyzeEventLog(buildCatalogTable(), document.events);

    assert.equal(analysis.consumed.counts.chunkScan, 6);
    assert.equal(analysis.consumed.counts.chunkError, 1);
    assert.equal(analysis.ok, false);

    const chunkA = analysis.assessments.find((item) => item.chunkId === 'status-a');
    assert.equal(chunkA.declaredVersion, 2);
    assert.equal(chunkA.physicalVersion, 1);
    assert.equal(chunkA.mismatch, true);
    assert.equal(chunkA.eventStatus, 'error');
    assert.equal(chunkA.error.field, 'dictionary.ids[2]');

    const chunkB = analysis.assessments.find((item) => item.chunkId === 'status-b');
    assert.equal(chunkB.mismatch, true);
    assert.equal(chunkB.eventStatus, 'decoded');
    assert.deepEqual(chunkB.decodableRange, { startRow: 16, endRow: 30 });

    assert.ok(analysis.findings.some((f) =>
      f.chunkId === 'status-b' && f.code === 'ENCODING_VERSION_MISMATCH' &&
      f.field === 'metadata.encodingVersion'));
  });

  test('analyzeEventLog reports events for unknown chunks instead of crashing', () => {
    const events = [
      { type: 'query:start', queryId: 'q-ghost' },
      { type: 'chunk:scan', columnId: 'status', chunkId: 'ghost-chunk' },
      { type: 'query:complete', queryId: 'q-ghost' },
    ];
    const analysis = analyzeEventLog(buildCatalogTable(), events);
    assert.ok(analysis.findings.some((f) => f.code === 'UNKNOWN_CHUNK' && f.chunkId === 'ghost-chunk'));
  });

  test('atomic migration repairs the status column and the query layer then sees true values', () => {
    const table = buildCatalogTable();
    const status = table.columns.find((column) => column.id === 'status');
    const truth = status.chunks.map((chunk) => decodePhysical(chunk, 'status').rows);

    migrateColumn(table, 'status', 2);

    const report = validateTable(table);
    assert.equal(report.ok, true);
    assert.equal(report.summary.errors, 0);

    const query = runQuery(table, { columns: ['status'] });
    assert.equal(query.errors.length, 0);
    const values = query.rows.map((row) => row.status);
    assert.deepEqual(values, [...truth[0], ...truth[1]]);
    const byRow = new Map(query.rows.map((row) => [row.__row, row.status]));
    assert.equal(byRow.get(2), 'status-199');
    assert.equal(byRow.get(17), null);  // status-b local row 1 NULL preserved
    assert.equal(byRow.get(22), 'new'); // status-b local row 6 value restored to its row
  });

  test('consumeQueryEvents tolerates an empty log', () => {
    const consumed = consumeQueryEvents([]);
    assert.equal(consumed.started, false);
    assert.equal(consumed.completed, false);
    assert.deepEqual(consumed.chunks, []);
    assert.deepEqual(consumed.failures, []);
  });
});
