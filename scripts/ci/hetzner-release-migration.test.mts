import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { command } from './hetzner-release-client.mjs';
const M: typeof import('./hetzner-release-migration.mts') = createRequire(resolve('scripts/ci/hetzner-release-migration.test.mts'))('./hetzner-release-migration.mts');
const A: typeof import('./hetzner-release-authority.mjs') = createRequire(resolve('scripts/ci/hetzner-release-migration.test.mts'))('./hetzner-release-authority.mts');
const O: typeof import('./hetzner-release-observe.mjs') = createRequire(resolve('scripts/ci/hetzner-release-migration.test.mts'))('./hetzner-release-observe.mts');
const sha = 'a'.repeat(40), run = '123';
const terminal = () => { throw Error('unexpected terminal'); };
for (const action of M.MIGRATION_ACTIONS) {
  test(`${action} requires owner/main/manual dispatch and exact SSH grammar`, () => {
    const event = { repository: { full_name: A.REPOSITORY }, inputs: { action, ci_run_id: run } };
    if (['migration-recover', 'migration-cancel', 'migration-rollback'].includes(action)) {
      assert.throws(() => A.releaseTrigger('manual', event, 'workflow_dispatch', '777genius', A.REPOSITORY, 'refs/heads/main'));
      assert.deepEqual(O.recoveryTrigger('manual', { ...event, inputs: { ...event.inputs, rollback_sha: sha } },
        'workflow_dispatch', '777genius', A.REPOSITORY, 'refs/heads/main', M.migrationRecoveryAction(action)), { sha, run });
    } else assert.deepEqual(A.releaseTrigger('manual', event, 'workflow_dispatch', '777genius', A.REPOSITORY, 'refs/heads/main'),
      { run, lane: 'migration', migrationAction: action });
    for (const [mode, actor, ref] of [['preflight', '777genius', 'refs/heads/main'], ['manual', 'other', 'refs/heads/main'], ['manual', '777genius', 'refs/heads/other']])
      assert.throws(() => A.releaseTrigger(mode, event, 'workflow_dispatch', actor!, A.REPOSITORY, ref!));
    assert.equal(command(`cohort-${action}`, [sha, run]), `cohort-${action} ${sha} ${run}`);
    assert.throws(() => command(`cohort-${action}`, [sha, run, 'extra']));
    assert.throws(() => command(`cohort-${action}`, [sha + '\n', run]));
    assert.throws(() => command(action, [sha, run]));
    const parsed = execFileSync('python3', ['-I', '-B', '-c',
      'import sys,json;sys.path.insert(0,sys.argv[1]);from contract import parse;print(json.dumps(parse(sys.stdin.read())))',
      resolve('ops/release/hetzner')], { input: command(`cohort-${action}`, [sha, run]), encoding: 'utf8' });
    assert.deepEqual(JSON.parse(parsed), [`cohort-${action}`, [sha, run]]);
  });
}
test('prepare/run/recover/cancel preserve exact host result and journal intent first', async () => {
  for (const action of ['migration-prepare', 'migration-run', 'migration-recover', 'migration-cancel'] as const) {
    const records: unknown[] = [];
    const phase = action === 'migration-prepare' ? 'prepared' : action === 'migration-cancel' ? 'cancelled' : 'migrated';
    const value = await M.executeMigration(async wire => {
      assert.equal(records.length, 1); assert.equal(wire, `cohort-${action} ${sha} ${run}`);
      return { code: 0, stdout: Buffer.from(JSON.stringify({ phase })) };
    }, action, sha, run, async value => { records.push(value); }, terminal);
    assert.deepEqual(value, { phase });
  }
});
test('lost, denied, malformed or wrong-bound replies never repeat an effect or rollback', async () => {
  for (const response of [null, { code: 255, stdout: Buffer.alloc(0) },
    { code: 0, stdout: Buffer.from('{') }, { code: 0, stdout: Buffer.from('{"phase":"migrated"}') }]) {
    let calls = 0; const records: unknown[] = [];
    await assert.rejects(M.executeMigration(async () => { calls++; if (!response) throw Error('lost'); return response; },
      'migration-prepare', sha, run, async value => { records.push(value); }, terminal), /migration-reconciliation-required/);
    assert.equal(calls, 1); assert.equal((records[1] as {phase:string}).phase, 'migration-unknown');
  }
});
test('activation continuation is observed without retry; terminal proof uses existing validator', async () => {
  for (const phase of ['draining', 'starting']) {
    let calls = 0;
    await M.executeMigration(async () => { calls++; return { code: 0, stdout: Buffer.from(JSON.stringify({phase, sha, ci_run_id:run})) }; },
      'migration-activate', sha, run, async () => {}, terminal);
    assert.equal(calls, 1);
  }
  let checked = false;
  await M.executeMigration(async () => ({code:0, stdout:Buffer.from(JSON.stringify({schema:'social-monitor-cohort-release-receipt-v1',sha,ci_run_id:run,outcome:'activated'}))}),
    'migration-activate',sha,run,async()=>{},()=>{checked=true;});
  assert.equal(checked,true);
});

