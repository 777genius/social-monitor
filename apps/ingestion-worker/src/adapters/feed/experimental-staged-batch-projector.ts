import type { SourceObservationBatchScope } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-observation-batch-reader';
import type { SourceObservationInboxEntry } from '@social-monitor/ingestion/ports';
import type { StagedProjectionProgress } from './experimental-staged-projection-progress';

type StagedBatchProjectorDependencies = {
  readonly reader: { read(scope: SourceObservationBatchScope): Promise<readonly SourceObservationInboxEntry[]> };
  readonly itemProjector: { project(scope: SourceObservationBatchScope & { readonly externalId: string }): Promise<unknown> };
  readonly progress: { check(scope: SourceObservationBatchScope): Promise<StagedProjectionProgress> };
};

/**
 * Drives already sealed observations through independent item transactions.
 * This is not scan completion or permission to advance a provider cursor.
 * The calling dispatcher must supply tenant context and process confinement.
 */
export class ExperimentalStagedBatchProjector {
  constructor(private readonly dependencies: StagedBatchProjectorDependencies) {}

  async project(scope: SourceObservationBatchScope, maxItems: number, after?: string): Promise<{
    readonly attempted: number; readonly failed: number; readonly nextAfter?: string; readonly progress: StagedProjectionProgress;
  }> {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 100) throw new Error('Invalid staged projection limit');
    const observations = await this.dependencies.reader.read(scope);
    const identities = observations.map(item => item.externalId);
    if (identities.some(id => !id.trim()) || new Set(identities).size !== identities.length) {
      throw new Error('Invalid staged projection batch identities');
    }
    // Stable ordering makes replays deterministic. Already projected items are
    // idempotent through same-transaction receipts in the item projector.
    identities.sort();
    if (after !== undefined && (!after.trim() || !identities.includes(after))) throw new Error('Invalid staged projection continuation');
    const start = after === undefined ? 0 : identities.indexOf(after) + 1;
    const selected = identities.slice(start, start + maxItems);
    let failed = 0;
    for (const externalId of selected) {
      try { await this.dependencies.itemProjector.project({ ...scope, externalId }); }
      catch { failed += 1; }
    }
    const progress = await this.dependencies.progress.check(scope);
    if (progress.total !== identities.length) throw new Error('Staged projection progress changed');
    return { attempted: selected.length, failed, ...(start + selected.length < identities.length
      ? { nextAfter: selected[selected.length - 1]! } : {}), progress };
  }
}
