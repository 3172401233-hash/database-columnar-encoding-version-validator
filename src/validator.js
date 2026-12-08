// Table-level validation: inspect every column/chunk and aggregate findings
// with per-column and global summaries.

import { inspectChunk } from './decoder.js';

export function validateTable(table, options = {}) {
  const columns = (table.columns ?? []).map((column) => {
    const chunks = (column.chunks ?? []).map((chunk) => inspectChunk(column, chunk, options));
    const findings = chunks.flatMap((report) => report.findings.map((finding) => ({
      ...finding,
      columnId: column.id,
      columnName: column.name,
      chunkId: report.chunkId,
    })));
    const errorCount = findings.filter((finding) => finding.severity === 'error').length;
    return {
      id: column.id,
      name: column.name,
      dataType: column.dataType ?? 'string',
      encodingVersion: column.encodingVersion,
      chunkCount: chunks.length,
      mismatchedChunks: chunks.filter((report) => report.versionMismatch).length,
      failedQueryChunks: chunks.filter((report) => !report.queryView.ok).length,
      errorCount,
      warningCount: findings.filter((finding) => finding.severity === 'warning').length,
      chunks,
      findings,
      ok: errorCount === 0,
    };
  });

  const allFindings = columns.flatMap((column) => column.findings);
  return {
    table: table.name ?? 'unnamed',
    rowCount: table.rowCount ?? null,
    columns,
    findings: allFindings,
    ok: allFindings.every((finding) => finding.severity !== 'error'),
    summary: {
      columns: columns.length,
      chunks: columns.reduce((sum, column) => sum + column.chunkCount, 0),
      errors: allFindings.filter((finding) => finding.severity === 'error').length,
      warnings: allFindings.filter((finding) => finding.severity === 'warning').length,
      mismatchedChunks: columns.reduce((sum, column) => sum + column.mismatchedChunks, 0),
      failedQueryChunks: columns.reduce((sum, column) => sum + column.failedQueryChunks, 0),
    },
  };
}

export function formatReport(report) {
  const lines = [];
  lines.push(`Table: ${report.table} (rowCount=${report.rowCount ?? '?'})`);
  lines.push(`Summary: ${report.summary.chunks} chunks, ${report.summary.errors} errors, ` +
    `${report.summary.warnings} warnings, ${report.summary.mismatchedChunks} version-mismatched, ` +
    `${report.summary.failedQueryChunks} query-decode failures`);
  for (const column of report.columns) {
    lines.push('');
    lines.push(`Column ${column.id} (${column.name}, ${column.dataType}) metadata encoding v${column.encodingVersion} ` +
      `-> ${column.chunkCount} chunk(s), ${column.errorCount} error(s)`);
    for (const chunk of column.chunks) {
      const range = chunk.range ? ` rows[${chunk.range.start},${chunk.range.end})` : '';
      const status = chunk.queryView.ok
        ? 'query-decode OK'
        : `query-decode FAIL (${chunk.queryView.error.code} at ${chunk.queryView.error.field})`;
      lines.push(`  - ${chunk.chunkId}${range} [${chunk.encoding}] declared=v${chunk.declaredVersion} ` +
        `physical=v${chunk.physicalVersion ?? '?'} ${chunk.versionMismatch ? 'MISMATCH' : 'match'} :: ${status}`);
      for (const finding of chunk.findings) {
        lines.push(`      ${finding.severity.toUpperCase()} ${finding.code} @ ${finding.field ?? '-'}: ${finding.message}`);
      }
    }
  }
  return lines.join('\n');
}
