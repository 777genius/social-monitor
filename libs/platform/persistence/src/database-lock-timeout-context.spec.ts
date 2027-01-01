import { currentDatabaseLockTimeout, runWithDatabaseLockTimeout } from './database-lock-timeout-context';

describe('database lock timeout context', () => {
  it.each([0, 99, 10_001, 1.5, Number.NaN])('rejects invalid timeout %s', (milliseconds) => {
    expect(() => runWithDatabaseLockTimeout(milliseconds, () => undefined)).toThrow('Invalid database lock timeout');
  });

  it('isolates concurrent operations and restores the previous context', async () => {
    const seen = await Promise.all([2_000, 3_000].map(milliseconds =>
      runWithDatabaseLockTimeout(milliseconds, async () => {
        await Promise.resolve();
        return currentDatabaseLockTimeout();
      })));
    expect(seen).toEqual([2_000, 3_000]);
    expect(currentDatabaseLockTimeout()).toBeUndefined();
  });

  it('allows matching nesting and refuses changing an active timeout', () => {
    runWithDatabaseLockTimeout(2_000, () => {
      expect(runWithDatabaseLockTimeout(2_000, currentDatabaseLockTimeout)).toBe(2_000);
      expect(() => runWithDatabaseLockTimeout(3_000, () => undefined)).toThrow('Nested database lock timeout cannot change');
      expect(() => runWithDatabaseLockTimeout(1_000, () => undefined)).toThrow('Nested database lock timeout cannot change');
      expect(currentDatabaseLockTimeout()).toBe(2_000);
    });
    expect(currentDatabaseLockTimeout()).toBeUndefined();
  });
});
