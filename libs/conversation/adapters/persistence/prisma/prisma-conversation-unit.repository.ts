import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import {
  contentHashForConversationUnit,
  conversationSignalBaselineSampleFromUnit,
  type ConversationSignalBaselineSample,
  type ConversationUnit,
} from '../../../domain';
import type {
  ConversationSignalBaselineRepositoryPort,
  ListConversationSignalBaselineSamplesQuery,
} from '../../../ports/conversation-signal-baseline-repository.port';
import type {
  ConversationUnitRepositoryPort,
  ListConversationUnitsByRootQuery,
  SaveConversationUnitsCommand,
  SaveConversationUnitsResult,
} from '../../../ports/conversation-unit-repository.port';
import type { PrismaConversationClient } from '@social-monitor/platform-persistence/prisma-conversation-client';
import {
  conversationSignalBaselineSampleFromPrisma,
  conversationUnitFromPrisma,
} from './prisma-conversation-records';

type ScanConversationClient = PrismaConversationClient & {
  readonly $queryRaw?: <T>(query: TemplateStringsArray, ...values: readonly unknown[]) => Promise<T>;
  readonly $transaction?: <T>(operation: (transaction: ScanConversationClient) => Promise<T>,
    options: { readonly isolationLevel: 'Serializable' }) => Promise<T>;
};

