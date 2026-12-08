// Query execution over the in-memory columnar table plus a pure event-log
// consumer. The runner emits the same event vocabulary a deployed query layer
// would produce; analyzeEventLog joins an external event stream back to column
// metadata and the physical chunk bytes.

import { decodeChunk } from './chunk-format.js';
import { decodePhysical } from './decoder.js';
import { QueryExecutionError, formatFailure } from './errors.js';

let querySeq = 0;

export function createEventStream() {
  const events = [];
  return {
    events,
    emit(type, payload = {}) {
      const event = { seq: events.length + 1, type, ...payload };
      events.push(event);
      return event;
    },
  };
}

function matchesWhere(value, where) {
  if (!where) return true;
  const { op, value: expected } = where;
  if (value === undefined) return false; // an undecoded gap never matches
  switch (op) {
    case 'eq': return value === expected;
    case 'ne': return value !== expected;
    case 'isNull': return value === null;
    case 'notNull': return value !== null;
    default: throw new Error(`Unsupported where operator ${op}`);
  }
}

// Run a query. interpretation: 'metadata' (each column's metadata version, the
// production query-layer behaviour) or an explicit codec version 1|2 (used to
// reproduce the forced-new-codec incident).
export function runQuery(table, spec = {}, options = {}) {
  const requestedColumns = spec.columns ?? null;
  const where = spec.where ?? null;
  const limit = spec.limit ?? null;
  const interpretation = options.interpretVersion ?? 'metadata';
  const stream = createEventStream();
  const emit = (type, payload) => {
    const event = stream.emit(type, payload);
    if (typeof options.onEvent === 'function') options.onEvent(event);
    return event;
  };

  const queryId = options.queryId ?? `query-${Date.now().toString(36)}-${++querySeq}`;
  const selectedColumns = requestedColumns
    ? table.columns.filter((column) => requestedColumns.includes(column.id) || requestedColumns.includes(column.name))
    : [...table.columns];

  emit('query:start', {
    queryId,
    table: table.name ?? null,
    columns: selectedColumns.map((column) => column.id),
    interpretation,
    rowCount: table.rowCount ?? null,
  });

  const errors = [];
  const vectors = new Map();

  for (const column of selectedColumns) {
    emit('column:begin', {
      queryId,
      columnId: column.id,
      columnName: column.name,
      declaredVersion: column.encodingVersion,
    });
    const vector = new Array(table.rowCount ?? 0).fill(undefined);
    let columnErrorCount = 0;

    for (const chunk of column.chunks ?? []) {
      const version = interpretation === 'metadata' ? column.encodingVersion : interpretation;
      const start = chunk.range?.start ?? 0;
      emit('chunk:scan', {
        queryId,
        columnId: column.id,
        chunkId: chunk.id,
        range: chunk.range ?? null,
        declaredVersion: column.encodingVersion,
        interpretVersion: version,
        encoding: chunk.encoding,
        rowCount: chunk.rowCount,
      });

      try {
        const result = decodeChunk(chunk, { version, columnId: column.id });
        for (let index = 0; index < result.rows.length; index += 1) {
          vector[start + index] = result.rows[index];
        }
        emit('chunk:decoded', {
          queryId,
          columnId: column.id,
          chunkId: chunk.id,
          ok: true,
          markerVersion: result.markerVersion,
          decodableRange: { startRow: start, endRow: start + result.rows.length },
          visibleCount: result.rows.length,
          nullCount: result.nullFlags.filter(Boolean).length,
        });
      } catch (error) {
        const failure = error.toFailure
          ? error.toFailure()
          : {
              code: 'DECODE_FAILED',
              message: error.message,
              field: null,
              columnId: column.id,
              chunkId: chunk.id,
              offset: null,
            };
        errors.push(failure);
        columnErrorCount += 1;

        const partial = error.partial ?? null;
        if (partial?.visibleValues?.length) {
          partial.visibleValues.forEach((value, index) => {
            vector[start + index] = value;
          });
          emit('chunk:error', {
            queryId, columnId: column.id, chunkId: chunk.id, ok: false, ...failure,
            decodableRange: { startRow: start, endRow: start + partial.decodableRange.endRow },
            visibleCount: partial.visibleValues.length,
          });
        } else {
          emit('chunk:error', {
            queryId, columnId: column.id, chunkId: chunk.id, ok: false, ...failure,
            decodableRange: { startRow: start, endRow: start },
            visibleCount: 0,
          });
        }
      }
    }

    vectors.set(column.id, vector);
    emit('column:end', {
      queryId,
      decodedCells: vector.filter((value) => value !== undefined).length,
      errors: columnErrorCount,
    });
  }

  const totalRows = table.rowCount ??
    Math.max(0, ...[...vectors.values()].map((vector) => vector.length));
  const rows = [];
  for (let row = 0; row < totalRows; row += 1) {
    const record = { __row: row };
    for (const column of selectedColumns) {
      record[column.id] = vectors.get(column.id)[row];
    }
    if (where && !matchesWhere(record[where.column], where)) continue;
    rows.push(record);
    if (limit !== null && rows.length >= limit) break;
  }

  emit('query:complete', {
    queryId,
    totalRows,
    emittedRows: rows.length,
    errorCount: errors.length,
    degraded: errors.length > 0,
  });

  const result = { queryId, rows, errors, events: stream.events, degraded: errors.length > 0 };

  if (options.strict && errors.length > 0) {
    const summary = errors.map(formatFailure).join('\n  ');
    throw new QueryExecutionError(
      `Query ${queryId} failed while decoding ${errors.length} chunk(s):\n  ${summary}`,
      { errors, events: stream.events, queryId },
    );
  }
  return result;
}

