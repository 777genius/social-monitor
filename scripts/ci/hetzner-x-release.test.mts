import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { command, sshArgs } from './hetzner-release-client.mjs';
import { request, xArtifact, converge, hostCall, refreshReceipt, verifyReceipt, releaseReceipt } from './hetzner-x-release.mts';
import type { Authority } from './hetzner-release-authority.mts';

const sha = 'a'.repeat(40), run = '123', digest = 'sha256:' + 'b'.repeat(64);
const env = { HETZNER_RELEASE_MODE: 'manual', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_ACTOR: '777genius', GITHUB_REPOSITORY: '777genius/social-monitor', GITHUB_REF: 'refs/heads/main' };
const event = { repository: { full_name: env.GITHUB_REPOSITORY },
  inputs: { source_sha: sha, ci_run_id: run, action: 'session-refresh', username: 'fixture_handle' } };
const admittedArtifact = { image_id: digest, archive_sha256: 'sha256:' + 'd'.repeat(64), ci_run_attempt: '2' };
const terminal = { schema: 'social-monitor-x-release-receipt-v1', sha, ci_run_id: run, ...admittedArtifact,
  admission_sha256: 'sha256:' + 'e'.repeat(64), scope: ['social-x-collector'], container_id: 'c'.repeat(64),
  active_image_id: digest, previous_image_id: 'sha256:' + 'f'.repeat(64),
  database: { relative: 'state.db', device: 1, inode: 123 }, runtime_sha256: digest, snapshot_sha256: digest,
  outcome: 'activated', started_at_ns: 1_800_000_000_000_000_000 };

test('X requires explicit manual owner intent and never joins an automatic cohort', () => {
  assert.equal(request(event, env).username, 'fixture_handle');
  for (const altered of [{ ...env, GITHUB_EVENT_NAME: 'workflow_run' }, { ...env, GITHUB_ACTOR: 'other' },
    { ...env, GITHUB_REF: 'refs/heads/feature' }, { ...env, HETZNER_RELEASE_MODE: 'preflight' }])
    assert.throws(() => request(event, altered));
  for (const username of ['@fixture', 'fixture;id', 'fixture\n', '../fixture', 'x'.repeat(16)])
    assert.throws(() => request({ ...event, inputs: { ...event.inputs, username } }, env));
  assert.throws(() => request({ ...event, inputs: { ...event.inputs, action: 'activate' } }, env));
  const workflow = readFileSync('.github/workflows/hetzner-x-release.yml', 'utf8');
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /workflow_run:|\bpush:/u);
  assert.match(workflow, /group: social-monitor-hetzner-production/u);
  assert.match(workflow, /environment: production-hetzner/u);
  assert.match(workflow, /persist-credentials: false/u);
});

test('X accepts an absent optional username only for non-refresh intents', () => {
  for (const action of ['activate', 'verify', 'rollback', 'recover']) {
    const inputs = { source_sha: sha, ci_run_id: run, action };
    assert.deepEqual(request({ ...event, inputs }, env), { sha, run, action, username: '' });
    assert.equal(request({ ...event, inputs: { ...inputs, username: '' } }, env).username, '');
    for (const username of ['fixture_handle', null, undefined, ' '])
      assert.throws(() => request({ ...event, inputs: { ...inputs, username } }, env));
    assert.throws(() => request({ ...event, inputs: { ...inputs, extra: '' } }, env));
  }
  const inputs = { source_sha: sha, ci_run_id: run, action: 'session-refresh' };
  for (const candidate of [inputs, { ...inputs, username: '' }, { ...inputs, username: undefined }])
    assert.throws(() => request({ ...event, inputs: candidate }, env));
  assert.equal(request(event, env).username, 'fixture_handle');
  assert.throws(() => request({ ...event, inputs: { ...event.inputs, extra: '' } }, env));
});

