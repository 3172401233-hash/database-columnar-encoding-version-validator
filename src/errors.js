// Structured error hierarchy. Every decode failure carries column/chunk/field
// coordinates and (when recoverable) the row prefix materialised before the
// failure, so callers can localise incidents instead of guessing.

export class EncodingError extends Error {
  constructor(code, message, options = {}) {
    super(message, { cause: options.cause });
    this.name = 'EncodingError';
    this.code = code;
    this.columnId = options.columnId ?? null;
    this.chunkId = options.chunkId ?? null;
    this.field = options.field ?? null;
    this.offset = options.offset ?? null;
    // Recoverable prefix of rows decoded before the failure, if any.
    this.partial = options.partial ?? null;
  }

  toFailure() {
    return {
      code: this.code,
      message: this.message,
      columnId: this.columnId,
      chunkId: this.chunkId,
      field: this.field,
      offset: this.offset,
    };
  }
}

export class MigrationError extends Error {
  constructor(message, { failures = [], columnId = null, fromVersion = null, toVersion = null } = {}) {
    super(message);
    this.name = 'MigrationError';
    this.failures = failures;
    this.columnId = columnId;
    this.fromVersion = fromVersion;
    this.toVersion = toVersion;
  }
}

export class QueryExecutionError extends Error {
  constructor(message, { errors = [], events = [], queryId = null } = {}) {
    super(message);
    this.name = 'QueryExecutionError';
    this.errors = errors;
    this.events = events;
    this.queryId = queryId;
  }
}

export function formatFailure(failure) {
  const location = [
    failure.columnId ? `column=${failure.columnId}` : null,
    failure.chunkId ? `chunk=${failure.chunkId}` : null,
    failure.field ? `field=${failure.field}` : null,
  ].filter(Boolean).join(' ');
  return `[${failure.code}] ${location ? `${location} ` : ''}${failure.message}`;
}
