// JSON snapshot (de)serialisation. Block bytes travel as base64 so fixtures are
// inspectable and version-controlled while still going through the exact same
// decoder path as in-memory tables. Local file format only; no database access.

import { readFile } from 'node:fs/promises';

function cloneBlock(block) {
  return {
    compression: block.compression ?? 'none',
    data: block.data instanceof Uint8Array ? Buffer.from(block.data) : Buffer.from(block.data ?? []),
  };
}

export function serializeTable(table) {
  return {
    format: 'columnar-encoding-validator-snapshot',
    formatVersion: 1,
    name: table.name,
    rowCount: table.rowCount ?? null,
    columns: table.columns.map((column) => ({
      id: column.id,
      name: column.name,
      dataType: column.dataType ?? 'string',
      encodingVersion: column.encodingVersion,
      chunks: column.chunks.map((chunk) => ({
        id: chunk.id,
        range: chunk.range ?? null,
        rowCount: chunk.rowCount,
        encoding: chunk.encoding,
        compression: chunk.compression ?? null,
        blocks: chunk.blocks.map((block) => ({
          compression: block.compression ?? 'none',
          dataBase64: Buffer.from(block.data).toString('base64'),
        })),
      })),
    })),
  };
}

export function loadSnapshotDocument(document) {
  const raw = typeof document === 'string' ? JSON.parse(document) : document;
  if (!raw || !Array.isArray(raw.columns)) {
    throw new Error('Invalid snapshot: expected an object with a columns array');
  }
  return {
    name: raw.name ?? 'snapshot',
    rowCount: raw.rowCount ?? null,
    columns: raw.columns.map((column) => ({
      id: column.id,
      name: column.name ?? column.id,
      dataType: column.dataType ?? 'string',
      encodingVersion: Number(column.encodingVersion),
      chunks: (column.chunks ?? []).map((chunk) => ({
        id: chunk.id,
        range: chunk.range ?? null,
        rowCount: chunk.rowCount,
        encoding: chunk.encoding,
        compression: chunk.compression ?? null,
        blocks: (chunk.blocks ?? []).map((block) => ({
          compression: block.compression ?? 'none',
          data: Buffer.from(block.dataBase64 ?? '', 'base64'),
        })),
      })),
    })),
  };
}

export async function loadSnapshotFile(path) {
  const text = await readFile(path, 'utf8');
  return loadSnapshotDocument(text);
}

export { cloneBlock };
