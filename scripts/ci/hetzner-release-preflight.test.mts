import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import type { Transport } from './hetzner-release-client.mjs';

const require = createRequire(resolve('scripts/ci/hetzner-release-preflight.test.mts'));
const A: typeof import('./hetzner-release-authority.mjs') = require('./hetzner-release-authority.mts');
const O: typeof import('./hetzner-release-observe.mjs') = require('./hetzner-release-observe.mts');
const P: typeof import('./hetzner-release-preflight.mts') = require('./hetzner-release-preflight.mts');
const sha = 'a'.repeat(40), run = '123', key = `${sha}-${run}`;
const image = 'sha256:' + 'b'.repeat(64), oldImage = 'sha256:' + 'c'.repeat(64);
const base = { machine_id: 'b28fc7b17042414386eb9b114046e50c', api_image: image, compose: image };
const backend = { machine_id: base.machine_id, compose: base.compose,
  environment: 'production-hetzner', latch: false, snapshot: image,
  active_image_ids: { api: image, 'jev-intelligence-worker': oldImage } };
const response = (value: unknown, code = 0) => ({ code, stdout: Buffer.from(JSON.stringify(value)) });
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function receipt(outcome: 'activated' | 'rolled-back') {
  const targets = ['api', 'jev-intelligence-worker', 'frontend'];
  const previous = Object.fromEntries(targets.map(service => [service, oldImage]));
  const root = `/var/lib/social-monitor-release/cohort/frontend/candidates/${key}/bundle`;
  const oldSources = { '/usr/share/nginx/public': '/trusted/old/public', '/usr/share/nginx/admin': '/trusted/old/admin',
    '/run/bootstrap/verify-static-release.sh': '/trusted/old/check.sh' };
  const current = { '/usr/share/nginx/public': `${root}/public`, '/usr/share/nginx/admin': `${root}/admin`,
    '/run/bootstrap/verify-static-release.sh': `/var/lib/social-monitor-release/cohort/verifiers/${key}.sh` };
  return { schema: 'social-monitor-cohort-release-receipt-v1', sha, ci_run_id: run,
    archive_sha256: image, image_id: image, scope: targets,
    frontend: { root, manifest_sha256: image, archive_sha256: image, archive_bytes: 1024, tree_sha256: image,
      authority: { sha, ci_run_id: run, ci_run_attempt: '1', artifact_id: '12',
        artifact_name: `frontend-candidate-${key}-1`, artifact_sha256: image, artifact_bytes: 2048 } },
    active_image_ids: outcome === 'activated' ? { ...previous, api: image, 'jev-intelligence-worker': image } : previous,
    previous_image_ids: previous, previous_revisions: { api: sha, 'jev-intelligence-worker': sha },
    target_container_ids: Object.fromEntries(targets.map((service, i) => [service, String(i + 1).repeat(64)])),
    active_sources: outcome === 'activated' ? current : oldSources, previous_sources: oldSources,
    active_releases: { public: sha, admin: sha }, active_frontend_tree_sha256: image, verifier_sha256: image,
    runtime_sha256: Object.fromEntries(targets.map(service => [service, image])), snapshot_sha256: image,
    compose_hash: image, compatibility: { fixture: 'private-evidence-not-for-output' },
    database: { fixture: 'private-evidence-not-for-output'.repeat(3000) }, backup: { fixture: 'synthetic' },
    outcome, timings: { started_at_ns: 100, finished_at_ns: 101 } };
}

test('automatic preflight observes two backend identities without guessing a transaction', async () => {
  const calls: string[] = [];
  const transport: Transport = async (wire, source) => {
    assert.equal(source, undefined); calls.push(wire); assert.equal(wire, 'backend-preflight');
    return response(backend);
  };
  const result = await P.observeReadonlyEvidence(transport, base, undefined, O.cohortReceipt);
  assert.deepEqual(calls, ['backend-preflight']);
  assert.deepEqual(result.backend, { status: 'observed', active_image_ids: backend.active_image_ids,
    snapshot: image, compose: image });
  assert.deepEqual(result.transaction, { status: 'unknown', diagnostic: 'transaction-not-specified' });
  assert.equal(result.cohort_reconciliation, 'not-performed');
});

