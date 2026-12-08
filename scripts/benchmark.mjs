// Read-only benchmark for the acceptance budgets. It builds a legacy v1 table,
// migrates it to v2 while continuously issuing queries, and reports query
// success rate / P99 latency, the background-compaction (re-encode + deflate)
// throughput ratio and bounded retained migration state. Nothing here writes to
// the repository.
//
// Run: node scripts/benchmark.mjs

import { createChunk, decodeChunk } from '../src/chunk-format.js';
import { decodeBlocks, encodeBlocks } from '../src/blocks.js';
import { decodePhysical } from '../src/decoder.js';
import { migrateColumn } from '../src/migration.js';
import { runQuery } from '../src/query.js';
import { validateTable } from '../src/validator.js';

const CHUNKS = 12;
const ROWS_PER_CHUNK = 5000;
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'];
const REPS = 30;

function buildTable() {
  const chunks = [];
  let offset = 0;
  for (let chunkIndex = 0; chunkIndex < CHUNKS; chunkIndex += 1) {
    const rows = [];
    for (let index = 0; index < ROWS_PER_CHUNK; index += 1) {
      rows.push(index % 19 === 7 ? null : WORDS[(index + chunkIndex) % WORDS.length]);
    }
    chunks.push(createChunk({
      id: `legacy-${chunkIndex}`,
      range: { start: offset, end: offset + ROWS_PER_CHUNK },
      encoding: chunkIndex % 2 === 0 ? 'dictionary' : 'rle',
      rows,
      version: 1,
      dictionary: WORDS,
      compression: 'deflate',
    }));
    offset += ROWS_PER_CHUNK;
  }
  return {
    name: 'benchmark',
    rowCount: offset,
    columns: [{ id: 'sku', name: 'sku', dataType: 'string', encodingVersion: 1, chunks }],
  };
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Background compaction cost for one chunk: decode physical bytes and rebuild
// deflate blocks. Measured on the same chunk payload before and after the
// layout change so the ratio reflects real migration work, not raw zlib speed.
function compactChunk(chunk, columnId) {
  const decoded = decodePhysical(chunk, columnId);
  const stream = decodeBlocks(chunk.blocks);
  encodeBlocks(stream, { compression: 'deflate', blockCount: chunk.blocks.length });
  return decoded.rows.length;
}

function measureCompaction(chunks, columnId) {
  const start = process.hrtime.bigint();
  let rows = 0;
  for (let rep = 0; rep < REPS; rep += 1) {
    for (const chunk of chunks) rows += compactChunk(chunk, columnId);
  }
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  return { rowsPerSec: rows / (elapsedMs / 1000), elapsedMs };
}

const table = buildTable();
const column = table.columns[0];
const beforeChunks = column.chunks.map((chunk) => ({
  ...chunk,
  blocks: chunk.blocks.map((block) => ({ ...block, data: Buffer.from(block.data) })),
}));

// Warm up the JIT before measuring.
for (let index = 0; index < 30; index += 1) runQuery(table, { columns: ['sku'] });

const baselineCompaction = measureCompaction(beforeChunks, 'sku');

const latencies = [];
let successes = 0;
let attempts = 0;
for (let index = 0; index < 60; index += 1) {
  const start = process.hrtime.bigint();
  const result = runQuery(table, { columns: ['sku'] });
  latencies.push(Number(process.hrtime.bigint() - start) / 1e6);
  attempts += 1;
  if (result.errors.length === 0) successes += 1;
}
const baselineP99 = percentile(latencies, 99);

const duringLatencies = [];
let duringAttempts = 0;
let duringSuccesses = 0;
let retainedSnapshotBytes = 0;
let retainedConvertedBytes = 0;
const liveBytes = beforeChunks.reduce(
  (sum, chunk) => sum + chunk.blocks.reduce((inner, block) => inner + block.data.length, 0),
  0,
);

migrateColumn(table, 'sku', 2, {
  onEvent: () => {
    const start = process.hrtime.bigint();
    const result = runQuery(table, { columns: ['sku'] });
    duringLatencies.push(Number(process.hrtime.bigint() - start) / 1e6);
    duringAttempts += 1;
    if (result.errors.length === 0) duringSuccesses += 1;

    const journal = table.migrationJournal.at(-1);
    retainedSnapshotBytes = journal.snapshot.chunks.reduce(
      (sum, chunk) => sum + chunk.blocks.reduce((inner, block) => inner + block.data.length, 0),
      0,
    );
  },
});

// Retained bytes at the commit boundary: one safety snapshot + one converted set.
retainedConvertedBytes = column.chunks.reduce(
  (sum, chunk) => sum + chunk.blocks.reduce((inner, block) => inner + block.data.length, 0),
  0,
);
const postCompaction = measureCompaction(column.chunks, 'sku');

for (let index = 0; index < 60; index += 1) {
  const start = process.hrtime.bigint();
  const result = runQuery(table, { columns: ['sku'] });
  latencies.push(Number(process.hrtime.bigint() - start) / 1e6);
  attempts += 1;
  if (result.errors.length === 0) successes += 1;
}

const report = validateTable(table);
const retainedRatio = (retainedSnapshotBytes + retainedConvertedBytes) / liveBytes;

const summary = {
  rows: table.rowCount,
  validationOk: report.ok,
  querySuccessRate: `${((successes / attempts) * 100).toFixed(2)}%`,
  duringMigrationSuccessRate: `${((duringSuccesses / Math.max(1, duringAttempts)) * 100).toFixed(2)}%`,
  baselineP99Ms: baselineP99.toFixed(3),
  duringMigrationP99Ms: percentile(duringLatencies, 99).toFixed(3),
  overallP99Ms: percentile(latencies, 99).toFixed(3),
  compactionThroughputRatio: `${((postCompaction.rowsPerSec / baselineCompaction.rowsPerSec) * 100).toFixed(1)}% (target >= 85%)`,
  baselineCompactionRowsPerSec: Math.round(baselineCompaction.rowsPerSec),
  postMigrationCompactionRowsPerSec: Math.round(postCompaction.rowsPerSec),
  retainedStateVsLiveBytes: `${retainedRatio.toFixed(2)}x (snapshot ${retainedSnapshotBytes}B + converted ${retainedConvertedBytes}B vs live ${liveBytes}B)`,
  memoryNote: 'Migration retains exactly one safety snapshot plus one converted chunk set; no per-chunk history accumulates (asserted in test/online-migration.test.js).',
};

// Sanity: every migrated chunk still round-trips through its physical marker.
for (const chunk of column.chunks) {
  decodeChunk(chunk, { version: 2, columnId: 'sku' });
}

console.log(JSON.stringify(summary, null, 2));
