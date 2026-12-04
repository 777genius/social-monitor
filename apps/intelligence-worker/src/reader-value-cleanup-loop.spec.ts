import { CleanupReaderValueCacheUseCase } from '@social-monitor/relevance/application/use-cases/cleanup-reader-value-cache.use-case';
import { ReaderValueCleanupLoop } from './reader-value-cleanup-loop';
import { resolveReaderValueCleanupOptions } from './reader-value-provider-tokens';
import { CleanupPreliminaryPublicationsUseCase } from '@social-monitor/summary/features/cleanup-preliminary-publications/cleanup-preliminary-publications.use-case';

describe('reader-value cleanup timer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('runs at startup and every minute without a scorer, and stops cleanly', async () => {
    const next = jest.fn().mockResolvedValue(null);
    const options = resolveReaderValueCleanupOptions({});
    const useCase = new CleanupReaderValueCacheUseCase({ next }, { cleanup: jest.fn() }, options.policy);
    const loop = new ReaderValueCleanupLoop(useCase, options);
    await loop.onModuleInit();
    expect(next).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(next).toHaveBeenCalledTimes(2);
    await loop.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('does not allocate a database timer for an in-memory runtime', async () => {
    const loop = new ReaderValueCleanupLoop(null, resolveReaderValueCleanupOptions({}));
    await loop.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
    await loop.onModuleDestroy();
  });

  it('keeps preliminary erasure running when assessment cleanup fails', async () => {
    const options = resolveReaderValueCleanupOptions({});
    const readerCleanup = new CleanupReaderValueCacheUseCase({ next: jest.fn() }, { cleanup: jest.fn() }, options.policy);
    jest.spyOn(readerCleanup, 'execute').mockRejectedValue(new Error('synthetic failure'));
    const erase = jest.fn().mockResolvedValue({ scanned: 1, erased: 1 });
    const preliminary = new CleanupPreliminaryPublicationsUseCase({ cleanup: erase });
    const loop = new ReaderValueCleanupLoop(readerCleanup, options, preliminary);
    await loop.onModuleInit();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(erase).toHaveBeenCalledTimes(2);
    await loop.onModuleDestroy();
  });

  it('runs import-only cleanup on the same cadence and prevents overlapping ticks', async () => {
    let finish!: (value: { scanned: number; erased: number }) => void;
    const erase = jest.fn(() => new Promise<{ scanned: number; erased: number }>((resolve) => { finish = resolve; }));
    const preliminary = new CleanupPreliminaryPublicationsUseCase({ cleanup: erase });
    const loop = new ReaderValueCleanupLoop(null, resolveReaderValueCleanupOptions({}), preliminary);
    const startup = loop.onModuleInit();
    await loop.tick();
    expect(erase).toHaveBeenCalledTimes(1);
    finish({ scanned: 1, erased: 0 });
    await startup;
    expect(jest.getTimerCount()).toBe(1);
    await loop.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
