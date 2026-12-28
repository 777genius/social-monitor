/** Restrict these tests to in-memory components even when run directly. */
export function useProviderInitializationTestEnvironment(): () => void {
  const env = process.env;
  const saved = { ...env };
  for (const key of Object.keys(env)) delete env[key];
  for (const key of ['PATH', 'HOME', 'TMPDIR']) {
    if (saved[key] !== undefined) env[key] = saved[key];
  }
  Object.assign(env, {
    NODE_ENV: 'test',
    SUMMARY_MODEL_PROVIDER: 'deterministic',
    READER_SUMMARY_MODEL_PROVIDER: 'deterministic',
    READER_SUMMARY_TOPIC_LABELER: 'deterministic',
    INGESTION_WORKER_PERSISTENCE: 'in-memory',
    INGESTION_SCAN_REPORTER: 'noop',
    INGESTION_SCAN_QUEUE_READER: 'in-memory',
    INGESTION_SCAN_SCHEDULER_LOOP: 'disabled',
    INGESTION_SCAN_QUEUE_DRAIN_LOOP: 'disabled',
  });
  return () => {
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, saved);
  };
}
