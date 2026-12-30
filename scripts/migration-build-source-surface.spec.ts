import { readFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';
import * as ts from 'typescript';

const root = resolve(__dirname, '..');
const bindingSupport = 'libs/ingestion/features/refresh-retained-metrics/metric-refresh-result-binding.spec-support.ts';
const isSupport = (file: string) => file.endsWith('.spec-support.ts');
const projectPath = (file: string) => relative(root, file).replaceAll('\\', '/');

function config(name: string) {
  const path = resolve(root, name);
  const read = ts.readConfigFile(path, ts.sys.readFile);
  expect(read.error).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, resolve(path, '..'));
  expect(parsed.errors).toEqual([]);
  return parsed;
}

// Reviewed source/destination allowlist, independent of Dockerfile parsing.
// Four public Sep24 entrypoints and their newly packaged typed script closure.
// recover-rss-sep24-verified.ts is already pinned below; test fixtures stay excluded.
const sep24Scripts = [
  'scripts/materialize-social-sep24-private-inputs.ts',
  'scripts/export-reddit-sep24-public.ts',
  'scripts/export-rss-sep24-selected.ts',
  'scripts/diagnose-rss-sep24-source-only.ts',
  'scripts/lib/social-source-private-input-contract.ts',
  'scripts/lib/social-source-private-input-database.ts',
  'scripts/lib/social-source-private-input-files.ts',
  'scripts/lib/social-source-private-input-materializer.ts',
];
// Missing-only HN/RSS archive import entrypoints, planners and their typed closure.
const missingImportScripts = [
  'scripts/import-hn-archive-missing.ts',
  'scripts/import-rss-archive-missing.ts',
  'scripts/plan-hn-archive-missing-packets.ts',
  'scripts/plan-rss-archive-missing-packets.ts',
  'scripts/lib/hn-archive-missing-policy.ts',
  'scripts/lib/hn-archive-missing-normalizer.ts',
  'scripts/lib/hn-archive-comment-association.ts',
  'scripts/lib/rss-archive-missing-policy.ts',
  'scripts/lib/rss-archive-missing-normalizer.ts',
  'scripts/lib/github-archive-finite-journal.ts',
  'scripts/lib/github-archive-finite-role-policy.ts',
];
const redditArchiveScripts = [
  'scripts/import-reddit-archive-missing.ts',
  'scripts/lib/reddit-archive-finite-policy.ts',
  'scripts/lib/reddit-archive-finite-dependencies.ts',
  'scripts/backfill/reddit-archive-write/plan.ts',
  'scripts/backfill/reddit-archive-write/internal-writer.ts',
];
const selfhostScripts = [
  'scripts/quickstart/local-config.ts',
  'scripts/quickstart/setup.ts',
  'scripts/quickstart/seed-workspace.ts',
  'scripts/quickstart/bootstrap-state.ts',
  'scripts/quickstart/bootstrap.ts',
  'scripts/quickstart/migrate.ts',
  'scripts/quickstart/prisma-migration.config.ts',
  'scripts/quickstart/verify-stack.ts',
  'scripts/lib/reader-summary-publication-bootstrap-sql.ts',
  'scripts/sql/reader-summary-publication-tenant-ownership.sql',
];
// Finite Telegram entrypoint and its explicitly packaged typed script closure.
const telegramCollectionScripts = [
  'scripts/run-telegram-channel-collection.ts',
  'scripts/lib/telegram-channel-collection-bootstrap.ts',
  'scripts/lib/telegram-channel-collection-contract.ts',
  'scripts/lib/telegram-channel-collection-database.ts',
  'scripts/lib/telegram-channel-collection-runtime.ts',
  'scripts/lib/telegram-channel-collection-scan.ts',
];
const expectedScripts = [
  ...sep24Scripts,
  ...missingImportScripts,
  ...redditArchiveScripts,
  ...selfhostScripts,
  ...telegramCollectionScripts,
  'scripts/check-feed-promotion-index-recovery.ts',
  'scripts/materialize-retained-source-captures.ts',
  'scripts/recover-hn-verified-remainder.ts',
  'scripts/import-hn-verified-remainder.ts',
  'scripts/import-hn-verified-sep28.ts',
  'scripts/import-rss-sep24-verified.ts',
  'scripts/recover-rss-sep24-verified.ts',
  'scripts/rewrite-build-aliases.mjs',
  'scripts/run-with-timeout.mjs',
  'scripts/run-reader-summary-clean-real-day-collection.ts',
  'scripts/lib/clean-real-day-collection-report.ts',
  'scripts/lib/clean-real-day-provider-acquisition.ts',
  'scripts/lib/clean-real-day-scan-policy-targets.ts',
  'scripts/lib/clean-real-day-source-config-reader.ts',
  'scripts/lib/clean-real-day-source-providers.ts',
  'scripts/lib/clean-real-day-target-discovery.ts',
  'scripts/lib/lazy-collection-provider-registry.ts',
  'scripts/lib/collection-scan-execution.ts',
  'scripts/lib/collection-fetch-deadline.ts',
  'scripts/lib/env-file.ts',
  'scripts/lib/github-trending-durable-snapshot-candidate-budget.ts',
  'scripts/lib/github-trending-durable-snapshot-reuse.ts',
  'scripts/lib/private-evaluation-file.ts',
  'scripts/lib/production-collection-quality-policy.ts',
  'scripts/lib/production-collection-scan-job-reporter.ts',
  'scripts/lib/provider-collection-observability.ts',
  'scripts/lib/provider-collection-failure.ts',
  'scripts/lib/scheduled-x-deferred-retry.ts',
  'scripts/lib/provider-scan-result-selection.ts',
  'scripts/lib/quality-gates.ts',
  'scripts/lib/reader-summary-clean-real-day-collection-artifact.ts',
  'scripts/lib/reader-summary-clean-real-day-collection-cli.ts',
  'scripts/lib/reader-summary-daily-maintenance-bounds.ts',
  'scripts/lib/reader-summary-daily-maintenance-scope.ts',
  'scripts/lib/reader-summary-daily-provider-catch-up.ts',
  'scripts/lib/reader-summary-multi-day-corpus-security.ts',
  'scripts/lib/reader-summary-quality-eval-support.ts',
  'scripts/lib/targeted-provider-collection.ts',
  'scripts/lib/x-collection-retry-policy.ts',
  'scripts/lib/x-historical-missing-only.ts',
  'scripts/lib/x-late-window.ts',
  'scripts/lib/yesterday-social-replay-support.ts',
];
type ScriptCopy = { source: string; destination: string };

