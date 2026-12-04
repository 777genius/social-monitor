import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectLocalArchive, localImage } from './image-local-archive.mts';
import { inputs } from './image-schema-compatibility.mts';

const source = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const root = await mkdtemp(path.join(tmpdir(), 'TEST-local-image-'));
after(() => rm(root, { recursive: true, force: true }));
const made = spawnSync('python3', ['-I', '-B', '-c', `import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import test_support as s
labels={'org.opencontainers.image.revision':s.SHA,'org.social-monitor.tree':'c'*40,
        'org.social-monitor.build-origin':'hetzner-local'}
layer=s.layer([('app/prisma/migrations/'+s.MIGRATION+'/migration.sql',b'SELECT 1;')])
(archive,image,digest),_=s.layered_archive(Path(sys.argv[2]),[layer],modern=True,labels=labels)
print(json.dumps({'sha':s.SHA,'source_tree':'c'*40,'provenance':'hetzner-local',
                  'archive':str(archive),'image_id':image,'archive_sha256':digest}))`,
  path.join(source, 'ops/release/hetzner'), root], { encoding: 'utf8', timeout: 10000 });
assert.ifError(made.error); assert.equal(made.status, 0, made.stderr);
const binding = JSON.parse(made.stdout);

test('actual local OCI archive is bound to honest provenance and immutable input', async () => {
  const result = await inspectLocalArchive(source, binding);
  assert.equal(result.provenance, 'hetzner-local');
  assert.equal(result.migrations.length, 1);
  assert.equal(result.image_id, binding.image_id);
  for (const changed of [{ ...binding, source_tree: 'd'.repeat(40) },
    { ...binding, sha: 'd'.repeat(40) }, { ...binding, ci_run_id: '123' }])
    await assert.rejects(inspectLocalArchive(source, changed));
  const foreign = path.join(root, 'not-an-isolated-test');
  await mkdir(foreign, { mode: 0o700 });
  await assert.rejects(inspectLocalArchive(source, { ...binding, archive: path.join(foreign, 'candidate.tar') }),
    /local-archive-test-directory/);
  await writeFile(binding.archive, 'corrupted');
  await assert.rejects(inspectLocalArchive(source, binding), /local-archive-changed/);
});

test('local identity is accepted only in old input and never as target CI', () => {
  const target = { sha: 'd'.repeat(40), ci_run_id: '123', image_id: 'sha256:' + '1'.repeat(64),
    archive_sha256: 'sha256:' + '2'.repeat(64), manifest_sha256: 'sha256:' + '3'.repeat(64), directory: root };
  const value = { old: binding, target, test_source_sha: 'e'.repeat(40) };
  assert.deepEqual(inputs(value), value);
  assert.throws(() => inputs({ ...value, old: { ...binding, ci_run_id: '123' } }));
  assert.throws(() => inputs({ ...value, target: { ...binding, directory: root } }));
  assert.throws(() => localImage([], {}));
});
