// Chunk-level orchestration: logical plan -> binary stream -> compressed
// blocks, and the inverse path (blocks -> concatenated stream -> versioned
// body decode).

import { ByteWriter, ByteReader } from './binary.js';
import { encodeBlocks, decodeBlocks } from './blocks.js';
import { encodeBodyV1, decodeBodyV1 } from './codec-v1.js';
import { encodeBodyV2, decodeBodyV2 } from './codec-v2.js';
import {
  readHeader,
  writeHeader,
  buildPlanFromRows,
  canonicalDictionary,
} from './codec-shared.js';
import { EncodingError } from './errors.js';

export { MAGIC, LAYOUT_V1, LAYOUT_V2 } from './codec-shared.js';

export function encodePlanStream(plan, version) {
  if (version !== 1 && version !== 2) {
    throw new EncodingError('UNSUPPORTED_ENCODING_VERSION',
      `Cannot encode layout version ${version}`, { field: 'header.layoutVersion' });
  }
  const writer = new ByteWriter();
  writeHeader(writer, {
    layoutVersion: version,
    encoding: plan.encoding,
    hasBitmap: plan.nullFlags.some(Boolean),
    rowCount: plan.rowCount,
  });
  if (version === 1) encodeBodyV1(writer, plan);
  else encodeBodyV2(writer, plan);
  return writer.toBuffer();
}

export function encodeChunkStream(spec, version) {
  return encodePlanStream(buildPlanFromRows(spec), version);
}

// Decode a raw concatenated block stream using the REQUESTED interpretation
// version (what the query layer derives from column metadata). The marker
// version read from the header is returned separately as markerVersion, so a
// metadata/marker mismatch is surfaced instead of being silently switched on.
export function decodeStreamWithVersion(stream, version, context = {}) {
  if (version !== 1 && version !== 2) {
    throw new EncodingError('UNSUPPORTED_INTERPRET_VERSION',
      `Query layer requested encoding version ${version}; supported versions are 1 and 2`,
      { ...context, field: 'metadata.encodingVersion' });
  }
  const reader = new ByteReader(stream, { defaultField: 'chunk' });
  const header = readHeader(reader, context);
  const body = version === 1 ? decodeBodyV1(reader, header) : decodeBodyV2(reader, header);
  return {
    markerVersion: header.layoutVersion,
    encoding: header.encoding,
    rowCount: header.rowCount,
    trailingBytes: reader.remaining,
    ...body,
  };
}

function attachContext(error, context) {
  if (error instanceof EncodingError) {
    if (error.columnId === null || error.columnId === undefined) {
      error.columnId = context.columnId ?? null;
    }
    if (error.chunkId === null || error.chunkId === undefined) {
      error.chunkId = context.chunkId ?? null;
    }
    return error;
  }
  return new EncodingError('CHUNK_DECODE_FAILED', error.message, { ...context, cause: error });
}

// Decode a stored chunk. `version` is the codec version the caller wants to
// interpret the bytes with (column metadata for the query layer; the chunk
// header marker for physical/ground-truth decoding).
export function decodeChunk(chunk, { version, columnId = null } = {}) {
  const context = { columnId: columnId ?? chunk.columnId ?? null, chunkId: chunk.id };
  let stream;
  try {
    stream = decodeBlocks(chunk.blocks, context);
  } catch (error) {
    throw attachContext(error, context);
  }
  try {
    return decodeStreamWithVersion(stream, version, context);
  } catch (error) {
    throw attachContext(error, context);
  }
}

// Build a storable chunk from logical rows. v1 keeps the explicit dictionary
// order; v2 canonicalises (deduplicated, UTF-8 sorted).
export function createChunk(options) {
  const {
    id,
    range = null,
    encoding = 'dictionary',
    rows,
    version = 2,
    dictionary = null,
    compression = 'deflate',
    blockCount = 1,
    offsets = null,
    rowCount = null,
  } = options;
  if (!id) throw new Error('createChunk requires an id');
  if (!Array.isArray(rows)) throw new Error('createChunk requires rows array');
  const resolvedRowCount = rowCount ?? rows.length;
  const resolvedDictionary = dictionary ?? canonicalDictionary(rows, version);
  const plan = buildPlanFromRows({
    encoding,
    rowCount: resolvedRowCount,
    dictionary: resolvedDictionary,
    rows,
  });
  const stream = encodePlanStream(plan, version);
  const blocks = encodeBlocks(stream, { compression, blockCount, offsets });
  return { id, range, rowCount: resolvedRowCount, encoding, compression, blocks };
}

// Wrap an already-encoded stream (used by malformed/boundary tests) into blocks.
export function createChunkFromStream(options) {
  const {
    id,
    range = null,
    rowCount,
    encoding = 'dictionary',
    stream,
    compression = 'none',
    blockCount = 1,
    offsets = null,
  } = options;
  const blocks = encodeBlocks(stream, { compression, blockCount, offsets });
  return { id, range, rowCount, encoding, compression, blocks };
}
