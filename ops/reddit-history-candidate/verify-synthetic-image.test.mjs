import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('fixture verifier rejects a changed image source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-reddit-image-verifier-'));
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/bash
set -eu
if [[ $1 == image && $2 == inspect ]]; then
  printf 'sha256:%064d\\n' 0
elif [[ $1 == run ]]; then
  path=\${!#}; path=\${path#/app/}
  if [[ $path == \${TEST_TAMPER_SOURCE:-} ]]; then printf '%064d  fake\\n' 0; else shasum -a 256 "$path"; fi
else exit 1
fi
`);
  chmodSync(docker, 0o755);
  const run = (tampered = '') => spawnSync('bash', ['ops/reddit-history-candidate/verify-synthetic-image.sh'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_TAMPER_SOURCE: tampered },
  });
  try {
    assert.equal(run().status, 0);
    const failed = run('scripts/lib/reddit-historical-atomic-projection.ts');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /fixture image source mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
