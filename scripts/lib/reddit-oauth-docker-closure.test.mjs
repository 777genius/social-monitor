import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = path.resolve(import.meta.dirname, '../..');
const entry = 'scripts/import-reddit-oauth-prepared.ts';

function copySources(dockerfile) {
  return dockerfile.replace(/\\\s*\n/g, ' ').split('\n')
    .filter(line => /^COPY\s/.test(line))
    .flatMap(line => line.trim().split(/\s+/).slice(1, -1).filter(token => !token.startsWith('--')));
}

function missingClosure(dockerfile) {
  const copied = copySources(dockerfile);
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const imports = ts.preProcessFile(readFileSync(path.join(root, file), 'utf8')).importedFiles;
    for (const { fileName } of imports) {
      if (!fileName.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), fileName));
      const resolved = [base + '.ts', base + '/index.ts'].find(candidate => existsSync(path.join(root, candidate)));
      assert.ok(resolved, `unresolved relative import ${fileName} in ${file}`);
      queue.push(resolved);
    }
  }
  return [...seen].filter(file => !copied.some(source => file === source || file.startsWith(source + '/'))).sort();
}

test('Dockerfile copies the complete prepared importer relative TypeScript closure', () => {
  const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.deepEqual(missingClosure(dockerfile), []);
  assert.deepEqual(missingClosure(dockerfile.replace('scripts/lib/reddit-oauth-native-guard.ts', 'scripts/lib/missing.ts')),
    ['scripts/lib/reddit-oauth-native-guard.ts']);
});
