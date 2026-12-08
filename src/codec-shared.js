// Shared wire constants, dictionary section IO and logical-plan helpers.
// The dictionary framing is identical in v1 and v2; the version differences are
// confined to bitmap bit order and the integer encoding of IDs/run lengths.

import { EncodingError } from './errors.js';
import { fixedIdWidth } from './binary.js';

export const MAGIC = Buffer.from([0x43, 0x43, 0x46, 0x56]); // ASCII "CCFV"

export const LAYOUT_V1 = 1;
export const LAYOUT_V2 = 2;

export const TAG_DICTIONARY = 1;
export const TAG_RLE = 2;

export const ENCODING_TO_TAG = Object.freeze({ dictionary: TAG_DICTIONARY, rle: TAG_RLE });
export const TAG_TO_ENCODING = Object.freeze({ [TAG_DICTIONARY]: 'dictionary', [TAG_RLE]: 'rle' });

export const FLAG_HAS_BITMAP = 0x01;

export function writeHeader(writer, { layoutVersion, encoding, hasBitmap, rowCount }) {
  writer.bytes(MAGIC);
  writer.u8(layoutVersion);
  const tag = ENCODING_TO_TAG[encoding];
  if (tag === undefined) {
    throw new EncodingError('UNKNOWN_ENCODING',
      `Unsupported chunk encoding ${JSON.stringify(encoding)}`, { field: 'header.encoding' });
  }
  writer.u8(tag);
  writer.u8(hasBitmap ? FLAG_HAS_BITMAP : 0);
  writer.u32(rowCount);
}

export function readHeader(reader, context = {}) {
  const magic = reader.bytes(4, 'magic');
  if (!magic.equals(MAGIC)) {
    throw new EncodingError('BAD_MAGIC',
      `Bad chunk magic ${magic.toString('hex')}; expected ${MAGIC.toString('hex')}`,
      { ...context, field: 'magic', offset: 0 });
  }
  const layoutVersion = reader.u8('header.layoutVersion');
  const tag = reader.u8('header.encoding');
  const flags = reader.u8('header.flags');
  const rowCount = reader.u32('header.rowCount');
  const encoding = TAG_TO_ENCODING[tag];
  if (!encoding) {
    throw new EncodingError('UNKNOWN_ENCODING_TAG',
      `Unknown chunk encoding tag ${tag}`, { ...context, field: 'header.encoding' });
  }
  if (!Number.isInteger(rowCount) || rowCount < 0) {
    throw new EncodingError('BAD_ROW_COUNT',
      `Invalid header rowCount=${rowCount}`, { ...context, field: 'header.rowCount' });
  }
  return { layoutVersion, encoding, tag, flags, hasBitmap: (flags & FLAG_HAS_BITMAP) !== 0, rowCount };
}

export function writeDictionarySection(writer, dictionary) {
  if (!Array.isArray(dictionary) || dictionary.length > 0xffff) {
    throw new EncodingError('DICTIONARY_TOO_LARGE',
      `Dictionary with ${dictionary?.length ?? 0} entries cannot be written (u16 count)`,
      { field: 'dictionary.count' });
  }
  writer.u16(dictionary.length, 'dictionary.count');
  dictionary.forEach((value, index) => {
    const bytes = Buffer.from(String(value), 'utf8');
    if (bytes.length > 0xffff) {
      throw new EncodingError('DICTIONARY_ENTRY_TOO_LARGE',
        `Dictionary entry ${index} is ${bytes.length} UTF-8 bytes (u16 length)`,
        { field: `dictionary.entries[${index}].byteLength` });
    }
    writer.u16(bytes.length, `dictionary.entries[${index}].byteLength`);
    writer.bytes(bytes);
  });
}

export function readDictionarySection(reader) {
  const count = reader.u16('dictionary.count');
  const dictionary = [];
  for (let index = 0; index < count; index += 1) {
    const length = reader.u16(`dictionary.entries[${index}].byteLength`);
    const bytes = reader.bytes(length, `dictionary.entries[${index}]`);
    dictionary.push(bytes.toString('utf8'));
  }
  return dictionary;
}