test('known transaction reads only its two exact terminal receipts and emits bounded historical fields', async () => {
  const calls: string[] = [];
  const activated = receipt('activated'), rolledBack = receipt('rolled-back');
  const transport: Transport = async (wire, source) => {
    assert.equal(source, undefined); calls.push(wire);
    if (wire === 'backend-preflight') return response(backend);
    if (wire === `cohort-receipt ${key}`) return response(activated);
    assert.equal(wire, `cohort-receipt ${key}-rollback`); return response(rolledBack);
  };
  const result = await P.observeReadonlyEvidence(transport, base, key, O.cohortReceipt);
  assert.deepEqual(calls, ['backend-preflight', `cohort-receipt ${key}`, `cohort-receipt ${key}-rollback`]);
  assert.equal(result.transaction.status, 'receipts-observed');
  if (result.transaction.status !== 'receipts-observed') assert.fail('known transaction');
  assert.equal(result.transaction.id, key);
  assert.equal(result.transaction.current_state, 'unknown');
  for (const [observed, value] of [[result.transaction.activated, activated],
    [result.transaction.rolled_back, rolledBack]] as const) {
    assert.deepEqual(observed, { status: 'recorded', outcome: value.outcome,
      receipt_sha256: digest(response(value).stdout), image_id: image, active_image_ids: value.active_image_ids,
      active_frontend_tree_sha256: image });
  }
  const output = JSON.stringify(result);
  assert.ok(response(activated).stdout.length > 65536);
  assert.ok(Buffer.byteLength(output) < 4096);
  for (const forbidden of ['private-evidence-not-for-output', 'database', 'backup', 'compatibility', '/trusted/'])
    assert.ok(!output.includes(forbidden), forbidden);
});

test('missing, denied or uncertain observations remain unknown without retries or host-state inference', async () => {
  for (const [reply, diagnostic] of [
    [response({ denied: 'invalid-host-state' }, 1), 'host-invalid-host-state'],
    [response({ denied: 'exact-transition-unfinished' }, 1), 'host-exact-transition-unfinished'],
    [response({ denied: 'private-provider-text' }, 1), 'host-denied'],
    [response({ private: 'private-provider-text' }, 1), 'host-denied'],
    [response({ private: 'private-provider-text' }, 255), 'transport-uncertain'],
    [{ ...response({}, 255), diagnostic: 'publickey' as const }, 'ssh-publickey'],
  ] as const) {
    let calls = 0;
    const result = await P.observeReadonlyEvidence(async () => { calls++; return reply; }, base, key, O.cohortReceipt);
    assert.equal(calls, 3);
    assert.deepEqual(result.backend, { status: 'unknown', diagnostic });
    if (result.transaction.status !== 'receipts-observed') assert.fail('known transaction');
    assert.deepEqual(result.transaction.activated, { status: 'unknown', diagnostic });
    assert.deepEqual(result.transaction.rolled_back, { status: 'unknown', diagnostic });
    assert.equal(result.transaction.current_state, 'unknown');
    assert.ok(!JSON.stringify(result).includes('private-provider-text'));
  }
});

test('backend response shape, current API binding and immutable worker identity are checked', async () => {
  for (const change of [
    { active_image_ids: { api: oldImage, 'jev-intelligence-worker': oldImage } },
    { compose: oldImage }, { machine_id: 'another-host' }, { latch: true }, { extra: true },
    { active_image_ids: { ...backend.active_image_ids, 'jev-intelligence-worker': `${oldImage}\n` } },
    { active_image_ids: { ...backend.active_image_ids, frontend: image } },
  ]) {
    const result = await P.observeReadonlyEvidence(async () => response({ ...backend, ...change }),
      base, undefined, O.cohortReceipt);
    assert.equal(result.backend.status, 'unknown');
  }
  const changed = await P.observeReadonlyEvidence(async () => response({ ...backend, compose: oldImage }),
    base, undefined, O.cohortReceipt);
  assert.deepEqual(changed.backend, { status: 'unknown', diagnostic: 'backend-observation-changed' });
});