function scriptCopies(dockerfile: string): ScriptCopy[] {
  // Only the recipe's whitespace-delimited, relative file COPY form is supported.
  // Ignore full-line comments before joining Docker's backslash continuations.
  const instructions = dockerfile.split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line)).join('\n')
    .replace(/\\[ \t]*\n\s*/g, ' ').split('\n');
  const finalStage = instructions.findLastIndex((line) => /^\s*FROM\s/i.test(line));
  return instructions.slice(finalStage + 1).flatMap((line) => {
    if (!/^\s*COPY\s/i.test(line)) return [];
    const tokens = line.trim().split(/\s+/).slice(1);
    if (tokens.slice(0, -1).some((token) => ['.', './', '*', './*'].includes(token))) {
      throw new Error('Script COPY requires explicit bounded file sources');
    }
    if (!tokens.some((token) => /\bscripts\b/.test(token))) return [];
    const destination = tokens.pop();
    if (!destination || !/^\.\/scripts(?:\/(?:lib|quickstart|sql|backfill\/reddit-archive-write))?\/$/.test(destination)) {
      throw new Error('Script COPY requires an explicit scripts destination directory');
    }
    return tokens.map((source) => {
      if (!/^scripts\/(?:(?:lib|quickstart|sql|backfill\/reddit-archive-write)\/)?[a-z0-9][a-z0-9.-]*\.(?:ts|mjs|sql)$/.test(source)) {
        throw new Error('Script COPY requires explicit bounded file sources');
      }
      return { source, destination: posix.join(destination, posix.basename(source)) };
    });
  });
}

function expectScriptSurface(copies: ScriptCopy[]) {
  expect([...copies].sort((a, b) => a.source.localeCompare(b.source))).toEqual(
    expectedScripts.map((source) => ({ source, destination: source }))
      .sort((a, b) => a.source.localeCompare(b.source)),
  );
}

