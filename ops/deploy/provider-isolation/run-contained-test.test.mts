import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runLifecycle } from '../../ci/production-lifecycle-runner.mts';
import { commandFor, containedExit } from './run-contained-test.mts';

test('only known commands run and node paths are shell quoted', () => {
  assert.match(commandFor('prisma-generate', "/tmp/a'b"), /^'\/tmp\/a'\\''b' node_modules\/prisma/);
  assert.match(commandFor('lifecycle', 'node'), /^npm run check:collection-outage-lifecycle$/);
  assert.match(commandFor('attempt-prisma', "/tmp/a'b"), /^'\/tmp\/a'\\''b' -r ts-node\/register\/transpile-only/);
  assert.throws(() => commandFor('__proto__', 'node'), /Unknown/);
});

test('only a settled lifecycle yields a drain receipt', async () => {
  assert.equal(await containedExit(async () => 0), 0);
  assert.equal(await containedExit(async () => 1), 80);
  assert.equal(await containedExit(async () => { throw new Error('no drain'); }), 90);
});

test('contained runner files remain covered by the dedicated NodeNext typecheck', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const common = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')) as { exclude: string[] };
  const nodeNext = JSON.parse(readFileSync(path.join(root, 'ops/ci/tsconfig.production-lifecycle.json'), 'utf8')) as { include: string[] };
  for (const name of ['run-contained-test.mts', 'run-contained-test.test.mts', 'test-cgroup-wrapper.mts']) {
    assert.ok(common.exclude.includes(`ops/deploy/provider-isolation/${name}`));
    assert.ok(nodeNext.include.includes(`../deploy/provider-isolation/${name}`));
  }
});

test('cancel receipt follows actual cgroup drain of a detached descendant', {
  skip: process.env.SOURCE_CONTAINMENT_CGROUP_TEST !== '1', timeout: 30_000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-source-cgroup-'));
  const ready = path.join(root, 'ready');
  const childCode = 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)';
  const leaderCode = 'const {spawn}=require("node:child_process"),fs=require("node:fs");' +
    'const p=spawn(process.execPath,["-e",process.argv[1]],{detached:true,stdio:"ignore"});' +
    'p.unref();fs.writeFileSync(process.argv[2],String(p.pid));setInterval(()=>{},1000)';
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, '-e', leaderCode, childCode, ready].map(quote).join(' ');
  const controller = new AbortController();
  const result = containedExit(() => runLifecycle([{ command }], { signal: controller.signal }));
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(ready) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(ready), 'synthetic descendant did not start');
    const pid = Number(readFileSync(ready, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    controller.abort();
    assert.equal(await result, 80);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      assert.equal(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0], 'Z');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } finally {
    controller.abort();
    await result;
    await rm(root, { recursive: true, force: true });
  }
});