// v2 dictionaries are deduplicated and ordered by UTF-8 byte order so ID
// remapping stays stable across migrations and dictionary rewrites. v1 keeps
// the writer's insertion order (legacy behaviour).
export function canonicalDictionary(values, version) {
  const unique = [...new Set(values.filter((value) => value !== null && value !== undefined))];
  if (version === LAYOUT_V2) {
    unique.sort((a, b) =>
      Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8')));
  }
  return unique;
}

export function runsFromSymbols(symbols) {
  const runs = [];
  for (const id of symbols) {
    const last = runs[runs.length - 1];
    if (last && last.id === id) last.length += 1;
    else runs.push({ length: 1, id });
  }
  return runs;
}

export function expandRuns(runs) {
  const symbols = [];
  for (const run of runs) {
    for (let index = 0; index < run.length; index += 1) symbols.push(run.id);
  }
  return symbols;
}

// Convert logical rows (null/undefined = NULL) into the compact symbol plan:
// one dictionary ID per non-NULL row, in row order, plus a full NULL flag set.
export function buildPlanFromRows({ encoding, rowCount, dictionary, rows }) {
  if (!Array.isArray(rows)) {
    throw new EncodingError('BAD_ROWS', 'Chunk rows must be an array', { field: 'rows' });
  }
  if (rows.length !== rowCount) {
    throw new EncodingError('ROW_COUNT_MISMATCH',
      `rows.length=${rows.length} does not match header rowCount=${rowCount}`,
      { field: 'header.rowCount' });
  }
  const nullFlags = rows.map((value) => value === null || value === undefined);
  const indexByValue = new Map(dictionary.map((value, index) => [value, index]));
  const symbols = [];
  rows.forEach((value, row) => {
    if (value === null || value === undefined) return;
    const id = indexByValue.get(value);
    if (id === undefined) {
      throw new EncodingError('DICTIONARY_VALUE_MISSING',
        `Row ${row} value ${JSON.stringify(value)} is not present in the chunk dictionary`,
        { field: 'dictionary', offset: row });
    }
    symbols.push(id);
  });
  return {
    encoding,
    rowCount,
    dictionary: [...dictionary],
    nullFlags,
    symbols: encoding === 'dictionary' ? symbols : null,
    runs: encoding === 'rle' ? runsFromSymbols(symbols) : null,
  };
}

export function checkDictionaryId(id, dictionarySize, field) {
  if (!Number.isInteger(id) || id < 0 || id >= dictionarySize) {
    throw new EncodingError('DICTIONARY_ID_OUT_OF_RANGE',
      `Dictionary ID ${id} is out of range for dictionary size ${dictionarySize}`,
      { field });
  }
}

// Materialise the complete row vector from a NULL bitmap and compact symbols.
export function materializeRows(nullFlags, dictionary, symbols) {
  const rows = new Array(nullFlags.length);
  let cursor = 0;
  for (let row = 0; row < nullFlags.length; row += 1) {
    if (nullFlags[row]) {
      rows[row] = null;
      continue;
    }
    const id = symbols[cursor];
    if (id === undefined) {
      throw new EncodingError('SYMBOL_COUNT_MISMATCH',
        `Symbol stream exhausted at row ${row}: bitmap expects more non-NULL values`,
        { field: 'symbols' });
    }
    cursor += 1;
    rows[row] = dictionary[id];
  }
  if (cursor !== symbols.length) {
    throw new EncodingError('SYMBOL_COUNT_MISMATCH',
      `Symbol stream has ${symbols.length} IDs but bitmap declares ${cursor} non-NULL rows`,
      { field: 'symbols' });
  }
  return rows;
}

// Materialise only the row prefix covered by the symbols decoded so far. This
// is the decodable range attached to a partially failed chunk decode.
export function materializePrefix(nullFlags, dictionary, symbols) {
  const rows = [];
  let cursor = 0;
  for (let row = 0; row < nullFlags.length; row += 1) {
    if (nullFlags[row]) {
      rows.push(null);
      continue;
    }
    if (cursor >= symbols.length) break;
    rows.push(dictionary[symbols[cursor]]);
    cursor += 1;
  }
  return { rows, endRow: rows.length };
}

export function prefixPartial(nullFlags, dictionary, symbols) {
  const prefix = materializePrefix(nullFlags, dictionary, symbols);
  return { decodableRange: { startRow: 0, endRow: prefix.endRow }, visibleValues: prefix.rows };
}

export { fixedIdWidth };