test('terminal records must pass the existing complete receipt validator and exact transaction binding', async () => {
  for (const change of [
    { sha: 'c'.repeat(40) }, { ci_run_id: '124' }, { outcome: 'starting' },
    { scope: ['api'] }, { backup: {} }, { private_extra: 'private-provider-text' },
    { active_image_ids: { api: oldImage, 'jev-intelligence-worker': image, frontend: oldImage } },
  ]) {
    const transport: Transport = async wire => wire === 'backend-preflight' ? response(backend)
      : response({ ...receipt('activated'), ...change });
    const result = await P.observeReadonlyEvidence(transport, base, key, O.cohortReceipt);
    if (result.transaction.status !== 'receipts-observed') assert.fail('known transaction');
    assert.deepEqual(result.transaction.activated, { status: 'unknown', diagnostic: 'invalid-response' });
    assert.equal(result.transaction.rolled_back.status, 'unknown');
  }
});

test('oversized or malformed replies and transport exceptions never leak raw data or trigger writes', async () => {
  for (const [maximum, transactionId] of [[65536, undefined], [2 * 1024 * 1024, key]] as const) {
    const calls: string[] = [];
    const transport: Transport = async wire => {
      calls.push(wire);
      if (transactionId && wire === 'backend-preflight') return response(backend);
      return { code: 0, stdout: Buffer.alloc(maximum + 1, ' ') };
    };
    const result = await P.observeReadonlyEvidence(transport, base, transactionId, O.cohortReceipt);
    assert.equal(calls.length, transactionId ? 3 : 1);
    if (result.transaction.status === 'receipts-observed') {
      assert.deepEqual(result.transaction.activated, { status: 'unknown', diagnostic: 'json-size' });
    } else assert.deepEqual(result.backend, { status: 'unknown', diagnostic: 'json-size' });
  }
  for (const transport of [
    async () => ({ code: 0, stdout: Buffer.from('private-provider-text') }),
    async () => { throw new Error('private-provider-text'); },
  ]) {
    const result = await P.observeReadonlyEvidence(transport, base, key, O.cohortReceipt);
    assert.equal(result.backend.status, 'unknown');
    assert.ok(!JSON.stringify(result).includes('private-provider-text'));
  }
});

test('transaction observation is explicit, exact and accepted only for owner preflight', async () => {
  const event = (action = 'preflight', transaction: unknown = key) => ({ repository: { full_name: A.REPOSITORY },
    inputs: { ci_run_id: run, action, rollback_sha: '', preflight_transaction_id: transaction } });
  const trigger = (payload: unknown) => A.releaseTrigger('manual', payload, 'workflow_dispatch',
    '777genius', A.REPOSITORY, 'refs/heads/main');
  assert.deepEqual(trigger(event()), { run, lane: 'preflight', preflightTransactionId: key });
  assert.deepEqual(trigger(event('activate', '')), { run, lane: 'activate' });
  assert.deepEqual(trigger(event('preflight', '')), { run, lane: 'preflight' });
  assert.deepEqual(A.releaseTrigger('manual', { repository: { full_name: A.REPOSITORY }, action: 'completed',
    workflow_run: { id: 123, event: 'push', head_branch: 'main', conclusion: 'success' },
    inputs: event().inputs }, 'workflow_run', '777genius', A.REPOSITORY, 'refs/heads/main'),
  { run, lane: 'preflight' });
  assert.throws(() => trigger(event('activate')), /preflight-transaction-id/u);
  for (const invalid of ['', `${key}\n`, `${key}-rollback`, `${key} extra`, `${sha}-0`, `${sha}-01`,
    `${sha}-1234567890123456`, `${sha.toUpperCase()}-${run}`, true, null]) {
    if (invalid !== '') assert.throws(() => trigger(event('preflight', invalid)), /preflight-transaction-id/u);
    let called = false;
    await assert.rejects(P.observeReadonlyEvidence(async () => { called = true; return response(backend); },
      base, invalid as string, O.cohortReceipt), /preflight-transaction-id/u);
    assert.equal(called, false);
  }
  for (const action of ['recover-backend', 'recover-cohort'] as const) {
    const payload = event(action, ''); payload.inputs.rollback_sha = sha;
    assert.deepEqual(O.recoveryTrigger('manual', payload, 'workflow_dispatch', '777genius', A.REPOSITORY,
      'refs/heads/main', action), { sha, run });
    payload.inputs.preflight_transaction_id = key;
    assert.throws(() => O.recoveryTrigger('manual', payload, 'workflow_dispatch', '777genius', A.REPOSITORY,
      'refs/heads/main', action), /recovery-trigger/u);
  }
});
