import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('preliminary gateway maintenance contracts run without production inputs', () => {
  const result = spawnSync('python3', ['-I', '-B', '-m', 'unittest', 'discover',
    '-s', 'ops/deploy/preliminary-web-admission', '-p', 'test_*.py', '-v'], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
