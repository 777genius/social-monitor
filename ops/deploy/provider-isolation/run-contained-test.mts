// Test-only wrapper: runLifecycle returns only after its cgroup keeper drains.
import { pathToFileURL } from 'node:url';
import { runLifecycle } from '../../ci/production-lifecycle-runner.mts';

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export function commandFor(kind: string, node: string): string {
  const exe = shellQuote(node);
  const commands: Record<string, string> = {
    'prisma-generate': `${exe} node_modules/prisma/build/index.js generate`,
    'prisma-push': `${exe} node_modules/prisma/build/index.js db push`,
    lifecycle: 'npm run check:collection-outage-lifecycle',
    articles: `${exe} node_modules/jest/bin/jest.js --config jest.config.ts --runInBand --runTestsByPath ` +
      'libs/ingestion/adapters/persistence/prisma/prisma-article-capture.postgres.spec.ts ' +
      'libs/ingestion/adapters/persistence/prisma/prisma-google-article-capture.postgres.spec.ts ' +
      'scripts/lib/x-historical-missing-only.postgres.spec.ts',
    retry: 'npm run check:scan-retry-claims:postgres',
    'attempt-prisma': `${exe} -r ts-node/register/transpile-only -r tsconfig-paths/register ` +
      'ops/deploy/provider-isolation/attempt-bound-prisma-child.ts',
  };
  if (!Object.hasOwn(commands, kind)) throw new Error('Unknown contained test command');
  return commands[kind]!;
}

export async function containedExit(run: () => Promise<number>): Promise<number> {
  try { return await run() === 0 ? 0 : 80; }
  catch { return 90; } // No receipt: the caller must retain the test cluster.
}

export async function supervise(command: string): Promise<number> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.on('SIGTERM', cancel); process.on('SIGINT', cancel);
  try { return await containedExit(() => runLifecycle([{ command }], { signal: controller.signal })); }
  finally { process.off('SIGTERM', cancel); process.off('SIGINT', cancel); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await supervise(commandFor(process.argv[2] ?? '', process.execPath));
}