test('X SSH grammar admits one known command and refuses arbitrary exec and whitespace', () => {
  assert.equal(command('x-session-refresh', [sha, run, 'fixture_handle', '456']),
    `x-session-refresh ${sha} ${run} fixture_handle 456`);
  assert.equal(command('x-recover', [sha, run]), `x-recover ${sha} ${run}`);
  assert.throws(() => command('x-recover', [sha, run, 'rollback']));
  for (const verb of ['x-exec', 'x-reset', 'x-replay', 'x-shell']) assert.throws(() => command(verb));
  for (const bad of ['456\n', '--shell', '456 extra'])
    assert.throws(() => command('x-session-refresh', [sha, run, 'fixture_handle', bad]));
  const config = { host: 'fixture.invalid', port: 22, user: 'sm-release' as const,
    private_key: '/fixture/key', known_hosts: '/fixture/hosts' };
  assert.equal(sshArgs(config, command('x-verify', [sha, run])).at(-1), `x-verify ${sha} ${run}`);
});

test('X artifact binds attempt source repository size and digest', async () => {
  const base: Authority = { sha, run, attempt: 2, workflow: '1', jobs: [], artifact: '1',
    artifactName: 'api', artifactDigest: digest, artifactBytes: 1 };
  const row = { id: 42, name: 'x-collector-image-123-2', expired: false, digest, size_in_bytes: 1024,
    workflow_run: { id: 123, head_sha: sha, head_branch: 'main', repository_id: 7, head_repository_id: 7 } };
  const get = async (suffix: string) => suffix === '' ? { id: 7 }
    : { total_count: 1, artifacts: [row] };
  assert.deepEqual(await xArtifact(get, base), { id: '42', bytes: 1024, digest });
  for (const change of [{ name: 'x-collector-image-123-3' }, { expired: true },
    { size_in_bytes: 10_000_000_001 }, { workflow_run: { ...row.workflow_run, head_sha: 'f'.repeat(40) } },
    { workflow_run: { ...row.workflow_run, head_repository_id: 8 } }]) {
    const changed = async (suffix: string) => suffix === '' ? { id: 7 }
      : { total_count: 1, artifacts: [{ ...row, ...change }] };
    await assert.rejects(xArtifact(changed, base));
  }
});

test('interrupted transport is never replayed or silently rolled back', async () => {
  let calls = 0;
  await assert.rejects(converge({ sha, run, action: 'activate', username: '' }, async () => {
    calls++; throw new Error('synthetic unknown transport');
  }));
  assert.equal(calls, 1);
  const result = await converge({ sha, run, action: 'rollback', username: '' }, async wire => {
    assert.equal(wire, `x-rollback ${sha} ${run}`);
    return { code: 0, stdout: Buffer.from(JSON.stringify({ ...terminal,
      outcome: 'rolled-back', active_image_id: terminal.previous_image_id })) };
  });
  assert.equal(result.outcome, 'rolled-back');
});

test('recovery resumes either journaled direction through the host without starting a new activation', async () => {
  const req = { sha, run, action: 'recover' as const, username: '' };
  for (const outcome of ['activated', 'rolled-back']) {
    const recorded = { ...terminal, outcome,
      active_image_id: outcome === 'rolled-back' ? terminal.previous_image_id : terminal.image_id };
    const calls: string[] = [];
    const result = await converge(req, async wire => {
      calls.push(wire);
      return { code: 0, stdout: Buffer.from(JSON.stringify(recorded)) };
    });
    assert.deepEqual(calls, [`x-recover ${sha} ${run}`]);
    assert.equal(result.outcome, outcome);
    assert.equal(result.active_image_id, recorded.active_image_id);
    assert.throws(() => releaseReceipt({ ...recorded, active_image_id:
      outcome === 'rolled-back' ? terminal.image_id : terminal.previous_image_id }, req));
  }
  assert.throws(() => releaseReceipt({ ...terminal, outcome: 'prepared' }, req));
  assert.throws(() => releaseReceipt({ ...terminal, ci_run_id: '124' }, req));
});

