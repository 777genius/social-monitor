import { requireSourceIsolationPostgresWhenRequested, useSourceIsolationTestEnvironment } from './source-isolation-test-env';

it('sanitizes the captured environment in place and restores it', () => {
  const env = process.env;
  const previous = env.SOURCE_ISOLATION_SENTINEL;
  const previousRoot = env.SOURCE_ISOLATION_TEST_PG_ROOT;
  env.SOURCE_ISOLATION_SENTINEL = 'synthetic';
  env.SOURCE_ISOLATION_TEST_PG_ROOT = 'synthetic-root';
  const restore = useSourceIsolationTestEnvironment();
  try {
    expect(process.env).toBe(env);
    expect(env.SOURCE_ISOLATION_SENTINEL).toBeUndefined();
    expect(env.SOURCE_ISOLATION_TEST_PG_ROOT).toBe('synthetic-root');
    expect(env.INGESTION_WORKER_PERSISTENCE).toBe('in-memory');
    expect(env.INGESTION_SCAN_QUEUE_DRAIN_LOOP).toBe('disabled');
  } finally { restore(); }
  try { expect(env.SOURCE_ISOLATION_SENTINEL).toBe('synthetic'); }
  finally {
    if (previous === undefined) delete env.SOURCE_ISOLATION_SENTINEL;
    else env.SOURCE_ISOLATION_SENTINEL = previous;
    if (previousRoot === undefined) delete env.SOURCE_ISOLATION_TEST_PG_ROOT;
    else env.SOURCE_ISOLATION_TEST_PG_ROOT = previousRoot;
  }
});

it('does not silently skip required disposable PostgreSQL coverage', () => {
  expect(() => requireSourceIsolationPostgresWhenRequested({ SOURCE_ISOLATION_PG_REQUIRED: '1' })).toThrow('configuration is missing');
  expect(() => requireSourceIsolationPostgresWhenRequested({ SOURCE_ISOLATION_PG_REQUIRED: '1',
    SOURCE_ISOLATION_TEST_DATABASE_URL: 'synthetic' })).toThrow('configuration is missing');
  expect(() => requireSourceIsolationPostgresWhenRequested({ SOURCE_ISOLATION_PG_REQUIRED: '1',
    SOURCE_ISOLATION_TEST_PG_ROOT: 'synthetic' })).toThrow('configuration is missing');
  expect(() => requireSourceIsolationPostgresWhenRequested({ SOURCE_ISOLATION_PG_REQUIRED: '1',
    SOURCE_ISOLATION_TEST_DATABASE_URL: 'synthetic', SOURCE_ISOLATION_TEST_PG_ROOT: 'synthetic' })).not.toThrow();
  expect(() => requireSourceIsolationPostgresWhenRequested({})).not.toThrow();
});
