// Version-aware decoding entry points and chunk inspection.
//
// decodeForQueryLayer mirrors the deployed query layer: it trusts
// column.encodingVersion and interprets chunk bytes with that codec even when
// the chunk header marker says otherwise (the non-atomic migration incident).
// decodePhysical trusts the marker byte inside the chunk and therefore
// recovers ground-truth values.

import { decodeChunk } from './chunk-format.js';
import { decodeBlocks } from './blocks.js';
import { EncodingError } from './errors.js';
import { nullRowsFromFlags, sameNullSet } from './bitmap.js';

const PHYSICAL_MAGIC = Buffer.from([0x43, 0x43, 0x46, 0x56]);

export function decodeForQueryLayer(column, chunk, { interpretVersion = null } = {}) {
  const version = interpretVersion ?? column.encodingVersion;
  return decodeChunk(chunk, { version, columnId: column.id });
}

export function decodePhysical(chunk, columnId = null) {
  // Decompress blocks first and read the layout marker at offset 4 so the
  // chunk is always decoded with its own physical layout (ground truth).
  const stream = decodeBlocks(chunk.blocks, { columnId, chunkId: chunk.id });
  if (stream.length < 5 || !stream.subarray(0, 4).equals(PHYSICAL_MAGIC)) {
    return decodeChunk(chunk, { version: 1, columnId });
  }
  return decodeChunk(chunk, { version: stream[4], columnId });
}

export function viewFromResult(result) {
  return {
    ok: true,
    decodableRange: { startRow: 0, endRow: result.rows.length },
    visibleValues: result.rows,
    nullRows: nullRowsFromFlags(result.nullFlags),
    nullFlags: result.nullFlags,
    markerVersion: result.markerVersion,
    warnings: result.warnings ?? [],
    error: null,
  };
}

export function viewFromError(error) {
  const partial = error.partial ?? null;
  return {
    ok: false,
    decodableRange: partial?.decodableRange ?? { startRow: 0, endRow: 0 },
    visibleValues: partial?.visibleValues ?? [],
    nullRows: [],
    nullFlags: [],
    markerVersion: null,
    warnings: [],
    error: error instanceof EncodingError ? error.toFailure() : {
      code: 'UNKNOWN_DECODE_ERROR',
      message: error.message,
      field: null,
      columnId: error.columnId ?? null,
      chunkId: error.chunkId ?? null,
      offset: null,
    },
  };
}

function safeView(decode) {
  try {
    return viewFromResult(decode());
  } catch (error) {
    return viewFromError(error);
  }
}

function firstNullDifference(queryNullRows, physicalNullRows, rowCount) {
  const querySet = new Set(queryNullRows);
  const physicalSet = new Set(physicalNullRows);
  for (let row = 0; row < rowCount; row += 1) {
    if (querySet.has(row) !== physicalSet.has(row)) return row;
  }
  return null;
}

function formatRows(rows) {
  if (rows.length === 0) return '[]';
  if (rows.length <= 8) return `[${rows.join(', ')}]`;
  return `[${rows.slice(0, 8).join(', ')}, ... +${rows.length - 8} more]`;
}

// Inspect one chunk from both the query-layer and physical-truth perspectives
// and emit findings localised to chunk + field.
export function inspectChunk(column, chunk, options = {}) {
  const interpretVersion = options.interpretVersion ?? null;
  const declaredVersion = interpretVersion ?? column.encodingVersion;

  const queryView = safeView(() => decodeForQueryLayer(column, chunk, { interpretVersion }));
  const physicalView = safeView(() => decodePhysical(chunk, column.id));

  const markerVersion = queryView.ok
    ? queryView.markerVersion
    : physicalView.ok
      ? physicalView.markerVersion
      : null;
  const versionMismatch = markerVersion !== null && markerVersion !== declaredVersion;

  const findings = [];

  if (versionMismatch) {
    findings.push({
      severity: 'error',
      code: 'ENCODING_VERSION_MISMATCH',
      field: 'metadata.encodingVersion',
      message: `Column ${column.id} metadata declares encoding v${declaredVersion} but chunk ${chunk.id} ` +
        `bytes use layout v${markerVersion}; the query layer decodes the stale layout as v${declaredVersion}`,
    });
  }

  if (!queryView.ok) {
    findings.push({
      severity: 'error',
      code: queryView.error.code,
      field: queryView.error.field,
      message: queryView.error.message,
      offset: queryView.error.offset ?? null,
    });
  }

  if (queryView.ok && physicalView.ok && !sameNullSet(queryView.nullFlags, physicalView.nullFlags)) {
    const firstDiff = firstNullDifference(queryView.nullRows, physicalView.nullRows, chunk.rowCount);
    findings.push({
      severity: 'error',
      code: 'NULL_BITMAP_MISINTERPRETED',
      field: 'nullBitmap',
      message: `NULL bitmap layout differs between interpretations for chunk ${chunk.id}: ` +
        `query layer sees NULL rows ${formatRows(queryView.nullRows)} but physical layout yields ` +
        `${formatRows(physicalView.nullRows)} (first divergence at local row ${firstDiff})`,
      queryNullRows: queryView.nullRows,
      physicalNullRows: physicalView.nullRows,
      firstDiffRow: firstDiff,
    });
  }

  if (queryView.ok) {
    for (const warning of queryView.warnings ?? []) {
      findings.push({
        severity: 'warning',
        code: warning.code,
        field: warning.field,
        message: warning.message,
      });
    }
  }

  if (!physicalView.ok) {
    findings.push({
      severity: 'error',
      code: `PHYSICAL_${physicalView.error.code}`,
      field: physicalView.error.field,
      message: `Physical (v${markerVersion ?? '?'}) decode failed: ${physicalView.error.message}`,
    });
  }

  return {
    columnId: column.id,
    columnName: column.name,
    chunkId: chunk.id,
    encoding: chunk.encoding,
    rowCount: chunk.rowCount,
    range: chunk.range ?? null,
    declaredVersion,
    metadataVersion: column.encodingVersion,
    physicalVersion: markerVersion,
    versionMismatch,
    queryView,
    physicalView,
    findings,
  };
}
