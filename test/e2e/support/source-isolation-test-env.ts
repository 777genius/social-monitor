/** Isolate synthetic worker tests from a developer's infrastructure settings. */
export function useSourceIsolationTestEnvironment(): () => void {
  const env = process.env;
  const saved = { ...env };
  for (const key of Object.keys(env)) delete env[key];
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'SOURCE_ISOLATION_TEST_DATABASE_URL',
    'SOURCE_ISOLATION_TEST_PG_ROOT', 'SOURCE_ISOLATION_PG_REQUIRED']) {
    if (saved[key] !== undefined) env[key] = saved[key];
  }
  Object.assign(env, {
    NODE_ENV: 'test', SUMMARY_MODEL_PROVIDER: 'deterministic',
    READER_SUMMARY_MODEL_PROVIDER: 'deterministic', READER_SUMMARY_TOPIC_LABELER: 'deterministic',
    INGESTION_WORKER_PERSISTENCE: 'in-memory', INGESTION_SCAN_REPORTER: 'noop',
    INGESTION_SCAN_QUEUE_READER: 'in-memory', INGESTION_SCAN_SCHEDULER_LOOP: 'disabled',
    INGESTION_SCAN_QUEUE_DRAIN_LOOP: 'disabled',
  });
  return () => {
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, saved);
  };
}

export function requireSourceIsolationPostgresWhenRequested(env: NodeJS.ProcessEnv): void {
  if (env.SOURCE_ISOLATION_PG_REQUIRED === '1' &&
      (!env.SOURCE_ISOLATION_TEST_DATABASE_URL || !env.SOURCE_ISOLATION_TEST_PG_ROOT)) {
    throw new Error('Required disposable source-isolation PostgreSQL configuration is missing');
  }
}