test('recovery stops after an unstarted admission or unknown transport and never provisions or retries', async () => {
  const req = { sha, run, action: 'recover' as const, username: '' };
  for (const unavailable of ['admitted-only', 'lost-response']) {
    const calls: string[] = [];
    await assert.rejects(converge(req, async wire => {
      calls.push(wire);
      if (unavailable === 'lost-response') throw new Error('synthetic unknown transport');
      return { code: 1, stdout: Buffer.from(JSON.stringify({ denied: 'x-recover-unstarted' })) };
    }), unavailable === 'admitted-only' ? { code: 'x-recover-unstarted' } : /synthetic unknown transport/u);
    assert.deepEqual(calls, [`x-recover ${sha} ${run}`]);
  }
});

test('terminal release receipts require complete typed bindings and the activation artifact without retry', async () => {
  const req = { sha, run, action: 'activate' as const, username: '' };
  const receive = (value: unknown) => async () => ({ code: 0, stdout: Buffer.from(JSON.stringify(value)) });
  assert.equal((await converge(req, receive(terminal), admittedArtifact)).outcome, 'activated');
  assert.equal(releaseReceipt(terminal, { ...req, action: 'recover' }).outcome, 'activated');
  const malformed: unknown[] = [{}, { schema: terminal.schema, sha, ci_run_id: run,
    outcome: 'activated', scope: terminal.scope }];
  for (const key of Object.keys(terminal)) {
    const missing: Record<string, unknown> = { ...terminal }; delete missing[key]; malformed.push(missing);
  }
  for (const change of [{ sha: 'f'.repeat(40) }, { ci_run_id: '124' }, { scope: ['api'] },
    { container_id: null }, { admission_sha256: null }, { runtime_sha256: 'unknown' },
    { snapshot_sha256: null }, { started_at_ns: true }, { started_at_ns: 1.5 }, { started_at_ns: 0 },
    { ci_run_attempt: '3' }, { archive_sha256: digest },
    { image_id: terminal.previous_image_id, active_image_id: terminal.previous_image_id },
    { active_image_id: terminal.previous_image_id }, { database: { relative: '../state.db', device: 1, inode: 123 } },
    { database: { ...terminal.database, inode: null } }, { extra: 'unknown' }]) malformed.push({ ...terminal, ...change });
  for (const value of malformed) {
    let calls = 0;
    await assert.rejects(converge(req, async () => { calls++; return receive(value)(); }, admittedArtifact));
    assert.equal(calls, 1);
  }
  await assert.rejects(converge({ ...req, action: 'rollback' }, receive({ ...terminal, outcome: 'rolled-back' })));
});


test('refresh and verification receipts reject malformed or mismatched finished claims without retry', async () => {
  const req = { sha, run, action: 'session-refresh' as const, username: 'fixture_handle' };
  const valid = { schema: 'social-monitor-x-session-refresh-receipt-v1', admission_sha256: digest,
    container_id: 'c'.repeat(64), username: req.username, intent: '456', phase: 'finished', result: 'updated' };
  assert.equal(refreshReceipt(valid, req, '456').result, 'updated');
  assert.equal(refreshReceipt({ ...valid, result: 'refused' }, req, '456').result, 'refused');
  for (const value of [{}, { ...valid, result: 'unexpected' }, { ...valid, intent: '457' },
    { ...valid, username: 'other' }, { ...valid, phase: 'intent' },
    { ...valid, admission_sha256: null }, { ...valid, container_id: null }]) {
    let calls = 0;
    await assert.rejects(async () => refreshReceipt(await hostCall(async () => {
      calls++; return { code: 0, stdout: Buffer.from(JSON.stringify(value)) };
    }, 'x-session-refresh', [sha, run, req.username, '456']), req, '456'));
    assert.equal(calls, 1);
  }
  const verification = { verified: true, sha, ci_run_id: run, archive_sha256: digest, image_id: digest,
    container_id: 'c'.repeat(64), scope: ['social-x-collector'] };
  assert.equal(verifyReceipt(verification, req).verified, true);
  assert.throws(() => verifyReceipt({ ...verification, scope: ['api'] }, req));
  assert.throws(() => verifyReceipt({ ...verification, container_id: null }, req));
});
