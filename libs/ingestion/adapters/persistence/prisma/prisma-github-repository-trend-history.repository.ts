import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import { isDeepStrictEqual } from 'node:util';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import type {
  GitHubRepositoryTrendHistoryRepositoryPort,
  SaveGitHubRepositoryTrendHistoryCommand,
  SaveGitHubRepositoryTrendHistoryResult,
} from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { lockSourceAdmission } from './prisma-source-admission-fence';

type TransactionalClient = PrismaIngestionClient & { readonly $transaction?: <T>(
  operation: (transaction: PrismaIngestionClient) => Promise<T>,
  options: { readonly isolationLevel: 'Serializable' },
) => Promise<T> };

export class PrismaGitHubRepositoryTrendHistoryRepository implements GitHubRepositoryTrendHistoryRepositoryPort {
  constructor(
    private readonly prisma: PrismaIngestionClient,
    private readonly ids: IdGenerator,
  ) {}

  async saveBatch(
    command: SaveGitHubRepositoryTrendHistoryCommand,
  ): Promise<SaveGitHubRepositoryTrendHistoryResult> {
    for (const record of command.records) {
      if (command.scan !== undefined && (record.tenantId !== command.scan.tenantId ||
        record.workspaceId !== command.scan.workspaceId || record.sourceBindingId !== command.scan.sourceBindingId ||
        record.scanJobId !== command.scan.scanJobId || command.scan.providerKey !== 'github-repo-radar')) {
        throw new Error('Trend history source admission mismatch');
      }
      await withPrismaWriteRetry(async () => {
        const write = async (prisma: PrismaIngestionClient): Promise<void> => {
          if (command.scan !== undefined) {
            await prisma.$queryRaw`SELECT set_config('lock_timeout','1000ms',true)`;
          }
          if (command.scan !== undefined && !await lockSourceAdmission(prisma, command.scan, command.scan)) {
            throw new Error('Trend history source admission unavailable');
          }
          if (command.scan !== undefined) {
            const sources = await prisma.$queryRaw<readonly { id: string }[]>`
              SELECT id FROM public.source_items WHERE id=${record.sourceItemId}::uuid
                AND tenant_id=${record.tenantId}::uuid AND workspace_id=${record.workspaceId}::uuid
                AND source_binding_id=${record.sourceBindingId}::uuid AND provider_key=${command.scan.providerKey}
              FOR SHARE`;
            if (sources.length !== 1) throw new Error('Trend history source item unavailable');
          }
          await prisma.gitHubRepositoryTrendCandidate.upsert({
            where: {
              tenantId_workspaceId_scanJobId_repositoryFullName_primaryWindow: {
                tenantId: record.tenantId,
                workspaceId: record.workspaceId,
                scanJobId: record.scanJobId,
                repositoryFullName: record.repositoryFullName,
                primaryWindow: record.primaryWindow,
              },
            },
            update: candidateData(record),
            create: {
              id: this.ids.generate(),
              ...candidateData(record),
            },
          });
          const snapshot = await prisma.gitHubRepositoryTrendSnapshot.upsert({
            where: {
              tenantId_workspaceId_repositoryFullName_checkedAt: {
                tenantId: record.tenantId,
                workspaceId: record.workspaceId,
                repositoryFullName: record.repositoryFullName,
                checkedAt: record.checkedAt,
              },
            },
            // This snapshot key is shared by bindings; an admitted scan may
            // reuse an existing snapshot but must not overwrite another source.
            update: command.scan === undefined ? snapshotData(record) : {},
            create: {
              id: this.ids.generate(),
              ...snapshotData(record),
            },
          });
          if (command.scan !== undefined && !sameSnapshot(snapshot, snapshotData(record))) {
            throw new Error('Shared trend snapshot conflicts with source observation');
          }
          await prisma.gitHubRepositoryTrendResult.upsert({
            where: {
              tenantId_workspaceId_scanJobId_repositoryFullName_primaryWindow: {
                tenantId: record.tenantId,
                workspaceId: record.workspaceId,
                scanJobId: record.scanJobId,
                repositoryFullName: record.repositoryFullName,
                primaryWindow: record.primaryWindow,
              },
            },
            update: resultData(record),
            create: {
              id: this.ids.generate(),
              ...resultData(record),
            },
          });
        };
        if (command.scan === undefined) return write(this.prisma);
        const transaction = (this.prisma as TransactionalClient).$transaction;
        if (transaction === undefined) throw new Error('Trend history source admission requires a transaction');
        await transaction.call(this.prisma, write, { isolationLevel: 'Serializable' });
      });
    }

    return { saved: command.records.length };
  }
}

type TrendRecord = SaveGitHubRepositoryTrendHistoryCommand['records'][number];

const sameSnapshot = (actual: unknown, expected: ReturnType<typeof snapshotData>): boolean =>
  typeof actual === 'object' && actual !== null && Object.entries(expected).every(([key, value]) =>
    isDeepStrictEqual((actual as Record<string, unknown>)[key], value));

const candidateData = (record: TrendRecord) => ({
  tenantId: record.tenantId,
  workspaceId: record.workspaceId,
  interestId: record.interestId,
  sourceBindingId: record.sourceBindingId,
  scanJobId: record.scanJobId,
  repositoryFullName: record.repositoryFullName,
  primaryWindow: record.primaryWindow,
  stars24h: record.stars24h,
  stars48h: record.stars48h,
  stars7d: record.stars7d,
  stars30d: record.stars30d,
  stars90d: record.stars90d,
  rank: record.rank,
  observedAt: record.observedAt,
  source: record.source,
  metadata: record.metadata,
});

const snapshotData = (record: TrendRecord) => ({
  tenantId: record.tenantId,
  workspaceId: record.workspaceId,
  repositoryFullName: record.repositoryFullName,
  repositoryUrl: record.repositoryUrl,
  description: record.description ?? null,
  language: record.language ?? null,
  topics: [...record.topics],
  license: record.license ?? null,
  totalStars: record.totalStars,
  stars24h: record.stars24h,
  stars48h: record.stars48h,
  stars7d: record.stars7d,
  stars30d: record.stars30d,
  stars90d: record.stars90d,
  checkedAt: record.checkedAt,
  source: record.source,
  metadata: record.metadata,
});

const resultData = (record: TrendRecord) => ({
  tenantId: record.tenantId,
  workspaceId: record.workspaceId,
  interestId: record.interestId,
  sourceBindingId: record.sourceBindingId,
  scanJobId: record.scanJobId,
  sourceItemId: record.sourceItemId,
  repositoryFullName: record.repositoryFullName,
  repositoryUrl: record.repositoryUrl,
  primaryWindow: record.primaryWindow,
  rank: record.rank,
  checkedAt: record.checkedAt,
  observedAt: record.observedAt,
  source: record.source,
  metadata: record.metadata,
});
