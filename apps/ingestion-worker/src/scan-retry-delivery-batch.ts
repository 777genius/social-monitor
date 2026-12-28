import type { ScanRetryDelivery } from '@social-monitor/ingestion/ports';
import type { StructuredLogger } from '@social-monitor/platform-logging';
import type { Clock } from '@social-monitor/shared-kernel';

import type { QueueCommandDelivery } from './scan-command-queue-reader';

export const SCAN_RETRY_VISIBILITY_SECONDS = 300;
const RENEW_INTERVAL_MS = 60_000;
const MAX_CONCURRENT_RENEWALS = 2;

/** Keep queued and executing claims alive until the worker settles or releases them. */
export class ScanRetryDeliveryBatch {
  readonly deliveries: readonly QueueCommandDelivery[];
  private readonly pending = new Map<QueueCommandDelivery, ScanRetryDelivery>();
  private readonly lost = new Set<QueueCommandDelivery>();
  private readonly timer: NodeJS.Timeout | undefined;
  private readonly renewals = new Map<QueueCommandDelivery, Promise<void>>();
  private readonly renewingSources = new Set<string>();
  private readonly renewalQueue = new Set<QueueCommandDelivery>();
  private stopping = false;

  constructor(retries: readonly ScanRetryDelivery[], private readonly clock: Clock,
    private readonly logger: StructuredLogger, renewIntervalMs = RENEW_INTERVAL_MS) {
    if (!Number.isSafeInteger(renewIntervalMs) || renewIntervalMs < 1) throw new Error('Invalid retry renewal interval');
    this.deliveries = retries.map((retry) => {
      const command = retry.command;
      const settle = async (operation: () => Promise<void>) => {
        // Avoid consuming another database connection on this same claim while
        // its renewal is still waiting for a row lock.
        await this.renewals.get(delivery);
        await operation();
        this.pending.delete(delivery);
      };
      const delivery: QueueCommandDelivery = {
        command: {
          commandId: `${command.scanJobId}:retry:${command.nextAttemptNumber}`,
          commandType: 'ingestion.scan.execute', schemaVersion: 1,
          correlationId: command.correlationId, causationId: command.causationId,
          payload: {
            tenantId: command.tenantId, workspaceId: command.workspaceId, scanJobId: command.scanJobId,
            interestId: command.interestId, sourceBindingId: command.sourceBindingId,
            scanPolicyId: command.scanPolicyId, providerKey: command.providerKey,
            sourceQuery: command.sourceQuery, attemptNumber: command.nextAttemptNumber,
            retryBudget: command.retryBudget,
          },
        },
        diagnostics: { redelivered: false, deadLetterCount: 0 },
        ack: () => settle(() => retry.ack()),
        nack: (params) => settle(() => retry.nack(params)),
      };
      this.pending.set(delivery, retry);
      return delivery;
    });
    if (retries.length > 0) {
      this.timer = setInterval(() => {
        this.renewClaims();
      }, renewIntervalMs);
    }
  }

  owns(delivery: QueueCommandDelivery): boolean {
    return !this.lost.has(delivery);
  }

  /** Revalidate a claimed retry immediately before handing it to the handler. */
  async prepare(delivery: QueueCommandDelivery): Promise<boolean> {
    if (!this.deliveries.includes(delivery)) return true;
    while (!this.stopping && this.pending.has(delivery) && !this.lost.has(delivery)) {
      const current = this.renewals.get(delivery);
      if (current !== undefined) {
        await current;
        return !this.stopping && this.pending.has(delivery) && !this.lost.has(delivery);
      }
      const retry = this.pending.get(delivery)!;
      const source = retrySourceKey(retry);
      const sameSource = [...this.renewals].find(([entry]) => {
        const owner = this.pending.get(entry);
        return owner !== undefined && retrySourceKey(owner) === source;
      });
      if (sameSource !== undefined) {
        await sameSource[1];
        continue;
      }
      if (this.renewals.size >= MAX_CONCURRENT_RENEWALS) {
        await Promise.race(this.renewals.values());
        continue;
      }
      this.renewalQueue.delete(delivery);
      await this.startRenewal(delivery, retry);
      return !this.stopping && this.pending.has(delivery) && !this.lost.has(delivery);
    }
    return false;
  }

  async stopRenewal(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.stopping = true;
    this.renewalQueue.clear();
    await Promise.all(this.renewals.values());
  }

  async releaseUnsettled(): Promise<void> {
    const stopped = this.stopRenewal();
    // Each settlement waits only for its own renewal, so a blocked source does
    // not consume an additional database connection or delay unrelated releases.
    const outcomes = await Promise.allSettled([...this.pending.keys()].map((delivery) => delivery.nack({ requeue: true })));
    this.pending.clear();
    await stopped;
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
  }

  private renewClaims(): void {
    for (const delivery of this.pending.keys()) {
      if (!this.renewals.has(delivery) && !this.lost.has(delivery)) this.renewalQueue.add(delivery);
    }
    this.pumpRenewals();
  }

  private pumpRenewals(): void {
    while (!this.stopping && this.renewals.size < MAX_CONCURRENT_RENEWALS) {
      const delivery = [...this.renewalQueue].find((entry) => {
        const retry = this.pending.get(entry);
        return retry === undefined || !this.renewingSources.has(retrySourceKey(retry));
      });
      if (delivery === undefined) return;
      this.renewalQueue.delete(delivery);
      const retry = this.pending.get(delivery);
      if (retry === undefined || this.lost.has(delivery)) continue;
      void this.startRenewal(delivery, retry);
    }
  }

  private startRenewal(delivery: QueueCommandDelivery, retry: ScanRetryDelivery): Promise<void> {
    const source = retrySourceKey(retry);
    this.renewingSources.add(source);
    const renewal = Promise.resolve().then(() => retry.renew(this.clock.now())).then((owned) => {
      if (!owned && this.pending.has(delivery)) this.lost.add(delivery);
    }).catch((error: unknown) => {
      if (!this.pending.has(delivery)) return;
      this.lost.add(delivery);
      this.logger.error('scan retry claim renewal failed', {
        commandId: delivery.command.commandId,
        error: error instanceof Error ? error.message : 'Unknown retry renewal failure',
        worker: 'ingestion-worker',
      });
    }).finally(() => {
      this.renewals.delete(delivery);
      this.renewingSources.delete(source);
      this.pumpRenewals();
    });
    this.renewals.set(delivery, renewal);
    return renewal;
  }
}

function retrySourceKey(retry: ScanRetryDelivery): string {
  const { tenantId, workspaceId, sourceBindingId } = retry.command;
  return JSON.stringify([tenantId.toLowerCase(), workspaceId.toLowerCase(), sourceBindingId.toLowerCase()]);
}
