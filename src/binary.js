// Little-endian binary primitives plus unsigned LEB128 varints. Layout v1 uses
// fixed-width integers while layout v2 uses varints, so both are provided here.

import { EncodingError } from './errors.js';

export class ByteWriter {
  constructor(initialCapacity = 128) {
    this.buffer = Buffer.alloc(initialCapacity);
    this.position = 0;
  }

  ensure(extra) {
    if (this.position + extra <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < this.position + extra) capacity *= 2;
    const next = Buffer.alloc(capacity);
    this.buffer.copy(next, 0, 0, this.position);
    this.buffer = next;
  }

  u8(value) {
    this.ensure(1);
    this.buffer[this.position] = value & 0xff;
    this.position += 1;
  }

  u16(value) {
    this.ensure(2);
    this.buffer.writeUInt16LE(value & 0xffff, this.position);
    this.position += 2;
  }

  u32(value) {
    this.ensure(4);
    this.buffer.writeUInt32LE(value >>> 0, this.position);
    this.position += 4;
  }

  bytes(data) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    this.ensure(chunk.length);
    chunk.copy(this.buffer, this.position);
    this.position += chunk.length;
  }

  // Unsigned LEB128 varint, used by layout v2 for counts, lengths and IDs.
  varint(value) {
    let remaining = Number(value);
    if (!Number.isInteger(remaining) || remaining < 0) {
      throw new RangeError(`varint requires a non-negative integer, got ${value}`);
    }
    do {
      let byte = remaining & 0x7f;
      remaining = Math.floor(remaining / 128);
      if (remaining > 0) byte |= 0x80;
      this.u8(byte);
    } while (remaining > 0);
  }

  padTo4() {
    while (this.position % 4 !== 0) this.u8(0);
  }

  toBuffer() {
    return this.buffer.subarray(0, this.position);
  }

  get length() {
    return this.position;
  }
}

export class ByteReader {
  constructor(data, { defaultField = 'stream' } = {}) {
    this.buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    this.position = 0;
    this.defaultField = defaultField;
  }

  get length() {
    return this.buffer.length;
  }

  get remaining() {
    return this.buffer.length - this.position;
  }

  truncatedError(field, needed) {
    return new EncodingError(
      'TRUNCATED_STREAM',
      `Truncated chunk stream while reading ${field}: need ${needed} byte(s) at offset ${this.position}, ` +
        `${this.remaining} available`,
      { field, offset: this.position },
    );
  }

  u8(field = this.defaultField) {
    if (this.position + 1 > this.buffer.length) throw this.truncatedError(field, 1);
    const value = this.buffer[this.position];
    this.position += 1;
    return value;
  }

  u16(field = this.defaultField) {
    if (this.position + 2 > this.buffer.length) throw this.truncatedError(field, 2);
    const value = this.buffer.readUInt16LE(this.position);
    this.position += 2;
    return value;
  }

  u32(field = this.defaultField) {
    if (this.position + 4 > this.buffer.length) throw this.truncatedError(field, 4);
    const value = this.buffer.readUInt32LE(this.position);
    this.position += 4;
    return value;
  }

  bytes(count, field = this.defaultField) {
    if (count < 0 || this.position + count > this.buffer.length) {
      throw this.truncatedError(field, count);
    }
    const slice = Buffer.from(this.buffer.subarray(this.position, this.position + count));
    this.position += count;
    return slice;
  }

  // Unsigned LEB128. Values above 2^32 are rejected: chunk symbols and run
  // lengths in this format always fit in 32 bits.
  varint(field = this.defaultField) {
    let result = 0;
    let shift = 0;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.u8(field);
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        if (result > 0xffffffff) {
          throw new EncodingError('VARINT_TOO_LARGE',
            `Varint at ${field} exceeds 32 bits`, { field, offset: this.position });
        }
        return result >>> 0;
      }
      shift += 7;
    }
    throw new EncodingError('VARINT_TOO_LONG',
      `Varint at ${field} is longer than 10 bytes`, { field, offset: this.position });
  }

  align4(field = this.defaultField) {
    const target = (this.position + 3) & ~3;
    if (target > this.buffer.length) throw this.truncatedError(field, target - this.position);
    this.position = target;
  }
}

// Fixed-width dictionary ID width for legacy v1: one byte for up to 256
// entries, two little-endian bytes otherwise (u16 ceiling).
export function fixedIdWidth(dictionarySize) {
  if (dictionarySize <= 0x100) return 1;
  if (dictionarySize <= 0xffff) return 2;
  throw new RangeError(`Legacy dictionary with ${dictionarySize} entries exceeds u16 ID range`);
}
