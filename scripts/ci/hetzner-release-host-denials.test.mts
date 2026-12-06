import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { ADAPTER_FAILURE_CODES, ADAPTER_FAILURE_VERBS, HOST_DENIAL_CODES, hostDenial } from './hetzner-release-host-denials.mts';

const require = createRequire(resolve('scripts/ci/hetzner-release-host-denials.test.mts'));
const O: typeof import('./hetzner-release-observe.mjs') = require('./hetzner-release-observe.mts');
test('published host denial codes are unique finite constants', () => {
  assert.equal(new Set(HOST_DENIAL_CODES).size, HOST_DENIAL_CODES.length);
  for (const code of HOST_DENIAL_CODES) assert.match(code, /^[a-z][a-z0-9-]{0,127}$/);
});

test('adapter diagnostic literals match the actual Python source contract', () => {
  const actual = JSON.parse(execFileSync('python3', ['-I', '-B', '-c',
    `import sys,json;sys.path.insert(0,${JSON.stringify(resolve('ops/release/hetzner'))});import adapter_denial as a;print(json.dumps([sorted(a.VERBS),sorted(a.CODES)]))`],
    { encoding: 'utf8' }));
  assert.deepEqual(actual, [[...ADAPTER_FAILURE_VERBS].sort(), [...ADAPTER_FAILURE_CODES].sort()]);
  assert.ok(ADAPTER_FAILURE_CODES.every(code => HOST_DENIAL_CODES.includes(code)));
});

test('adapter failure context reaches the normal release receipt without changing nonzero status', async () => {
  const detail = { verb: 'cohort-backend-release-evidence', code: 'operator-ci-job' };
  const response = { code: 1, stdout: Buffer.from(JSON.stringify({ denied: 'host-adapter-failed', adapter_failure: detail })) };
  let caught: unknown;
  try { await O.githubAuth(async () => response, 'a'.repeat(40), '123', 'b'.repeat(32), 'TEST_ONLY_NOT_A_CREDENTIAL_0000'); }
  catch (error) { caught = error; }
  assert.deepEqual(O.safeReleaseFailure('cohort-admit', caught), {
    step: 'cohort-admit', diagnostic: 'host-host-adapter-failed', adapter_failure: detail });
  assert.equal(response.code, 1);
  assert.equal(hostDenial({ ...response, code: 0 }), undefined);
  assert.equal(hostDenial({ ...response, code: 2 }), undefined);
});

test('malformed or unlisted diagnostic context is never copied into receipts', () => {
  for (const detail of [null, { verb: 'backup', code: 'TEST_PRIVATE_MARKER' },
    { verb: 'TEST_PRIVATE_MARKER', code: 'operator-info-time' },
    { verb: 'backup', code: 'operator-info-time', secret: 'TEST_PRIVATE_MARKER' },
    { verb: 'backup', code: 'disk-space' }]) {
    assert.deepEqual(hostDenial({ code: 1, stdout: Buffer.from(JSON.stringify({
      denied: 'host-adapter-failed', adapter_failure: detail })) }), { denied: 'host-adapter-failed' });
  }
  for (const raw of ['{', 'x'.repeat(4097), JSON.stringify({ denied: 'host-adapter-failed', secret: 'TEST_PRIVATE_MARKER' })])
    assert.equal(hostDenial({ code: 1, stdout: Buffer.from(raw) }), undefined);
});

test('a host denial is copied into receipts only when it is a listed constant', async () => {
  const lease = 'b'.repeat(32), token = 'TEST_ONLY_NOT_A_CREDENTIAL_0000', sha = 'a'.repeat(40);
  const denied = (reason: string) => async () => ({ code: 1, stdout: Buffer.from(JSON.stringify({ denied: reason })) });
  await assert.rejects(O.githubAuth(denied('disk-space'), sha, '123', lease, token),
    (error: unknown) => error instanceof Error && error.message === 'host-disk-space');
  await assert.rejects(O.githubAuth(denied('synthetic-unlisted-private-value'), sha, '123', lease, token),
    (error: unknown) => error instanceof Error && error.message === 'github-auth-denied');
});

test('wire denials retain strict key and UTF-8 validation', () => {
  const responses = [
    Buffer.from('{"denied":"host-adapter-failed","denied":"host-adapter-failed"}'),
    Buffer.from('{"denied":"host-adapter-failed","adapter_failure":{"verb":"backup","code":"operator-info-time","code":"operator-info-time"}}'),
    Buffer.concat([Buffer.from('{"denied":"host-adapter-failed","adapter_failure":{"verb":"backup","code":"'),
      Buffer.from([0xff]), Buffer.from('"}}')]),
  ];
  for (const stdout of responses) assert.equal(hostDenial({ code: 1, stdout }), undefined);
});