// Pure reducer over a query event log (works on events recorded by another
// process/layer as long as the shared vocabulary is used).
export function consumeQueryEvents(events) {
  const chunkStates = new Map();
  const failures = [];
  const counts = {
    queryStart: 0,
    columnBegin: 0,
    chunkScan: 0,
    chunkDecoded: 0,
    chunkError: 0,
    queryComplete: 0,
  };
  let started = false;
  let completed = false;
  let queryId = null;

  for (const event of events ?? []) {
    switch (event.type) {
      case 'query:start':
        started = true;
        queryId = event.queryId ?? queryId;
        counts.queryStart += 1;
        break;
      case 'column:begin':
        counts.columnBegin += 1;
        break;
      case 'chunk:scan': {
        counts.chunkScan += 1;
        const key = `${event.columnId}/${event.chunkId}`;
        chunkStates.set(key, {
          key,
          columnId: event.columnId,
          chunkId: event.chunkId,
          scanned: true,
          decoded: false,
          error: null,
          declaredVersion: event.declaredVersion ?? null,
          interpretVersion: event.interpretVersion ?? null,
          decodableRange: null,
          visibleCount: 0,
        });
        break;
      }
      case 'chunk:decoded': {
        counts.chunkDecoded += 1;
        const key = `${event.columnId}/${event.chunkId}`;
        const state = chunkStates.get(key) ?? {
          key, columnId: event.columnId, chunkId: event.chunkId, scanned: false,
        };
        state.decoded = true;
        state.error = null;
        state.markerVersion = event.markerVersion ?? null;
        state.decodableRange = event.decodableRange ?? null;
        state.visibleCount = event.visibleCount ?? 0;
        chunkStates.set(key, state);
        break;
      }
      case 'chunk:error': {
        counts.chunkError += 1;
        const failure = {
          code: event.code ?? 'CHUNK_ERROR',
          message: event.message ?? '',
          columnId: event.columnId ?? null,
          chunkId: event.chunkId ?? null,
          field: event.field ?? null,
          offset: event.offset ?? null,
        };
        failures.push(failure);
        const key = `${event.columnId}/${event.chunkId}`;
        const state = chunkStates.get(key) ?? {
          key, columnId: event.columnId, chunkId: event.chunkId, scanned: false,
        };
        state.decoded = false;
        state.error = failure;
        state.decodableRange = event.decodableRange ?? null;
        state.visibleCount = event.visibleCount ?? 0;
        chunkStates.set(key, state);
        break;
      }
      case 'query:complete':
        completed = true;
        counts.queryComplete += 1;
        break;
      default:
        break;
    }
  }

  return {
    queryId,
    started,
    completed,
    counts,
    chunks: [...chunkStates.values()],
    failures,
  };
}

// Join an event log with table metadata and physical bytes to produce per-chunk
// compatibility assessments and localised findings.
export function analyzeEventLog(table, events) {
  const consumed = consumeQueryEvents(events);
  const assessments = [];
  const findings = [];

  for (const state of consumed.chunks) {
    const column = table.columns.find((item) => item.id === state.columnId || item.name === state.columnId);
    if (!column) {
      findings.push({
        severity: 'error',
        code: 'UNKNOWN_COLUMN',
        field: null,
        columnId: state.columnId,
        chunkId: state.chunkId,
        message: `Event log references unknown column ${state.columnId}`,
      });
      continue;
    }
    const chunk = (column.chunks ?? []).find((item) => item.id === state.chunkId);
    if (!chunk) {
      findings.push({
        severity: 'error',
        code: 'UNKNOWN_CHUNK',
        field: null,
        columnId: column.id,
        chunkId: state.chunkId,
        message: `Event log references unknown chunk ${state.chunkId} of column ${column.id}`,
      });
      continue;
    }

    let physicalVersion = null;
    try {
      physicalVersion = decodePhysical(chunk, column.id).markerVersion;
    } catch {
      physicalVersion = null;
    }
    const mismatch = physicalVersion !== null && physicalVersion !== column.encodingVersion;

    assessments.push({
      columnId: column.id,
      chunkId: chunk.id,
      declaredVersion: column.encodingVersion,
      physicalVersion,
      mismatch,
      eventStatus: state.error ? 'error' : state.decoded ? 'decoded' : 'not-reported',
      decodableRange: state.decodableRange,
      visibleCount: state.visibleCount,
      error: state.error,
    });

    if (mismatch) {
      findings.push({
        severity: 'error',
        code: 'ENCODING_VERSION_MISMATCH',
        field: 'metadata.encodingVersion',
        columnId: column.id,
        chunkId: chunk.id,
        message: `Event log chunk ${chunk.id}: metadata v${column.encodingVersion} but physical layout v${physicalVersion}`,
      });
    }
    if (state.error) {
      findings.push({
        severity: 'error',
        code: state.error.code,
        field: state.error.field,
        columnId: column.id,
        chunkId: chunk.id,
        message: state.error.message,
      });
    }
  }

  return {
    consumed,
    assessments,
    findings,
    ok: findings.every((finding) => finding.severity !== 'error'),
  };
}
