import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const protocRoot = join(projectRoot, 'node_modules/protoc');
const assets = JSON.parse(readFileSync(join(protocRoot, 'assets.json'), 'utf8'));
const asset = assets.find((entry) => entry.platform === process.platform && entry.arch === process.arch);
const expectedOutput = '// generated fixture contract\n';
const posixOnly = process.platform === 'win32' || asset === undefined;

for (const mode of ['generate', 'check']) {
  for (const scenario of [
    { name: 'success', termination: 'process.exit(0);', status: 0 },
    { name: 'nonzero exit', termination: 'process.exit(7);', status: 7 },
    { name: 'signal after writing matching output', termination: "process.kill(process.pid, 'SIGTERM');", status: 1, diagnostic: /SIGTERM/ },
    { name: 'spawn failure', termination: 'process.exit(0);', status: 1, executable: false, diagnostic: /EACCES/ },
  ]) {
    test(`${mode} propagates compiler ${scenario.name}`, { skip: posixOnly }, (t) => {
      const fixture = createFixture(t, scenario);
      const result = runGenerator(fixture, mode);

      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, scenario.status, result.stderr);
      if (scenario.diagnostic) assert.match(result.stderr, scenario.diagnostic);
      if (mode === 'check' || scenario.executable !== false) {
        assert.equal(readFileSync(fixture.outputFile, 'utf8'), expectedOutput);
      }
      assert.deepEqual(readdirSync(fixture.tempRoot), [], 'check output must be cleaned up on success and failure');
    });
  }
}

test('an unavailable compiler platform fails before replacing generated output', { skip: posixOnly }, (t) => {
  const fixture = createFixture(t, { termination: 'process.exit(0);' });
  writeFileSync(join(fixture.root, 'node_modules/protoc/assets.json'), '[]');

  const result = runGenerator(fixture, 'generate');

  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No protoc executable available/);
  assert.equal(readFileSync(fixture.outputFile, 'utf8'), expectedOutput);
});

test('stale generated output fails and removes check-mode temporary files', { skip: posixOnly }, (t) => {
  const fixture = createFixture(t, { termination: 'process.exit(0);' });
  writeFileSync(fixture.outputFile, '// stale fixture contract\n');

  const result = runGenerator(fixture, 'check');

  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Generated gRPC contracts are stale/);
  assert.equal(readFileSync(fixture.outputFile, 'utf8'), '// stale fixture contract\n');
  assert.deepEqual(readdirSync(fixture.tempRoot), []);
});

test('the pinned native compiler reproduces the committed gRPC contracts', () => {
  const result = spawnSync(process.execPath, [join(projectRoot, 'scripts/generate-grpc-contracts.mjs'), '--check'], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 30000,
    killSignal: 'SIGKILL',
  });

  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
});

function createFixture(t, { termination, executable = true }) {
  const root = mkdtempSync(join(tmpdir(), 'social-monitor protoc-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtureProtocRoot = join(root, 'node_modules/protoc');
  const tempRoot = join(root, 'tmp');
  const outputRoot = join(root, 'libs/contracts/generated/grpc');
  for (const directory of ['scripts', 'node_modules/protoc/bin', 'node_modules/.bin', 'tmp', 'libs/contracts/generated/grpc']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFileSync(join(projectRoot, 'scripts/generate-grpc-contracts.mjs'), join(root, 'scripts/generate-grpc-contracts.mjs'));
  copyFileSync(join(protocRoot, 'assets.json'), join(fixtureProtocRoot, 'assets.json'));
  // Keep the published wrapper so reintroducing it reproduces the false-success regression.
  copyFileSync(join(protocRoot, 'protoc.cjs'), join(fixtureProtocRoot, 'protoc.cjs'));
  writeFileSync(join(root, 'node_modules/.bin/protoc-gen-ts_proto'), '');
  for (const name of ['agent_runtime', 'social_research', 'x_collector']) {
    const directory = join(root, 'libs/contracts/grpc', name, 'v1');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name}.proto`), 'syntax = "proto3";\n');
  }
  const outputFile = join(outputRoot, 'fixture.ts');
  writeFileSync(outputFile, expectedOutput);
  const compiler = join(fixtureProtocRoot, 'bin', asset.executable);
  writeFileSync(compiler, `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const output = process.argv.find((arg) => arg.startsWith('--ts_proto_out=')).slice('--ts_proto_out='.length);
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'fixture.ts'), ${JSON.stringify(expectedOutput)});
${termination}
`);
  chmodSync(compiler, executable ? 0o755 : 0o644);
  return { root, tempRoot, outputFile };
}

function runGenerator(fixture, mode) {
  return spawnSync(process.execPath, [join(fixture.root, 'scripts/generate-grpc-contracts.mjs'), ...(mode === 'check' ? ['--check'] : [])], {
    cwd: fixture.root,
    env: { ...process.env, TMPDIR: fixture.tempRoot, TMP: fixture.tempRoot, TEMP: fixture.tempRoot },
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
}
