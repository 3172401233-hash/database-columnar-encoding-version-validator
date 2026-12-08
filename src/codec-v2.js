// New layout v2 body:
//   dictionary section : same u16 framing, but canonical (unique, UTF-8 sorted)
//   NULL bitmap        : ceil(rowCount/8) bytes, LSB-first, present when any NULL
//   dictionary IDs     : unsigned LEB128 varint
//   RLE runs           : varint runCount; each run = varint length + varint ID
// A non-canonical dictionary is tolerated but produces a structured warning.

import { BIT_ORDER, bitmapByteCount, packBitmap, unpackBitmap, nullRowsFromFlags } from './bitmap.js';
import {
  canonicalDictionary,
  readDictionarySection,
  writeDictionarySection,
  checkDictionaryId,
  expandRuns,
  materializeRows,
  prefixPartial,
} from './codec-shared.js';
import { EncodingError } from './errors.js';

function dictionaryCanonicalWarning(dictionary) {
  const canonical = canonicalDictionary(dictionary, 2);
  const isCanonical = dictionary.length === canonical.length &&
    dictionary.every((value, index) => value === canonical[index]);
  if (isCanonical) return null;
  return {
    code: 'DICTIONARY_NOT_CANONICAL',
    field: 'dictionary',
    message: 'v2 dictionary is not deduplicated/UTF-8 sorted; chunk was probably written by the legacy encoder',
  };
}

export function encodeBodyV2(writer, plan) {
  writeDictionarySection(writer, plan.dictionary);

  if (plan.nullFlags.some(Boolean)) {
    writer.bytes(packBitmap(plan.rowCount, nullRowsFromFlags(plan.nullFlags), BIT_ORDER.LSB));
  }

  if (plan.encoding === 'dictionary') {
    plan.symbols.forEach((id, index) => {
      checkDictionaryId(id, plan.dictionary.length, `dictionary.ids[${index}]`);
      writer.varint(id);
    });
    return;
  }

  writer.varint(plan.runs.length);
  plan.runs.forEach((run, index) => {
    const lengthField = `rle.runs[${index}].length`;
    if (!Number.isInteger(run.length) || run.length <= 0) {
      throw new EncodingError('RLE_ZERO_LENGTH',
        `RLE run ${index} has invalid length ${run.length}`, { field: lengthField });
    }
    writer.varint(run.length);
    checkDictionaryId(run.id, plan.dictionary.length, `rle.runs[${index}].id`);
    writer.varint(run.id);
  });
}

function prefixFromRuns(runs, nullFlags, dictionary) {
  return prefixPartial(nullFlags, dictionary, expandRuns(runs));
}

export function decodeBodyV2(reader, header) {
  const dictionary = readDictionarySection(reader);
  const warnings = [];
  const warning = dictionaryCanonicalWarning(dictionary);
  if (warning) warnings.push(warning);

  let nullFlags;
  if (header.hasBitmap) {
    const bitmapBytes = reader.bytes(bitmapByteCount(header.rowCount), 'nullBitmap');
    nullFlags = unpackBitmap(bitmapBytes, header.rowCount, BIT_ORDER.LSB);
  } else {
    nullFlags = new Array(header.rowCount).fill(false);
  }
  const nonNullCount = nullFlags.reduce((count, isNull) => count + (isNull ? 0 : 1), 0);

  let symbols;
  let runs = null;

  if (header.encoding === 'dictionary') {
    symbols = [];
    for (let index = 0; index < nonNullCount; index += 1) {
      const field = `dictionary.ids[${index}]`;
      const id = reader.varint(field);
      try {
        checkDictionaryId(id, dictionary.length, field);
      } catch (error) {
        error.partial = prefixPartial(nullFlags, dictionary, symbols);
        throw error;
      }
      symbols.push(id);
    }
  } else {
    const runCount = reader.varint('rle.runCount');
    runs = [];
    let totalLength = 0;
    for (let index = 0; index < runCount; index += 1) {
      const lengthField = `rle.runs[${index}].length`;
      const length = reader.varint(lengthField);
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
      const id = reader.varint(idField);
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
  return { dictionary, nullFlags, symbols, runs, rows, warnings };
}