export class PrismaConversationUnitRepository
  implements ConversationUnitRepositoryPort, ConversationSignalBaselineRepositoryPort
{
  constructor(
    private readonly prisma: PrismaConversationClient,
    private readonly ids: IdGenerator,
    private readonly archiveOuterTransaction = false,
  ) {}

  /** Caller owns the Serializable transaction, admission, absence checks and readback. */
  static forArchiveTransaction(prisma: PrismaConversationClient, ids: IdGenerator) {
    return new PrismaConversationUnitRepository(prisma, ids, true);
  }

  async saveBatch(
    command: SaveConversationUnitsCommand,
  ): Promise<SaveConversationUnitsResult> {
    let saved = 0;

    for (const unit of command.units) {
      const snapshot = unit.toSnapshot();

      if (
        snapshot.tenantId !== command.tenantId ||
        snapshot.workspaceId !== command.workspaceId ||
        (command.scan !== undefined && (snapshot.sourceBindingId !== command.scan.sourceBindingId ||
          snapshot.providerKey !== command.scan.providerKey))
      ) {
        if (command.scan !== undefined) throw new Error('Scan conversation scope mismatch');
        continue;
      }

      await withPrismaWriteRetry(async () => {
        const write = async (client: PrismaConversationClient) => {
          const record = await client.conversationUnit.upsert({
            where: {
              tenantId_providerKey_providerUnitId: {
                tenantId: command.tenantId,
                providerKey: snapshot.providerKey,
                providerUnitId: snapshot.providerUnitId,
              },
            },
            update: {
              interestId: snapshot.interestId,
              sourceBindingId: snapshot.sourceBindingId,
              rootFeedItemId: snapshot.rootFeedItemId,
              rootProviderItemId: snapshot.rootProviderItemId,
              providerKey: snapshot.providerKey,
              providerUnitId: snapshot.providerUnitId,
              canonicalUrl: snapshot.canonicalUrl,
              authorHandle: snapshot.authorHandle ?? null,
              body: snapshot.body,
              publishedAt: snapshot.publishedAt,
              observedAt: snapshot.observedAt,
              threadExternalId: snapshot.threadExternalId,
              parentProviderUnitId: snapshot.parentProviderUnitId ?? null,
              depth: snapshot.depth,
              role: snapshot.role,
              providerMetadata: snapshot.providerMetadata ?? null,
              contentHash: contentHashForConversationUnit(snapshot),
              schemaVersion: snapshot.schemaVersion,
            },
            create: {
              id: snapshot.id,
              tenantId: command.tenantId,
              workspaceId: command.workspaceId,
              interestId: snapshot.interestId,
              sourceBindingId: snapshot.sourceBindingId,
              rootFeedItemId: snapshot.rootFeedItemId,
              rootProviderItemId: snapshot.rootProviderItemId,
              providerKey: snapshot.providerKey,
              providerUnitId: snapshot.providerUnitId,
              canonicalUrl: snapshot.canonicalUrl,
              authorHandle: snapshot.authorHandle ?? null,
              body: snapshot.body,
              publishedAt: snapshot.publishedAt,
              observedAt: snapshot.observedAt,
              threadExternalId: snapshot.threadExternalId,
              parentProviderUnitId: snapshot.parentProviderUnitId ?? null,
              depth: snapshot.depth,
              role: snapshot.role,
              providerMetadata: snapshot.providerMetadata ?? null,
              contentHash: contentHashForConversationUnit(snapshot),
              schemaVersion: snapshot.schemaVersion,
            },
          });
          const savedUnit = conversationUnitFromPrisma(record);
          const sample = conversationSignalBaselineSampleFromUnit(savedUnit);

          if (sample !== undefined) {
            await client.conversationSignalBaselineSample.upsert({
              where: {
                tenantId_workspaceId_conversationUnitId: {
                  tenantId: command.tenantId,
                  workspaceId: command.workspaceId,
                  conversationUnitId: record.id,
                },
              },
              update: baselineSampleWrite(sample),
              create: {
                id: this.ids.generate(),
                tenantId: command.tenantId,
                workspaceId: command.workspaceId,
                conversationUnitId: record.id,
                ...baselineSampleWrite(sample),
              },
            });
          }
        };
        if (command.scan === undefined) return write(this.prisma);
        const scan = command.scan;
        const client = this.prisma as ScanConversationClient;
        if (typeof client.$transaction !== 'function' || !scan.admissionId || !scan.scanJobId) {
          throw new Error('Scan conversation requires an admitted transaction');
        }
        return client.$transaction(async (transaction) => {
          if (typeof transaction.$queryRaw !== 'function') throw new Error('Scan conversation admission unavailable');
          const rows = await transaction.$queryRaw<readonly { id: string }[]>`
            SELECT "id" FROM public."source_scan_admissions"
            WHERE "id" = ${scan.admissionId}::uuid AND "tenant_id" = ${command.tenantId}::uuid
              AND "workspace_id" = ${command.workspaceId}::uuid AND "source_binding_id" = ${scan.sourceBindingId}::uuid
              AND "provider_key" = ${scan.providerKey} AND "scan_job_id" = ${scan.scanJobId}::uuid
            FOR SHARE
          `;
          if (rows.length !== 1) throw new Error('Scan conversation admission unavailable');
          await write(transaction);
        }, { isolationLevel: 'Serializable' });
      });

      saved += 1;
    }

    return { saved };
  }

  /** Archive imports require an enclosing transaction and perform create-only writes. */
  async saveArchiveCommentsInsertOnly(
    command: SaveConversationUnitsCommand,
  ): Promise<SaveConversationUnitsResult> {
    if (command.scan !== undefined) throw new Error('Scan admission cannot authorize archive writes');
    if (!this.archiveOuterTransaction || this.prisma.conversationUnit.create === undefined) {
      throw new Error('Archived comment insert requires an outer transaction capability');
    }
    if (command.units.length !== 2) {
      throw new Error('Archived comment insert requires exactly two units');
    }
    const identities = command.units.map((unit) => unit.toSnapshot().providerUnitId);
    if (
      new Set(identities).size !== identities.length ||
      identities.some((id) => !/^t1_[a-z0-9]{4,12}$/u.test(id))
    ) {
      throw new Error('Archived comment insert identity invalid');
    }

    for (const unit of command.units) {
      const snapshot = unit.toSnapshot();
      if (
        snapshot.tenantId !== command.tenantId ||
        snapshot.workspaceId !== command.workspaceId ||
        snapshot.providerKey !== 'reddit' ||
        !assertRedditArchiveCommentUnit(snapshot)
      ) {
        throw new Error('Validated Reddit archived comment provenance required');
      }
      if (conversationSignalBaselineSampleFromUnit(unit) !== undefined) {
        throw new Error('Archived comment insert cannot mutate signal baselines');
      }
    }
    let saved = 0;
    for (const unit of command.units) {
      const snapshot = unit.toSnapshot();
      await this.prisma.conversationUnit.create({
        data: {
          id: snapshot.id,
          tenantId: snapshot.tenantId,
          workspaceId: snapshot.workspaceId,
          interestId: snapshot.interestId,
          sourceBindingId: snapshot.sourceBindingId,
          rootFeedItemId: snapshot.rootFeedItemId,
          rootProviderItemId: snapshot.rootProviderItemId,
          providerKey: snapshot.providerKey,
          providerUnitId: snapshot.providerUnitId,
          canonicalUrl: snapshot.canonicalUrl,
          authorHandle: snapshot.authorHandle ?? null,
          body: snapshot.body,
          publishedAt: snapshot.publishedAt,
          observedAt: snapshot.observedAt,
          threadExternalId: snapshot.threadExternalId,
          parentProviderUnitId: snapshot.parentProviderUnitId ?? null,
          depth: snapshot.depth,
          role: snapshot.role,
          providerMetadata: snapshot.providerMetadata ?? null,
          contentHash: contentHashForConversationUnit(snapshot),
          schemaVersion: snapshot.schemaVersion,
        },
      });
      saved += 1;
    }
    return { saved };
  }

  async listByRootFeedItemIds(
    query: ListConversationUnitsByRootQuery,
  ): Promise<readonly ConversationUnit[]> {
    if (query.rootFeedItemIds.length === 0) {
      return [];
    }

    const records = await this.prisma.conversationUnit.findMany({
      where: {
        tenantId: query.tenantId,
        workspaceId: query.workspaceId,
        rootFeedItemId: { in: query.rootFeedItemIds },
        observedAt: dateRange({
          lte: query.observedAtOrBefore,
          lt: query.observedBefore,
        }),
      },
      orderBy: [
        { rootFeedItemId: 'asc' },
        { depth: 'asc' },
        { publishedAt: 'desc' },
      ],
    });
    const grouped = new Map<string, ConversationUnit[]>();

    for (const record of records) {
      const unit = conversationUnitFromPrisma(record);
      const snapshot = unit.toSnapshot();
      const existing = grouped.get(snapshot.rootFeedItemId) ?? [];
      existing.push(unit);
      grouped.set(snapshot.rootFeedItemId, existing);
    }

    return [...grouped.values()].flatMap((units) =>
      units.slice(0, query.limitPerRoot),
    );
  }

  async listSamples(
    query: ListConversationSignalBaselineSamplesQuery,
  ): Promise<readonly ConversationSignalBaselineSample[]> {
    const records = await this.prisma.conversationSignalBaselineSample.findMany({
      where: {
        tenantId: query.tenantId,
        workspaceId: query.workspaceId,
        ...(query.interestId === undefined ? {} : { interestId: query.interestId }),
        observedAt: {
          gt: query.observedAfter,
          ...(query.observedAtOrBefore === undefined
            ? {}
            : { lte: query.observedAtOrBefore }),
          ...(query.observedBefore === undefined
            ? {}
            : { lt: query.observedBefore }),
        },
        ...(query.cohortFilters === undefined || query.cohortFilters.length === 0
          ? {}
          : {
              OR: query.cohortFilters.map((filter) => ({
                providerKey: filter.providerKey,
                sourceKey: filter.sourceKey,
                contentType: filter.contentType,
              })),
            }),
      },
      orderBy: [{ observedAt: 'desc' }, { conversationUnitId: 'desc' }],
      take: query.limit,
    });

    return records.map(conversationSignalBaselineSampleFromPrisma);
  }
}

