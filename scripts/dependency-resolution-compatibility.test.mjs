import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);

async function createFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dependency-compatibility-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

async function writeFiles(directory, files) {
  await Promise.all(
    Object.entries(files).map(async ([relativePath, contents]) => {
      const path = join(directory, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }),
  );
}

async function writeJestConfig(directory, options = {}) {
  const path = join(directory, 'jest.config.cjs');
  const config = {
    rootDir: directory,
    testEnvironment: 'node',
    testMatch: ['**/*.test.js'],
    transform: {},
    watchman: false,
    ...options,
  };
  await writeFile(path, `module.exports = ${JSON.stringify(config, null, 2)};\n`);
  return path;
}

function runJest(directory, config, arguments_ = []) {
  const executable = join(dirname(require.resolve('jest/package.json')), 'bin/jest.js');
  const result = spawnSync(
    process.execPath,
    [executable, '--config', config, '--runInBand', '--no-cache', ...arguments_],
    {
      cwd: directory,
      encoding: 'utf8',
      timeout: 45_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, FORCE_COLOR: '0' },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, `Jest terminated by ${result.signal}`);
  return { ...result, output: `${result.stdout}\n${result.stderr}` };
}

test('Jest expands project globs to exactly the selected projects', async (t) => {
  const directory = await createFixture(t);
  await writeFiles(directory, {
    'projects/alpha/alpha.test.js': "test('alpha', () => expect(1).toBe(1));\n",
    'projects/beta/beta.test.js': "test('beta', () => expect(2).toBe(2));\n",
    'outside.test.js': "test('outside', () => expect(false).toBe(true));\n",
  });
  for (const project of ['alpha', 'beta']) {
    await writeJestConfig(join(directory, 'projects', project));
  }
  const config = await writeJestConfig(directory, {
    projects: ['<rootDir>/projects/*/jest.config.cjs'],
  });
  const result = runJest(directory, config, ['--listTests', '--json']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(JSON.parse(result.stdout).map((path) => resolve(path)).sort(), [
    join(directory, 'projects/alpha/alpha.test.js'),
    join(directory, 'projects/beta/beta.test.js'),
  ].sort());
});

test('Jest applies globbed coverage thresholds to the covered source', async (t) => {
  const directory = await createFixture(t);
  await writeFiles(directory, {
    'src/choose.js': [
      'function choose(enabled) {',
      '  if (enabled) {',
      "    return 'enabled';",
      '  }',
      "  return 'disabled';",
      '}',
      'module.exports = { choose };',
      '',
    ].join('\n'),
    'choose.test.js': [
      "const { choose } = require('./src/choose');",
      "test('enabled branch', () => expect(choose(true)).toBe('enabled'));",
      '',
    ].join('\n'),
  });
  const coverageOptions = {
    collectCoverage: true,
    coverageProvider: 'v8',
    coverageDirectory: join(directory, 'coverage'),
    coverageReporters: ['json-summary'],
  };
  const config = await writeJestConfig(directory, {
    ...coverageOptions,
    coverageThreshold: { './src/*.js': { branches: 100 } },
  });
  const reportPath = join(directory, 'test-result.json');
  const strict = runJest(directory, config, ['--json', '--outputFile', reportPath]);
  assert.equal(strict.status, 1, strict.output);
  assert.match(
    strict.output,
    /Coverage for branches \([\d.]+%\) does not meet ".+[/\\]src[/\\]choose\.js" threshold \(100%\)/,
  );
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.numPassedTests, 1, strict.output);
  assert.equal(report.numFailedTests, 0, strict.output);
  const coverage = JSON.parse(
    await readFile(join(directory, 'coverage/coverage-summary.json'), 'utf8'),
  );
  const branches = coverage[join(directory, 'src/choose.js')].branches.pct;
  assert.ok(branches > 0 && branches < 100, `Expected partial branch coverage, got ${branches}`);

  await writeJestConfig(directory, {
    ...coverageOptions,
    coverageThreshold: { './src/*.js': { branches: 0 } },
  });
  const permissive = runJest(directory, config);
  assert.equal(permissive.status, 0, permissive.output);
});

test('Jest suggests a sibling file when a relative import omits its extension', async (t) => {
  const directory = await createFixture(t);
  await writeFiles(directory, {
    'implementation.fixture': 'module.exports = 1;\n',
    'missing.test.js': "test('missing extension', () => require('./implementation'));\n",
  });
  const config = await writeJestConfig(directory, { moduleFileExtensions: ['js', 'json'] });
  const result = runJest(directory, config);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Cannot find module '\.\/implementation'/);
  // jest-runtime catches glob errors here, so a generic module error is insufficient.
  assert.match(result.output, /However, Jest was able to find:/);
  assert.match(result.output, /\.\/implementation\.fixture/);
});

