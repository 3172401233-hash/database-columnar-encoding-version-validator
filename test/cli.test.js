import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = resolve(root, 'src/cli.js');

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: root, encoding: 'utf8', timeout: 30000,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: error.status ?? 1,
      stdout: error.stdout?.toString() ?? '',
      stderr: error.stderr?.toString() ?? '',
    };
  }
}

describe('command line interface', () => {
  test('validate prints the localized incident and exits non-zero', () => {
    const result = runCli(['validate']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /status-a/);
    assert.match(result.stdout, /dictionary\.ids\[2\]/);
    assert.match(result.stdout, /NULL_BITMAP_MISINTERPRETED/);
    assert.match(result.stdout, /ENCODING_VERSION_MISMATCH/);
  });

  test('query --column status reports chunk and field on stderr and exits non-zero', () => {
    const result = runCli(['query', '--column', 'status']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /column=status/);
    assert.match(result.stderr, /chunk=status-a/);
    assert.match(result.stderr, /field=dictionary\.ids\[2\]/);
  });

  test('events consumes the sample log and localizes status-b mismatch', () => {
    const result = runCli(['events', 'fixtures/query-events.sample.json']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Consumed 6 chunk scans/);
    assert.match(result.stdout, /status-b/);
    assert.match(result.stdout, /ENCODING_VERSION_MISMATCH/);
  });

  test('migrate status --to 2 repairs the in-memory catalog and validation exits zero', () => {
    const result = runCli(['migrate', 'status', '--to', '2']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Committed atomic migration/);
    assert.match(result.stdout, /0 errors/);
    assert.match(result.stdout, /status-a rows\[0,16\).*match :: query-decode OK/);
  });

  test('unknown command prints help and exits with usage code', () => {
    const result = runCli(['nope']);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /Usage:/);
  });
});