const dateRange = (range: {
  readonly lte?: Date;
  readonly lt?: Date;
}) => range.lte === undefined && range.lt === undefined ? undefined : range;

const baselineSampleWrite = (sample: ConversationSignalBaselineSample) => ({
  interestId: sample.interestId,
  providerKey: sample.providerKey,
  sourceKey: sample.sourceKey,
  contentType: sample.contentType,
  strength: sample.strength,
  publishedAt: sample.publishedAt,
  observedAt: sample.observedAt,
});

const assertRedditArchiveCommentUnit = (
  snapshot: ReturnType<ConversationUnit['toSnapshot']>,
): boolean => {
  const archive = snapshot.providerMetadata?.redditArchiveComments;
  return (
    snapshot.providerMetadata?.kind === 'reddit_comment' &&
    snapshot.providerMetadata.contentType === 'comment' &&
    archive !== null &&
    typeof archive === 'object' &&
    !Array.isArray(archive) &&
    (archive as Record<string, unknown>).schemaVersion === 1 &&
    (archive as Record<string, unknown>).origin === 'arctic_shift' &&
    (archive as Record<string, unknown>).coverage ===
      'PARTIAL_ARCHIVED_OBSERVATIONS' &&
    (archive as Record<string, unknown>).deletionStatus === 'UNKNOWN' &&
    (archive as Record<string, unknown>).removalStatus === 'UNKNOWN' &&
    (archive as Record<string, unknown>).removalReason === null &&
    (archive as Record<string, unknown>).removedByCategory ===
      'UNKNOWN_ABSENT'
  );
};
