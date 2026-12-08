// Regenerate fixtures/catalog.snapshot.json from the in-process encoder.
// Run with: node scripts/build-fixture.mjs (or npm run build:fixture)

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogTable } from '../src/fixture.js';
import { serializeTable } from '../src/snapshot.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const table = buildCatalogTable();
const document = serializeTable(table);

await mkdir(resolve(root, 'fixtures'), { recursive: true });
const outputPath = resolve(root, 'fixtures/catalog.snapshot.json');
await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

const chunkCount = document.columns.reduce((sum, column) => sum + column.chunks.length, 0);
const blockCount = document.columns.reduce((sum, column) =>
  sum + column.chunks.reduce((inner, chunk) => inner + chunk.blocks.length, 0), 0);
console.log(`Wrote ${outputPath}: ${document.columns.length} columns, ${chunkCount} chunks, ${blockCount} blocks`);
