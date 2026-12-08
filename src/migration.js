// Atomic per-column encoding migration.
//
// Every chunk is decoded using its PHYSICAL layout marker (ground truth) and
// re-encoded to the target layout. The live column object is never mutated
// during conversion: replacement chunks and the column's encodingVersion are
// committed together at one synchronous point, only after every chunk converts
// and round-trips. Any failure restores the journaled snapshot and emits
// rollback events, so a column can never end up with new metadata over old
// bytes (or vice versa). Queries keep reading the old chunks while conversion
// runs, which makes read-traffic pauses unnecessary.

import { createChunk, decodeChunk } from './chunk-format.js';
import { decodePhysical } from './decoder.js';
import { canonicalDictionary } from './codec-shared.js';
import { EncodingError, MigrationError } from './errors.js';

let journalSeq = 0;

function cloneBlocks(blocks) {
  return blocks.map((block) => ({
    compression: block.compression ?? 'none',
    data: Buffer.from(block.data ?? []),
  }));
}

function cloneChunks(chunks) {
  return chunks.map((chunk) => ({
    ...chunk,
    range: chunk.range ? { ...chunk.range } : null,
    blocks: cloneBlocks(chunk.blocks),
  }));
}

export function createJournal() {
  return [];
}

export function migrateColumn(table, columnId, targetVersion, options = {}) {
  if (targetVersion !== 1 && targetVersion !== 2) {
    throw new MigrationError(`Unsupported target encoding version ${targetVersion}`, {
      columnId,
      toVersion: targetVersion,
    });
  }
  const column = (table.columns ?? []).find((item) => item.id === columnId || item.name === columnId);
  if (!column) {
    throw new MigrationError(`Column ${columnId} not found in table ${table.name ?? ''}`, { columnId });
  }

  const journal = options.journal ?? table.migrationJournal ?? (table.migrationJournal = createJournal());
  const events = Array.isArray(options.events) ? options.events : null;
  const emit = (type, payload = {}) => {
    const event = { seq: ++journalSeq, type, at: new Date().toISOString(), columnId, ...payload };
    if (events) events.push(event);
    if (typeof options.onEvent === 'function') options.onEvent(event);
    return event;
  };

  const fromVersion = column.encodingVersion;
  const snapshot = { encodingVersion: fromVersion, chunks: cloneChunks(column.chunks ?? []) };
  const entry = {
    id: `migration-${Date.now().toString(36)}-${++journalSeq}`,
    columnId,
    fromVersion,
    toVersion: targetVersion,
    at: new Date().toISOString(),
    status: 'running',
    rolledBack: false,
    snapshot,
    failures: [],
  };
  journal.push(entry);

  emit('migration:start', {
    fromVersion,
    toVersion: targetVersion,
    chunkCount: column.chunks?.length ?? 0,
  });

  const convertedChunks = [];
  const failures = [];

  for (const chunk of column.chunks ?? []) {
    let source;
    try {
      source = decodePhysical(chunk, column.id);
    } catch (error) {
      failures.push({
        chunkId: chunk.id,
        field: error.field ?? 'blocks',
        code: error.code ?? 'PHYSICAL_DECODE_FAILED',
        message: error.message,
      });
      emit('migration:chunk-failed', {
        chunkId: chunk.id,
        field: error.field ?? null,
        code: error.code,
      });
      continue;
    }

    try {
      const targetDictionary = canonicalDictionary(source.rows, targetVersion);
      const migrated = createChunk({
        id: chunk.id,
        range: chunk.range ?? null,
        encoding: chunk.encoding ?? source.encoding,
        rows: source.rows,
        version: targetVersion,
        dictionary: targetDictionary,
        compression: chunk.compression ?? 'deflate',
        blockCount: Math.max(1, chunk.blocks?.length ?? 1),
      });

      const verify = decodeChunk(migrated, { version: targetVersion, columnId: column.id });
      if (verify.rows.length !== source.rows.length ||
        verify.rows.some((value, index) => value !== source.rows[index])) {
        throw new EncodingError('MIGRATION_ROUNDTRIP_MISMATCH',
          `Re-encoded chunk ${chunk.id} does not round-trip to the same visible values`,
          { field: 'rows', chunkId: chunk.id });
      }
      if (verify.markerVersion !== targetVersion) {
        throw new EncodingError('MIGRATION_VERSION_MISMATCH',
          `Re-encoded chunk ${chunk.id} marker is v${verify.markerVersion}, expected v${targetVersion}`,
          { field: 'header.layoutVersion', chunkId: chunk.id });
      }

      convertedChunks.push(migrated);
      emit('migration:chunk-converted', {
        chunkId: chunk.id,
        fromPhysicalVersion: source.markerVersion,
        toVersion: targetVersion,
        rowCount: source.rows.length,
        blocks: migrated.blocks.length,
      });
    } catch (error) {
      failures.push({
        chunkId: chunk.id,
        field: error.field ?? 'chunk',
        code: error.code ?? 'MIGRATION_FAILED',
        message: error.message,
      });
      emit('migration:chunk-failed', {
        chunkId: chunk.id,
        field: error.field ?? null,
        code: error.code,
      });
    }
  }

  if (failures.length > 0 || convertedChunks.length !== (column.chunks?.length ?? 0)) {
    // The live column was never mutated; restore the snapshot explicitly so any
    // caller that kept external references still sees the original old bytes.
    column.encodingVersion = snapshot.encodingVersion;
    column.chunks = cloneChunks(snapshot.chunks);
    entry.status = 'failed';
    entry.failures = failures;
    emit('migration:rollback', { toVersion: targetVersion, failures });
    throw new MigrationError(
      `Atomic migration of column ${columnId} v${fromVersion}->v${targetVersion} rolled back: ` +
        `${failures.length} chunk(s) failed`,
      { failures, columnId, fromVersion, toVersion: targetVersion },
    );
  }

  // Single synchronous commit point: chunks and column version switch together.
  column.chunks = convertedChunks;
  column.encodingVersion = targetVersion;
  entry.status = 'committed';
  emit('migration:committed', {
    fromVersion,
    toVersion: targetVersion,
    chunkCount: convertedChunks.length,
  });
  return { entry, column };
}

export function rollbackMigration(table, columnId, options = {}) {
  const journal = options.journal ?? table.migrationJournal ?? [];
  const column = (table.columns ?? []).find((item) => item.id === columnId || item.name === columnId);
  if (!column) {
    throw new MigrationError(`Column ${columnId} not found in table ${table.name ?? ''}`, { columnId });
  }
  const entry = [...journal].reverse().find((item) =>
    item.columnId === columnId && item.status === 'committed' && !item.rolledBack);
  if (!entry) {
    throw new MigrationError(
      `No committed migration snapshot available to roll back for column ${columnId}`,
      { columnId },
    );
  }

  const events = Array.isArray(options.events) ? options.events : null;
  const emit = (type, payload = {}) => {
    const event = { seq: ++journalSeq, type, at: new Date().toISOString(), columnId, ...payload };
    if (events) events.push(event);
    if (typeof options.onEvent === 'function') options.onEvent(event);
    return event;
  };

  column.encodingVersion = entry.snapshot.encodingVersion;
  column.chunks = cloneChunks(entry.snapshot.chunks);
  entry.rolledBack = true;
  entry.rolledBackAt = new Date().toISOString();
  emit('migration:rolled-back', {
    fromVersion: entry.toVersion,
    toVersion: entry.fromVersion,
    chunkCount: column.chunks.length,
  });
  return entry;
}
