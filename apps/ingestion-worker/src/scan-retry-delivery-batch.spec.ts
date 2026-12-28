import { FixedClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanRetryDelivery } from '@social-monitor/ingestion/ports';
import type { StructuredLogger } from '@social-monitor/platform-logging';

import { ScanRetryDeliveryBatch } from './scan-retry-delivery-batch';

const retry = (): ScanRetryDelivery => ({
  command: {
    tenantId: tenantId('tenant-sandbox'), workspaceId: workspaceId('workspace-sandbox'),
    scanJobId: 'scan-sandbox', interestId: 'interest-sandbox', sourceBindingId: 'binding-sandbox',
    scanPolicyId: 'policy-sandbox', providerKey: 'fake-source',
    sourceQuery: { mode: 'search', query: 'sandbox' }, correlationId: 'correlation-sandbox',
    causationId: 'causation-sandbox', attemptNumber: 1, nextAttemptNumber: 2,
    retryBudget: 3, failureReason: 'Provider unavailable',
  },
  ack: jest.fn(async () => undefined), nack: jest.fn(async () => undefined),
  renew: jest.fn(async () => true),
});
const logger: StructuredLogger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
const clock = new FixedClock(new Date('2026-10-30T12:00:00Z'));

describe('scan retry delivery batch', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('renews waiting and executing retries until each is settled', async () => {
    const first = retry();
    const second = retry();
    const batch = new ScanRetryDeliveryBatch([first, second], clock, logger);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(first.renew).toHaveBeenCalledWith(clock.now());
    expect(second.renew).toHaveBeenCalledTimes(1);
    await batch.deliveries[0]!.ack();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(first.renew).toHaveBeenCalledTimes(1);
    expect(second.renew).toHaveBeenCalledTimes(2);
    await batch.releaseUnsettled();
    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(first.nack).not.toHaveBeenCalled();
    expect(second.nack).toHaveBeenCalledWith({ requeue: true });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('continues renewing another claim while one source renewal is stuck', async () => {
    const first = retry();
    const sameSource = retry();
    const second = { ...retry(), command: { ...retry().command, sourceBindingId: 'different-binding' } };
    let release!: (value: boolean) => void;
    jest.mocked(first.renew).mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const batch = new ScanRetryDeliveryBatch([first, sameSource, second], clock, logger);
    try {
      await jest.advanceTimersByTimeAsync(120_000);
      expect(first.renew).toHaveBeenCalledTimes(1);
      expect(sameSource.renew).not.toHaveBeenCalled();
      expect(second.renew).toHaveBeenCalledTimes(2);
      expect(batch.owns(batch.deliveries[2]!)).toBe(true);
    } finally {
      release(true);
      await batch.releaseUnsettled();
    }
    expect(jest.getTimerCount()).toBe(0);
  });

  it('releases healthy claims before a stuck renewal completes during cleanup', async () => {
    const stuck = retry();
    const healthy = { ...retry(), command: { ...retry().command, sourceBindingId: 'other-binding' } };
    let release!: (value: boolean) => void;
    jest.mocked(stuck.renew).mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const batch = new ScanRetryDeliveryBatch([stuck, healthy], clock, logger);
    await jest.advanceTimersByTimeAsync(60_000);
    const cleanup = batch.releaseUnsettled();
    await Promise.resolve();
    await Promise.resolve();
    expect(healthy.nack).toHaveBeenCalledWith({ requeue: true });
    expect(stuck.nack).not.toHaveBeenCalled();
    release(true);
    await cleanup;
  });

  it('checks a retry before execution and refuses an expired claim without waiting for the timer', async () => {
    const claim = retry();
    jest.mocked(claim.renew).mockResolvedValue(false);
    const batch = new ScanRetryDeliveryBatch([claim], clock, logger);
    expect(await batch.prepare(batch.deliveries[0]!)).toBe(false);
    expect(claim.renew).toHaveBeenCalledTimes(1);
    await batch.releaseUnsettled();
  });

  it('checks a different source while one preflight is blocked and serializes checks for the same source', async () => {
    const stuck = retry(), sameSource = retry();
    const healthy = { ...retry(), command: { ...retry().command, sourceBindingId: 'other-binding' } };
    let release!: (value: boolean) => void;
    jest.mocked(stuck.renew).mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const batch = new ScanRetryDeliveryBatch([stuck, sameSource, healthy], clock, logger);
    const blocked = batch.prepare(batch.deliveries[0]!);
    const sibling = batch.prepare(batch.deliveries[1]!);
    try {
      expect(await batch.prepare(batch.deliveries[2]!)).toBe(true);
      expect(sameSource.renew).not.toHaveBeenCalled();
    } finally {
      release(true);
      await blocked;
      await sibling;
      await batch.releaseUnsettled();
    }
    expect(sameSource.renew).toHaveBeenCalledTimes(1);
  });

  it('reuses an in-flight periodic renewal for the same claim', async () => {
    const claim = retry();
    let release!: (value: boolean) => void;
    jest.mocked(claim.renew).mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const batch = new ScanRetryDeliveryBatch([claim], clock, logger);
    await jest.advanceTimersByTimeAsync(60_000);
    const prepared = batch.prepare(batch.deliveries[0]!);
    expect(claim.renew).toHaveBeenCalledTimes(1);
    release(true);
    expect(await prepared).toBe(true);
    await batch.releaseUnsettled();
  });

  it('prevents starting a retry after ownership was lost', async () => {
    const claim = retry();
    jest.mocked(claim.renew).mockResolvedValue(false);
    const batch = new ScanRetryDeliveryBatch([claim], clock, logger);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(batch.owns(batch.deliveries[0]!)).toBe(false);
    await batch.releaseUnsettled();
  });

  it('keeps failed settlement recoverable and attempts every release during shutdown', async () => {
    const first = retry();
    const second = retry();
    jest.mocked(first.ack).mockRejectedValue(new Error('Database unavailable'));
    const batch = new ScanRetryDeliveryBatch([first, second], clock, logger);
    await expect(batch.deliveries[0]!.ack()).rejects.toThrow('Database unavailable');
    jest.mocked(first.nack).mockRejectedValue(new Error('Release unavailable'));
    await expect(batch.releaseUnsettled()).rejects.toThrow('Release unavailable');
    expect(second.nack).toHaveBeenCalledWith({ requeue: true });
    expect(jest.getTimerCount()).toBe(0);
  });
});