function compileCopiedScripts(copies: ScriptCopy[]) {
  const copiedSources = new Map(copies.map(({ source, destination }) => [destination, source]));
  const available = (file: string) => {
    const path = projectPath(file);
    return !path.startsWith('scripts/') || copiedSources.has(path);
  };
  const sourcePath = (file: string) => resolve(root, copiedSources.get(projectPath(file)) ?? file);
  const build = config('tsconfig.build.json');
  const options = { ...build.options, noEmit: true, incremental: false };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.readFile = (file) => available(file) ? read(sourcePath(file)) : undefined;
  host.fileExists = (file) => available(file) && exists(sourcePath(file));
  const program = ts.createProgram(build.fileNames.filter(available), options, host);
  return { program, diagnostics: ts.getPreEmitDiagnostics(program) };
}

describe('migration image production compilation', () => {
  it('excludes sibling test support from build roots while retaining test typechecking', () => {
    const build = config('tsconfig.build.json');
    const tests = config('test/tsconfig.jest.json');
    // Jest supplies matched specs as roots; helpers enter via their imports.
    const testRoot = resolve(root, 'libs/ingestion/features/refresh-retained-metrics/metric-refresh-result-binding.spec.ts');
    const testProgram = ts.createProgram([testRoot], { ...tests.options, noEmit: true });
    expect(testProgram.getSourceFiles().map((file) => projectPath(file.fileName)))
      .toContain(bindingSupport);
    expect(build.fileNames.filter(isSupport)).toEqual([]);
    expect(tests.options.noCheck).not.toBe(true);
  });

  it('has no production consumer of the retained metric binding fixture', () => {
    const build = config('tsconfig.build.json');
    const program = ts.createProgram(build.fileNames, { ...build.options, noEmit: true });
    // TypeScript follows imports even when their targets match exclude patterns.
    // This covers aliases, re-exports, require and dynamic import dependencies.
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .not.toContain(bindingSupport);
  });

  it('maps multiline COPY sources to their destination, including CRLF and comments', () => {
    expect(scriptCopies([
      'COPY apps ./apps',
      'COPY scripts/run-with-timeout.mjs \\',
      '  # continuation comment',
      '  scripts/run-reader-summary-clean-real-day-collection.ts ./scripts/',
      'COPY scripts/lib/env-file.ts \\',
      '  scripts/lib/quality-gates.ts ./scripts/lib/',
      'COPY scripts/lib/private-evaluation-file.ts ./scripts/',
    ].join('\r\n'))).toEqual([
      { source: 'scripts/run-with-timeout.mjs', destination: 'scripts/run-with-timeout.mjs' },
      { source: 'scripts/run-reader-summary-clean-real-day-collection.ts', destination: 'scripts/run-reader-summary-clean-real-day-collection.ts' },
      { source: 'scripts/lib/env-file.ts', destination: 'scripts/lib/env-file.ts' },
      { source: 'scripts/lib/quality-gates.ts', destination: 'scripts/lib/quality-gates.ts' },
      { source: 'scripts/lib/private-evaluation-file.ts', destination: 'scripts/private-evaluation-file.ts' },
    ]);
  });

  it('rejects a recipe missing the non-TypeScript timeout wrapper', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('scripts/run-with-timeout.mjs ', '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it('rejects a recipe missing the reviewed retained-capture operator', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('scripts/materialize-retained-source-captures.ts ', '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it.each(sep24Scripts)('rejects a recipe missing approved Sep24 source: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace(`${source} `, '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it.each(missingImportScripts)('rejects a recipe missing approved missing-import source: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace(`${source} `, '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it.each(redditArchiveScripts)('rejects a recipe missing approved Reddit archive source: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace(`${source} `, '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it.each(selfhostScripts)('rejects a recipe missing approved installer source: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace(`${source} `, '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it.each(telegramCollectionScripts)('rejects a recipe missing approved Telegram source: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace(`${source} `, '');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it('rejects an extra explicit script and copies confined to a stale stage', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    expect(() => expectScriptSurface(scriptCopies(
      `${dockerfile}\nCOPY scripts/unapproved.ts ./scripts/\n`,
    ))).toThrow();
    expect(() => expectScriptSurface(scriptCopies(
      `${dockerfile}\nFROM node:22 AS empty\n`,
    ))).toThrow();
  });

  it('rejects an image missing the collection fetch deadline', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('scripts/lib/collection-fetch-deadline.ts ', '');
    expect(mutated).not.toBe(dockerfile);
    const copies = scriptCopies(mutated);
    expect(() => expectScriptSurface(copies)).toThrow();
    const { diagnostics } = compileCopiedScripts(copies);
    expect(diagnostics.some((diagnostic) => diagnostic.code === 2307
      && diagnostic.file && projectPath(diagnostic.file.fileName) === 'scripts/lib/clean-real-day-provider-acquisition.ts'
      && ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n').includes('./collection-fetch-deadline'))).toBe(true);
  }, 60_000);

  it('reports an unresolved real CLI dependency when a transitive library is not copied', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('scripts/lib/yesterday-social-replay-support.ts ', '');
    expect(mutated).not.toBe(dockerfile);
    const copies = scriptCopies(mutated);
    expect(() => expectScriptSurface(copies)).toThrow();
    // Compile the mutated real recipe even though the allowlist already rejects it.
    // This proves the host hides on-disk files absent from the image import closure.
    const { diagnostics } = compileCopiedScripts(copies);
    expect(diagnostics.some((diagnostic) => diagnostic.code === 2307
      && diagnostic.file && projectPath(diagnostic.file.fileName)
        === 'scripts/lib/reader-summary-clean-real-day-collection-cli.ts'
      && ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
        .includes('./yesterday-social-replay-support'))).toBe(true);
  }, 60_000);

  it.each(['scripts', 'scripts/', 'scripts/*', 'scripts/lib/', 'scripts/lib/*.ts',
    'scripts/quickstart/', 'scripts/quickstart/*.ts', 'scripts/sql/', 'scripts/sql/*.sql',
    'scripts/backfill/', 'scripts/backfill/reddit-archive-write/',
    'scripts/backfill/reddit-archive-write/*.ts', 'scripts/backfill/other/unapproved.ts',
    'scripts/quickstart/../unapproved.ts'])(
    'rejects broad script copying: %s', (source) => {
      const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
      expect(() => scriptCopies(`${dockerfile}\nCOPY ${source} ./scripts/\n`))
        .toThrow('explicit bounded file sources');
    },
  );

  it.each(['COPY ["scripts/", "./scripts/"]', 'COPY "scripts/*" ./scripts/'])(
    'rejects unsupported script COPY syntax rather than ignoring it: %s', (instruction) => {
      expect(() => scriptCopies(instruction)).toThrow();
    },
  );

  it.each(['.', './', '*', './*'])('rejects copying the entire build context: %s', (source) => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    expect(() => scriptCopies(`${dockerfile}\nCOPY ${source} ./\n`))
      .toThrow('explicit bounded file sources');
  });

  it('rejects flattening the library destination in the real recipe', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('./scripts/lib/', './scripts/');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it('rejects flattening the Reddit archive destination in the real recipe', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const mutated = dockerfile.replace('./scripts/backfill/reddit-archive-write/', './scripts/');
    expect(mutated).not.toBe(dockerfile);
    expect(() => expectScriptSurface(scriptCopies(mutated))).toThrow();
  });

  it('typechecks with only the scripts copied by the migration Dockerfile', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const compose = readFileSync(resolve(root, 'docker-compose.yml'), 'utf8');
    expect(compose).toMatch(/\n {2}migrate:\n {4}build:\n {6}context: \./);
    expect(dockerfile).toContain('COPY apps ./apps');
    expect(dockerfile).toContain('COPY libs ./libs');
    expect(dockerfile).toContain('COPY prisma ./prisma');
    expect(dockerfile).toContain('COPY tsconfig.json tsconfig.build.json ./');
    expect(dockerfile).toContain('npm run build');
    const copies = scriptCopies(dockerfile);
    expectScriptSurface(copies);
    // Includes the non-TypeScript wrapper, which cannot enter the TS program.
    for (const { source } of copies) expect(ts.sys.fileExists(resolve(root, source))).toBe(true);
    const { program, diagnostics } = compileCopiedScripts(copies);
    expect(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (file) => file,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    })).toBe('');
    const compiledScripts = program.getSourceFiles().map((file) => projectPath(file.fileName))
      .filter((file) => file.startsWith('scripts/')).sort();
    expect(compiledScripts).toEqual(expectedScripts.filter((file) => file.endsWith('.ts')).sort());
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .not.toContain(bindingSupport);
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .toContain('scripts/check-feed-promotion-index-recovery.ts');
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .toContain('scripts/import-hn-verified-sep28.ts');
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .toContain('scripts/import-rss-sep24-verified.ts');
    expect(program.getSourceFiles().map((file) => projectPath(file.fileName)))
      .toContain('scripts/recover-rss-sep24-verified.ts');
  }, 60_000);
});
