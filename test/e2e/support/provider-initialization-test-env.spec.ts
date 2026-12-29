import { useProviderInitializationTestEnvironment } from './provider-initialization-test-env';

it('sanitizes the captured environment in place and restores it', () => {
  const env = process.env;
  const previous = env.PROVIDER_TEST_SENTINEL;
  env.PROVIDER_TEST_SENTINEL = 'synthetic';
  const restore = useProviderInitializationTestEnvironment();
  try {
    expect(process.env).toBe(env);
    expect(env.PROVIDER_TEST_SENTINEL).toBeUndefined();
    expect(env.INGESTION_WORKER_PERSISTENCE).toBe('in-memory');
    expect(env.INGESTION_SCAN_QUEUE_DRAIN_LOOP).toBe('disabled');
  } finally {
    restore();
  }
  try { expect(env.PROVIDER_TEST_SENTINEL).toBe('synthetic'); }
  finally {
    if (previous === undefined) delete env.PROVIDER_TEST_SENTINEL;
    else env.PROVIDER_TEST_SENTINEL = previous;
  }
});
