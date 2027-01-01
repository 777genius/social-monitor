import { AsyncLocalStorage } from 'node:async_hooks';

const lockTimeoutStorage = new AsyncLocalStorage<number>();

/** Restrict PostgreSQL row-lock waits for a bounded collection operation. */
export function runWithDatabaseLockTimeout<T>(milliseconds: number, operation: () => T): T {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 100 || milliseconds > 10_000) {
    throw new Error('Invalid database lock timeout');
  }
  const outer = lockTimeoutStorage.getStore();
  if (outer !== undefined && milliseconds !== outer) {
    throw new Error('Nested database lock timeout cannot change');
  }
  return outer === undefined ? lockTimeoutStorage.run(milliseconds, operation) : operation();
}

export function currentDatabaseLockTimeout(): number | undefined {
  return lockTimeoutStorage.getStore();
}
