// Compressed block container. A chunk stream is stored as one or more blocks,
// each independently raw or deflate-compressed with Node's built-in zlib.
// Decoding concatenates the decompressed payloads, so an encoded symbol (e.g.
// a varint) may legally straddle a block boundary.

import zlib from 'node:zlib';
import { EncodingError } from './errors.js';

export const COMPRESSION = Object.freeze({ NONE: 'none', DEFLATE: 'deflate' });

export function splitStream(stream, blockCount) {
  const data = Buffer.isBuffer(stream) ? stream : Buffer.from(stream);
  const count = Math.max(1, Math.min(Math.max(1, blockCount | 0), data.length || 1));
  if (count === 1) return [Buffer.from(data)];
  const sliceSize = Math.ceil(data.length / count);
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * sliceSize;
    if (start >= data.length) break;
    parts.push(Buffer.from(data.subarray(start, Math.min(data.length, start + sliceSize))));
  }
  return parts;
}

// Split at explicit cut offsets: [5, 12] yields [0,5), [5,12), [12,len).
export function splitAtOffsets(stream, offsets) {
  const data = Buffer.isBuffer(stream) ? stream : Buffer.from(stream);
  const cuts = [...new Set(offsets.filter((offset) => offset > 0 && offset < data.length))]
    .sort((a, b) => a - b);
  const boundaries = [0, ...cuts, data.length];
  const parts = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    parts.push(Buffer.from(data.subarray(boundaries[index], boundaries[index + 1])));
  }
  return parts;
}

export function encodeBlocks(stream, {
  compression = COMPRESSION.DEFLATE,
  blockCount = 1,
  offsets = null,
} = {}) {
  const parts = offsets ? splitAtOffsets(stream, offsets) : splitStream(stream, blockCount);
  return parts.map((part) => ({
    compression,
    data: compression === COMPRESSION.DEFLATE ? zlib.deflateSync(part) : Buffer.from(part),
  }));
}

export function decodeBlocks(blocks, context = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new EncodingError('NO_BLOCKS', 'Chunk has no compressed blocks', {
      columnId: context.columnId ?? null,
      chunkId: context.chunkId ?? null,
      field: 'blocks',
    });
  }
  const payloads = [];
  blocks.forEach((block, index) => {
    const field = `blocks[${index}].data`;
    try {
      const input = Buffer.isBuffer(block.data) ? block.data : Buffer.from(block.data ?? []);
      const payload = block.compression === COMPRESSION.DEFLATE
        ? zlib.inflateSync(input)
        : Buffer.from(input);
      payloads.push(payload);
    } catch (cause) {
      throw new EncodingError('BLOCK_DECOMPRESS_FAILED',
        `Block ${index} (compression=${block.compression ?? 'unknown'}) failed to decompress: ${cause.message}`,
        {
          columnId: context.columnId ?? null,
          chunkId: context.chunkId ?? null,
          field,
          cause,
        });
    }
  });
  return Buffer.concat(payloads);
}
