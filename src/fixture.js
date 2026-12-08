// Deterministic local fixture table ("catalog") reproducing the production
// incident described in the migration brief:
//
//   region : metadata v1, physical v1 -> healthy legacy column
//   status : metadata v2, physical v1 -> NON-ATOMIC version flip; the new query
//            layer interprets legacy bytes as v2:
//              - status-a: 200-entry legacy dictionary + u8 IDs; ID 199 (0xC7)
//                reads as a LEB128 continuation and becomes ID 327, outside the
//                dictionary ("a value treated as the wrong dictionary ID").
//              - status-b: legacy MSB-first NULL bitmap with a NULL at local row
//                1 (byte 0x40); v2 LSB-first reading moves it to local row 6 and
//                the compact symbol stream re-interleaves against wrong rows.
//   tier   : metadata v2, physical v2 -> healthy new column (canonical dict,
//            LSB bitmap, varint/RLE).
//
// All bytes are generated in-process; there is no database or network access.

import { createChunk } from './chunk-format.js';

const STATUS_DICTIONARY = Array.from({ length: 200 }, (_, index) => `status-${index}`);
// Third symbol (index 2) is legacy ID 199 = 0xC7, forcing a LEB128 continuation
// when a v2 decoder reads the fixed-u8 legacy ID stream.
const STATUS_A_IDS = [0, 5, 199, 2, 7, 1, 3, 0, 4, 2, 1, 5, 0, 3, 2, 4];

const STATUS_B_DICTIONARY = ['open', 'new', 'closed', 'archived'];
const STATUS_B_ROWS = [
  'open', null, 'new', 'closed', 'archived',
  'open', 'new', 'closed', 'archived',
  'open', 'new', 'closed', 'archived', 'open',
];

const REGION_DICTIONARY = ['east', 'west', 'north', 'south'];

function buildRegionChunks() {
  const region0Nulls = new Set([0, 7, 8]);
  const region0Rows = [];
  for (let row = 0; row < 16; row += 1) {
    region0Rows.push(region0Nulls.has(row) ? null : REGION_DICTIONARY[row % 4]);
  }
  const region0 = createChunk({
    id: 'region-0',
    range: { start: 0, end: 16 },
    encoding: 'dictionary',
    rows: region0Rows,
    version: 1,
    dictionary: REGION_DICTIONARY,
    compression: 'deflate',
    blockCount: 2,
  });

  const region1Rows = [
    'east', 'east', 'east', 'east', null,
    'west', 'west', 'west', 'west',
    'north', 'north', 'north', 'north',
    null,
  ];
  const region1 = createChunk({
    id: 'region-1',
    range: { start: 16, end: 30 },
    encoding: 'rle',
    rows: region1Rows,
    version: 1,
    dictionary: REGION_DICTIONARY,
    compression: 'deflate',
  });

  return [region0, region1];
}

function buildStatusChunks() {
  const statusA = createChunk({
    id: 'status-a',
    range: { start: 0, end: 16 },
    encoding: 'dictionary',
    rows: STATUS_A_IDS.map((id) => STATUS_DICTIONARY[id]),
    version: 1,
    dictionary: STATUS_DICTIONARY,
    compression: 'deflate',
  });

  const statusB = createChunk({
    id: 'status-b',
    range: { start: 16, end: 30 },
    encoding: 'dictionary',
    rows: STATUS_B_ROWS,
    version: 1,
    dictionary: STATUS_B_DICTIONARY,
    compression: 'deflate',
  });

  return [statusA, statusB];
}

function buildTierChunks() {
  const tierCycle = ['bronze', 'gold', 'silver'];
  const tier0Nulls = new Set([2, 15]);
  const tier0Rows = [];
  for (let row = 0; row < 16; row += 1) {
    tier0Rows.push(tier0Nulls.has(row) ? null : tierCycle[row % 3]);
  }
  const tier0 = createChunk({
    id: 'tier-0',
    range: { start: 0, end: 16 },
    encoding: 'dictionary',
    rows: tier0Rows,
    version: 2,
    compression: 'deflate',
  });

  const tier1Rows = [
    ...Array.from({ length: 8 }, () => 'gold'),
    ...Array.from({ length: 6 }, () => 'silver'),
  ];
  const tier1 = createChunk({
    id: 'tier-1',
    range: { start: 16, end: 30 },
    encoding: 'rle',
    rows: tier1Rows,
    version: 2,
    compression: 'deflate',
  });

  return [tier0, tier1];
}

export function buildCatalogTable() {
  return {
    name: 'catalog',
    rowCount: 30,
    description: 'Local fixture: mixed v1/v2 column encodings with a non-atomic status metadata flip.',
    columns: [
      {
        id: 'region',
        name: 'region',
        dataType: 'string',
        encodingVersion: 1,
        chunks: buildRegionChunks(),
      },
      {
        id: 'status',
        name: 'status',
        dataType: 'string',
        encodingVersion: 2,
        chunks: buildStatusChunks(),
      },
      {
        id: 'tier',
        name: 'tier',
        dataType: 'string',
        encodingVersion: 2,
        chunks: buildTierChunks(),
      },
    ],
  };
}

export const CATALOG_EXPECTED = Object.freeze({
  statusAErrorField: 'dictionary.ids[2]',
  statusAErrorId: 327,
  statusBPhysicalNullRows: [1],
  statusBQueryNullRows: [6],
});