test('TypeScript ESLint default-project matching includes dotfiles and excludes other paths', async (t) => {
  const directory = await createFixture(t);
  const code = 'const value: number = 1; void value;\n';
  await writeFiles(directory, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', strict: true, noEmit: true },
      include: ['src/**/*.ts'],
    }),
    'src/included.ts': 'export {};\n',
    'outside.ts': code,
    '.config.ts': code,
    'nested/outside.ts': code,
  });
  const typescriptEslintRequire = createRequire(require.resolve('typescript-eslint'));
  const parser = typescriptEslintRequire('@typescript-eslint/parser');
  t.after(() => parser.clearCaches());
  const options = {
    ecmaVersion: 'latest',
    sourceType: 'module',
    tsconfigRootDir: directory,
    projectService: { allowDefaultProject: ['*.ts'], defaultProject: 'tsconfig.json' },
  };
  for (const filename of ['outside.ts', '.config.ts']) {
    const filePath = join(directory, filename);
    const result = parser.parseForESLint(code, { ...options, filePath });
    const { program, esTreeNodeToTSNodeMap } = result.services;
    assert.ok(program?.getSourceFile(filePath), `Missing typed program for ${filename}`);
    const identifier = result.ast.body[0].declarations[0].id;
    const checker = program.getTypeChecker();
    assert.equal(
      checker.typeToString(checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(identifier))),
      'number',
    );
  }
  assert.throws(
    () => parser.parseForESLint(code, { ...options, filePath: join(directory, 'nested/outside.ts') }),
    /not found by the project service.*allowDefaultProject/s,
  );
});

test('Istanbul retains legacy glob and brace matching in synchronous and asynchronous discovery', async (t) => {
  const directory = await createFixture(t);
  await writeFiles(directory, {
    'src/alpha.js': 'module.exports = 1;\n',
    'src/deep/beta.cjs': 'module.exports = 2;\n',
    'src/.hidden.js': 'module.exports = 3;\n',
    'src/skip.js': 'module.exports = 4;\n',
    'src/ignored.js': 'module.exports = 5;\n',
    'src/other.mjs': 'export default 6;\n',
    'outside.js': 'module.exports = 7;\n',
    'src/node_modules/ignored.js': 'module.exports = 8;\n',
  });
  // Resolve through Jest's actual instrumentation dependency, not an unrelated hoisted copy.
  const jestRequire = createRequire(require.resolve('jest'));
  const coreRequire = createRequire(jestRequire.resolve('@jest/core'));
  const transformRequire = createRequire(coreRequire.resolve('@jest/transform'));
  const instrumentationRequire = createRequire(transformRequire.resolve('babel-plugin-istanbul'));
  const excludeRequire = createRequire(instrumentationRequire.resolve('test-exclude'));
  const TestExclude = instrumentationRequire('test-exclude');
  const exclude = new TestExclude({
    cwd: directory,
    include: ['src/**/*.{js,cjs}'],
    exclude: ['**/{skip,ignored}.js'],
    extension: ['.js', '.cjs'],
    excludeNodeModules: true,
  });
  const expected = ['src/.hidden.js', 'src/alpha.js', 'src/deep/beta.cjs'];
  const normalize = (paths) => paths.map((path) => path.replaceAll('\\', '/')).sort();
  assert.deepEqual(normalize(exclude.globSync()), expected);
  assert.deepEqual(normalize(await exclude.glob()), expected);

  const globRequire = createRequire(excludeRequire.resolve('glob'));
  const minimatchRequire = createRequire(globRequire.resolve('minimatch'));
  assert.equal(excludeRequire('glob/package.json').version, '7.2.3');
  assert.match(globRequire('minimatch/package.json').version, /^3\./);
  assert.equal(minimatchRequire('brace-expansion/package.json').version, '1.1.22');
});
