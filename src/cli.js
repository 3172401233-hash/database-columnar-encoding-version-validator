#!/usr/bin/env node
// Command-line entry point for the encoding-version validator.
// Examples:
//   node src/cli.js validate
//   node src/cli.js validate --snapshot fixtures/catalog.snapshot.json --json
//   node src/cli.js query --column status
//   node src/cli.js migrate status --to 2
//   node src/cli.js events fixtures/query-events.sample.json

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildCatalogTable } from './fixture.js';
import { loadSnapshotFile, serializeTable } from './snapshot.js';
import { validateTable, formatReport } from './validator.js';
import { runQuery, analyzeEventLog } from './query.js';
import { migrateColumn } from './migration.js';
import { formatFailure } from './errors.js';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { _: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options[key] = next;
        index += 1;
      } else {
        options[key] = true;
      }
    } else {
      options._.push(token);
    }
  }
  return { command, options };
}

async function loadTable(options) {
  if (options.snapshot) {
    return loadSnapshotFile(resolve(options.snapshot));
  }
  return buildCatalogTable();
}

function printHelp() {
  process.stdout.write(`database-columnar-encoding-version-validator

Usage:
  node src/cli.js validate [--snapshot <path>] [--json]
  node src/cli.js query [--snapshot <path>] [--column <id>] [--interpret <1|2>]
  node src/cli.js migrate <columnId> --to <1|2> [--snapshot <path>] [--out <path>]
  node src/cli.js events <event-log.json> [--snapshot <path>]

All data is local in-repo fixtures/JSON; no real database is connected.
`);
}

async function commandValidate(options) {
  const table = await loadTable(options);
  const report = validateTable(table);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
  }
  return report.ok ? 0 : 1;
}

async function commandQuery(options) {
  const table = await loadTable(options);
  const spec = { columns: options.column ? [options.column] : null };
  if (options.limit) spec.limit = Number(options.limit);
  const interpretation = options.interpret ? Number(options.interpret) : 'metadata';
  const result = runQuery(table, spec, { interpretation });

  if (result.errors.length > 0) {
    process.stderr.write(`Query degraded with ${result.errors.length} chunk error(s):\n`);
    for (const failure of result.errors) process.stderr.write(`  ${formatFailure(failure)}\n`);
  }
  process.stdout.write(`${JSON.stringify({
    queryId: result.queryId,
    degraded: result.degraded,
    errorCount: result.errors.length,
    rows: result.rows.slice(0, 50),
  }, null, 2)}\n`);
  return result.errors.length > 0 ? 1 : 0;
}

async function commandMigrate(options, positional) {
  const columnId = positional[0] ?? options.column;
  const target = Number(options.to);
  if (!columnId || (target !== 1 && target !== 2)) {
    process.stderr.write('Usage: node src/cli.js migrate <columnId> --to <1|2>\n');
    return 2;
  }
  const table = await loadTable(options);
  const events = [];
  try {
    const { entry } = migrateColumn(table, columnId, target, { events });
    for (const event of events) {
      const { type, seq, at, columnId: column, ...payload } = event;
      process.stdout.write(`event ${type} column=${column} ${JSON.stringify(payload)}\n`);
    }
    process.stdout.write(
      `Committed atomic migration ${entry.fromVersion} -> ${entry.toVersion} for column ${columnId}\n`,
    );
  } catch (error) {
    for (const failure of error.failures ?? []) {
      process.stderr.write(`Migration failure: ${formatFailure({ ...failure, columnId })}\n`);
    }
    process.stderr.write(`${error.message}\n`);
    return 1;
  }

  if (options.out) {
    await writeFile(resolve(options.out), `${JSON.stringify(serializeTable(table), null, 2)}\n`, 'utf8');
    process.stdout.write(`Wrote migrated snapshot to ${resolve(options.out)}\n`);
  }

  const report = validateTable(table);
  process.stdout.write(`${formatReport(report)}\n`);
  return report.ok ? 0 : 1;
}

async function commandEvents(options, positional) {
  const eventPath = positional[0];
  if (!eventPath) {
    process.stderr.write('Usage: node src/cli.js events <event-log.json>\n');
    return 2;
  }
  const document = JSON.parse(await readFile(resolve(eventPath), 'utf8'));
  const events = Array.isArray(document) ? document : document.events ?? [];
  const table = await loadTable(options);
  const analysis = analyzeEventLog(table, events);
  process.stdout.write(
    `Consumed ${analysis.consumed.counts.chunkScan} chunk scans, ` +
      `${analysis.consumed.counts.chunkDecoded} decodes, ${analysis.consumed.counts.chunkError} errors\n`,
  );
  for (const assessment of analysis.assessments) {
    process.stdout.write(
      `- ${assessment.columnId}/${assessment.chunkId}: declared=v${assessment.declaredVersion} ` +
        `physical=v${assessment.physicalVersion ?? '?'} ${assessment.mismatch ? 'MISMATCH' : 'match'} ` +
        `event=${assessment.eventStatus} range=${JSON.stringify(assessment.decodableRange)}\n`,
    );
    if (assessment.error) {
      process.stdout.write(`    ${formatFailure(assessment.error)}\n`);
    }
  }
  for (const finding of analysis.findings) {
    process.stdout.write(
      `FINDING ${finding.severity.toUpperCase()} ${finding.code} @ ${finding.field ?? '-'}: ${finding.message}\n`,
    );
  }
  return analysis.ok ? 0 : 1;
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  try {
    let exitCode = 0;
    if (command === 'validate') exitCode = await commandValidate(options);
    else if (command === 'query') exitCode = await commandQuery(options);
    else if (command === 'migrate') exitCode = await commandMigrate(options, options._);
    else if (command === 'events') exitCode = await commandEvents(options, options._);
    else {
      printHelp();
      exitCode = command ? 2 : 0;
    }
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(`CLI error: ${error.message}\n${error.stack ?? ''}\n`);
    process.exitCode = 1;
  }
}

main();