test('migration recovery transport allows only original journal recovery effects and no payload', async () => {
  const calls: string[] = [];
  const transport = M.migrationRecoveryTransport(sha, run, async wire => { calls.push(wire); return {code:0,stdout:Buffer.from('{}')}; });
  for (const suffix of ['recover', 'cancel', 'rollback']) await transport(`cohort-migration-${suffix} ${sha} ${run}`);
  for (const wire of [`cohort-migration-run ${sha} ${run}`, `cohort-migration-prepare ${sha} ${run}`,
    `cohort-migration-activate ${sha} ${run}`, `cohort-migration-recover ${'b'.repeat(40)} ${run}`,
    `cohort-migration-recover ${sha} 999`, `cohort-receive-backend ${sha} ${run}`, `github-auth ${sha} ${run}`])
    await assert.rejects(transport(wire), /migration-recovery-scope/);
  await assert.rejects(transport(`cohort-migration-recover ${sha} ${run}`, async function* () {yield Buffer.from('forbidden');}), /migration-recovery-scope/);
  assert.equal(calls.length,3);
});

test('actual recovery CLI uses retained pair with no CI/artifact requests, candidate receive or auth lease', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { realpathSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { syncBuiltinESMExports } = await import('node:module');
  const cp = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  const original = cp.spawn;
  const root = await mkdtemp(join(realpathSync(homedir()), '.TEST-sm-migration-recovery-'));
  const calls: string[] = [];
  try {
    cp.spawn = ((program: string, args: readonly string[]) => {
      assert.equal(program, '/usr/bin/ssh', 'no GitHub CI, artifact downloader or other subprocess may run');
      const wire = args.at(-1)!; calls.push(wire);
      assert.match(wire, /^cohort-migration-(?:recover|cancel|rollback) /u);
      const child = new EventEmitter() as ReturnType<typeof original>;
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { throw Error('unexpected kill'); } });
      setImmediate(() => {
        const phase = wire.startsWith('cohort-migration-recover ') ? 'migrated'
          : wire.startsWith('cohort-migration-cancel ') ? 'cancelled' : 'migrated-unstarted';
        child.stdout!.emit('data', Buffer.from(JSON.stringify({phase}))); child.emit('close', 0);
      });
      return child;
    }) as typeof original;
    syncBuiltinESMExports();
    for (const action of ['migration-recover', 'migration-cancel', 'migration-rollback']) {
      const runRoot = join(root, action); await mkdir(runRoot, {mode:0o700});
      const privatePath = join(runRoot, 'hetzner-private-test'); await mkdir(privatePath, {mode:0o700});
      const eventPath = join(runRoot, 'event.json');
      await writeFile(eventPath, JSON.stringify({repository:{full_name:A.REPOSITORY},inputs:{action,ci_run_id:run,rollback_sha:sha}}));
      await O.main(['recover'], {GITHUB_JOB:'recover',GITHUB_EVENT_PATH:eventPath,GITHUB_EVENT_NAME:'workflow_dispatch',
        GITHUB_ACTOR:'777genius',GITHUB_REPOSITORY:A.REPOSITORY,GITHUB_REF:'refs/heads/main',
        HETZNER_RELEASE_MODE:'manual',TRUSTED_MAIN:'b'.repeat(40),RUNNER_TEMP:runRoot,
        HETZNER_PRIVATE_DIRECTORY:privatePath,HETZNER_HOST:'fixture.invalid',HETZNER_PORT:'22',
        HETZNER_PRIVATE_KEY:'synthetic-test-fixture',HETZNER_KNOWN_HOSTS:'synthetic-test-fixture'});
    }
    assert.deepEqual(calls, ['recover','cancel','rollback'].map(verb=>`cohort-migration-${verb} ${sha} ${run}`));
  } finally {
    cp.spawn=original; syncBuiltinESMExports(); await rm(root,{recursive:true,force:true});
  }
});

