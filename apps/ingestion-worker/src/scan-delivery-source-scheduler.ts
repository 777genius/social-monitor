import type { QueueCommandDelivery } from './scan-command-queue-reader';

/** Schedule only distinct source bindings together. A failure to settle stops new work;
 * already executing deliveries remain owned until they finish. */
export async function runSourceScopedDeliveries(
  deliveries: readonly QueueCommandDelivery[], concurrency: number,
  execute: (delivery: QueueCommandDelivery) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new Error('Scan delivery concurrency must be between 1 and 4');
  }
  const pending = deliveries.map((delivery) => ({ delivery, key: sourceKey(delivery) }));
  const active = new Map<string, Promise<void>>();
  let failure: { error: unknown } | undefined;
  while (pending.length > 0 || active.size > 0) {
    while (failure === undefined && active.size < concurrency) {
      const index = pending.findIndex(({ key }) => !active.has(key));
      if (index < 0) break;
      const [next] = pending.splice(index, 1);
      if (next === undefined) throw new Error('Scan delivery scheduling invariant failed');
      const operation = Promise.resolve().then(() => execute(next.delivery)).catch((error: unknown) => {
        failure ??= { error };
      }).finally(() => { active.delete(next.key); });
      active.set(next.key, operation);
    }
    if (active.size === 0) break;
    await Promise.race(active.values());
  }
  if (failure !== undefined) throw failure.error;
}

function sourceKey(delivery: QueueCommandDelivery): string {
  const { tenantId, workspaceId, sourceBindingId } = delivery.command.payload;
  if (typeof tenantId !== 'string' || typeof workspaceId !== 'string' || typeof sourceBindingId !== 'string' ||
      tenantId.length === 0 || workspaceId.length === 0 || sourceBindingId.length === 0) return 'invalid';
  // UUID case is not significant in PostgreSQL. Use one lane even for mixed-case messages.
  return JSON.stringify([tenantId.toLowerCase(), workspaceId.toLowerCase(), sourceBindingId.toLowerCase()]);
}
