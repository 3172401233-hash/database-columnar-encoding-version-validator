// Legacy layout v1 body:
//   dictionary section : u16 count, then u16 byte-length + UTF-8 entries
//                        (insertion order, not sorted/deduplicated)
//   NULL bitmap        : ceil(rowCount/8) bytes, MSB-first, present when any NULL
//   dictionary IDs     : fixed-width u8 (dict <= 256) or u16 LE
//   RLE runs           : u16 runCount; each run = u16 length + fixed-width ID

import { BIT_ORDER, bitmapByteCount, packBitmap, unpackBitmap, nullRowsFromFlags } from './bitmap.js';
import {
  readDictionarySection,
  writeDictionarySection,
  checkDictionaryId,
  expandRuns,
  materializeRows,
  prefixPartial,
  fixedIdWidth,
} from './codec-shared.js';
import { EncodingError } from './errors.js';

export function encodeBodyV1(writer, plan) {
  writeDictionarySection(writer, plan.dictionary);

  if (plan.nullFlags.some(Boolean)) {
    writer.bytes(packBitmap(plan.rowCount, nullRowsFromFlags(plan.nullFlags), BIT_ORDER.MSB));
  }

  const idWidth = fixedIdWidth(plan.dictionary.length);
  const writeId = (id, field) => {
    checkDictionaryId(id, plan.dictionary.length, field);
    if (idWidth === 1) writer.u8(id);
    else writer.u16(id);
  };

  if (plan.encoding === 'dictionary') {
    plan.symbols.forEach((id, index) => writeId(id, `dictionary.ids[${index}]`));
    return;
  }

  writer.u16(plan.runs.length, 'rle.runCount');
  plan.runs.forEach((run, index) => {
    const lengthField = `rle.runs[${index}].length`;
    if (!Number.isInteger(run.length) || run.length <= 0) {
      throw new EncodingError('RLE_ZERO_LENGTH',
        `RLE run ${index} has invalid length ${run.length}`, { field: lengthField });
    }
    if (run.length > 0xffff) {
      throw new EncodingError('RLE_LENGTH_TOO_LARGE',
        `Legacy RLE run ${index} length ${run.length} exceeds u16`, { field: lengthField });
    }
    writer.u16(run.length, lengthField);
    writeId(run.id, `rle.runs[${index}].id`);
  });
}

function prefixFromRuns(runs, nullFlags, dictionary) {
  return prefixPartial(nullFlags, dictionary, expandRuns(runs));
}

export function decodeBodyV1(reader, header) {
  const dictionary = readDictionarySection(reader);

  let nullFlags;
  if (header.hasBitmap) {
    const bitmapBytes = reader.bytes(bitmapByteCount(header.rowCount), 'nullBitmap');
    nullFlags = unpackBitmap(bitmapBytes, header.rowCount, BIT_ORDER.MSB);
  } else {
    nullFlags = new Array(header.rowCount).fill(false);
  }
  const nonNullCount = nullFlags.reduce((count, isNull) => count + (isNull ? 0 : 1), 0);
  const idWidth = fixedIdWidth(dictionary.length);

  let symbols;
  let runs = null;

  if (header.encoding === 'dictionary') {
    symbols = [];
    for (let index = 0; index < nonNullCount; index += 1) {
      const field = `dictionary.ids[${index}]`;
      const id = idWidth === 1 ? reader.u8(field) : reader.u16(field);
      try {
        checkDictionaryId(id, dictionary.length, field);
      } catch (error) {
        error.partial = prefixPartial(nullFlags, dictionary, symbols);
        throw error;
      }
      symbols.push(id);
    }
  } else {
    const runCount = reader.u16('rle.runCount');
    runs = [];
    let totalLength = 0;
    for (let index = 0; index < runCount; index += 1) {
      const lengthField = `rle.runs[${index}].length`;
      const length = reader.u16(lengthField);
      if (length === 0) {
        throw new EncodingError('RLE_ZERO_LENGTH', `RLE run ${index} has length 0`, {
          field: lengthField,
          partial: prefixFromRuns(runs, nullFlags, dictionary),
        });
      }
      totalLength += length;
      if (totalLength > nonNullCount) {
        throw new EncodingError('RLE_RUN_OVERRUN',
          `RLE run ${index} cumulative length ${totalLength} exceeds ${nonNullCount} non-NULL rows in bitmap`,
          { field: lengthField, partial: prefixFromRuns(runs, nullFlags, dictionary) });
      }
      const idField = `rle.runs[${index}].id`;
      const id = idWidth === 1 ? reader.u8(idField) : reader.u16(idField);
      try {
        checkDictionaryId(id, dictionary.length, idField);
      } catch (error) {
        error.partial = prefixFromRuns(runs, nullFlags, dictionary);
        throw error;
      }
      runs.push({ length, id });
    }
    if (totalLength !== nonNullCount) {
      throw new EncodingError('RLE_RUN_COUNT_MISMATCH',
        `RLE run lengths sum to ${totalLength} but bitmap declares ${nonNullCount} non-NULL rows`,
        { field: 'rle.runs', partial: prefixFromRuns(runs, nullFlags, dictionary) });
    }
    symbols = expandRuns(runs);
  }

  const rows = materializeRows(nullFlags, dictionary, symbols);
  return { dictionary, nullFlags, symbols, runs, rows, warnings: [] };
}