test('actual migration auth-clear CLI clears only its retained bound lease; other jobs and foreign bindings deny', async () => {
  const { mkdtemp, mkdir, writeFile, rm, readdir } = await import('node:fs/promises');
  const { realpathSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { syncBuiltinESMExports } = await import('node:module');
  const cp = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  const original = cp.spawn;
  const root = await mkdtemp(join(realpathSync(homedir()), '.TEST-sm-migration-auth-clear-'));
  const directory = join(root, 'hetzner-private-test'), lease = 'c'.repeat(32);
  const calls: string[] = [], bodies: string[] = [];
  try {
    await mkdir(directory, {mode:0o700});
    await writeFile(join(directory,'github-auth.json'), JSON.stringify({sha,run,lease}), {mode:0o600});
    cp.spawn = ((program: string, args: readonly string[]) => {
      assert.equal(program,'/usr/bin/ssh'); calls.push(args.at(-1)!);
      const child = new EventEmitter() as ReturnType<typeof original>;
      const input = new PassThrough(), parts: Buffer[] = [];
      input.on('data', part => parts.push(Buffer.from(part)));
      input.on('finish', () => { bodies.push(Buffer.concat(parts).toString()); });
      Object.assign(child,{stdin:input,stdout:new PassThrough(),stderr:new PassThrough(),kill(){throw Error('unexpected kill');}});
      setImmediate(()=>{ child.stdout!.emit('data',Buffer.from(JSON.stringify({sha,ci_run_id:run,cleared:true})));child.emit('close',0); });
      return child;
    }) as typeof original;
    syncBuiltinESMExports();
    const env = {GITHUB_JOB:'migration',RUNNER_TEMP:root,HETZNER_PRIVATE_DIRECTORY:directory,
      EXPECTED_SHA:sha,EXPECTED_RUN:run,HETZNER_HOST:'fixture.invalid',HETZNER_PORT:'22',
      HETZNER_PRIVATE_KEY:'synthetic-test-fixture',HETZNER_KNOWN_HOSTS:'synthetic-test-fixture'};
    await O.main(['auth-clear'],env);
    assert.deepEqual(calls,[`github-auth-clear ${sha} ${run}`]);
    assert.deepEqual(bodies.map(value=>JSON.parse(value)),[{lease}]);
    for (const job of ['preflight','recover','candidate'])
      await assert.rejects(O.main(['auth-clear'],{...env,GITHUB_JOB:job}),/github-auth-job/);
    await assert.rejects(O.main(['auth-clear'],{...env,EXPECTED_SHA:'d'.repeat(40)}),/github-auth-binding/);
    await assert.rejects(O.main(['auth-clear'],{...env,EXPECTED_RUN:'999'}),/github-auth-binding/);
    assert.equal(calls.length,1);
    assert.deepEqual(await readdir(root),['hetzner-private-test']);
  } finally {cp.spawn=original;syncBuiltinESMExports();await rm(root,{recursive:true,force:true});}
});
