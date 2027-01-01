import { withPrismaWriteRetry } from "@social-monitor/platform-persistence";
import {
  normalizeJsonObject,
  type IdGenerator,
  type JsonObject,
} from "@social-monitor/shared-kernel";
import type {
  FeedProjectionPort,
  ProjectFeedItemsCommand,
  ProjectFeedItemsResult,
  ProjectedFeedItemRef,
} from "@social-monitor/ingestion/ports";
import {
  assertGitHubTrendingDurableObservationCoherence,
  assertGitHubTrendingSnapshotBatchIntegrity,
  buildSourceEngagementMetrics,
  sourceMetadataWithoutEngagementMetrics,
} from "@social-monitor/ingestion/domain";

import type { PrismaFeedClient } from "./prisma-feed-client";
import { lockFeedScanAdmission } from "./feed-scan-admission-fence";
import { feedItemFromPrisma } from "./prisma-feed-records";
import { feedSignalBaselineSampleFromItem } from "../../../domain";
import { feedDedupeKeyForItem } from "../feed-dedupe-key";
import {
  assertFeedProjectionCommandIntegrity,
  assertFeedProjectionSourceItemBinding,
  feedBodyPreviewForProjection,
  feedProviderMetadataForProjection,
} from "../feed-projection-content";
import {
  deepMergeJson,
  maxDate,
} from "./prisma-source-engagement-projection-helpers";

type TransactionalPrismaFeedClient = PrismaFeedClient & {
  readonly $transaction?: <Result>(
    operation: (transaction: PrismaFeedClient) => Promise<Result>,
    options: { readonly isolationLevel: "Serializable" },
  ) => Promise<Result>;
};

export class PrismaFeedProjectionAdapter implements FeedProjectionPort {
  constructor(
    private readonly prisma: PrismaFeedClient,
    private readonly ids: IdGenerator,
  ) {}

  async project(
    command: ProjectFeedItemsCommand,
  ): Promise<ProjectFeedItemsResult> {
    assertFeedProjectionCommandIntegrity(command);
    assertGitHubTrendingSnapshotBatchIntegrity({
      providerKey: command.providerKey,
      items: command.sourceItems.map((item) => item.toSnapshot()),
    });
    if (command.scan !== undefined && this.transaction() === undefined) {
      throw new Error("Scan feed projection requires a database transaction");
    }
    const plans = command.sourceItems.map((sourceItem) => {
      const snapshot = sourceItem.toSnapshot();
      assertFeedProjectionSourceItemBinding(command, snapshot);
      return {
        snapshot,
        dedupeKey: feedDedupeKeyForItem({
          canonicalUrl: snapshot.canonicalUrl,
          sourceBindingId: snapshot.sourceBindingId,
          providerMetadata: snapshot.metadata,
        }),
        bodyPreview: feedBodyPreviewForProjection({
          body: snapshot.body,
          providerMetadata: snapshot.metadata,
        }),
        providerMetadata: feedProviderMetadataForProjection({
          providerMetadata: snapshot.metadata,
          snapshots: command.snapshots,
        }),
        feedItemId: this.ids.generate(),
        baselineId: undefined as string | undefined,
      };
    });
    const execute = () =>
      withPrismaWriteRetry(() =>
        this.inSerializableTransaction(async (transaction) => {
          if (command.scan !== undefined && !await lockFeedScanAdmission(transaction, command)) {
            throw new Error("Scan feed admission unavailable");
          }
          const projectedItems: ProjectedFeedItemRef[] = [];
          for (const plan of plans) {
            const existingFeedItem = await transaction.feedItem.findFirst({
              where: {
                tenantId: command.tenantId,
                workspaceId: command.workspaceId,
                interestId: command.interestId,
                sourceItemId: plan.snapshot.id,
                status: "VISIBLE",
              },
            });
            // Another binding may have committed a newer version while this
            // scan was between source persistence and feed projection. Read in
            // the same Serializable transaction so retries see its true owner.
            const currentSource = await transaction.sourceItem?.findFirst({
              where: {
                tenantId: command.tenantId,
                workspaceId: command.workspaceId,
                providerKey: command.providerKey,
                providerItemId: plan.snapshot.externalId,
              },
            });
            if (currentSource !== undefined && currentSource !== null &&
                currentSource.id === plan.snapshot.id && currentSource.sourceBindingId !== undefined &&
                (currentSource.lastObservedAt ?? currentSource.observedAt) !== undefined &&
                currentSource.sourceBindingId !== command.sourceBindingId &&
                (currentSource.lastObservedAt ?? currentSource.observedAt)!.getTime() >= plan.snapshot.ingestedAt.getTime()) {
              // Source identity is workspace-wide, but feed identity is per
              // interest. A newer observation in another interest must not
              // prevent this interest from projecting its own feed item.
              const owner = await transaction.sourceBinding?.findFirst({ where: {
                id: currentSource.sourceBindingId, tenantId: command.tenantId,
                workspaceId: command.workspaceId,
              } });
              if (owner === undefined || owner === null) {
                throw new Error("Newer source observation owner is unavailable");
              }
              if (owner.interestId === command.interestId) {
                // A row owned by that binding may be from an older scan. We
                // cannot prove which source revision it contains, so do not
                // advance this scan's cursor on the strength of its owner.
                throw new Error("Newer source observation has not been verified in feed projection");
              }
              // Another interest owns the shared source row. If this interest
              // already projects a third binding, its relative version is
              // unknown; retry rather than overwrite that feed projection.
              if (existingFeedItem !== null && existingFeedItem.sourceBindingId !== command.sourceBindingId) {
                throw new Error("Feed projection owner is ambiguous across interests");
              }
            }
            const engagementSnapshot =
              (await transaction.sourceItemEngagementSnapshot?.findUnique({
                where: {
                  tenantId_workspaceId_sourceItemId: {
                    tenantId: command.tenantId,
                    workspaceId: command.workspaceId,
                    sourceItemId: plan.snapshot.id,
                  },
                },
              })) ?? null;
            const authoritativeObservedAt = maxDate(
              engagementSnapshot?.lastObservedAt ?? null,
              plan.snapshot.ingestedAt,
            );
            const update = {
              sourceItemId: plan.snapshot.id,
              sourceBindingId: command.sourceBindingId,
              providerKey: command.providerKey,
              // Capturing a shared article enriches a post; it cannot replace
              // that existing post's durable feed identity with another post's.
              dedupeKey: existingFeedItem?.dedupeKey ?? plan.dedupeKey,
              canonicalUrl: plan.snapshot.canonicalUrl,
              title: plan.snapshot.title,
              bodyPreview: plan.bodyPreview,
              authorHandle: plan.snapshot.authorHandle ?? null,
              providerMetadata:
                existingFeedItem !== null &&
                engagementSnapshot !== null &&
                plan.snapshot.ingestedAt.getTime() <=
                  engagementSnapshot.lastObservedAt.getTime()
                  ? providerMetadataPreservingEngagement({
                      providerKey: command.providerKey,
                      incoming: plan.providerMetadata,
                      current: existingFeedItem.providerMetadata,
                    })
                  : plan.providerMetadata,
            };
            const feedItem =
              existingFeedItem !== null &&
              transaction.feedItem.update !== undefined
                ? await transaction.feedItem.update({
                    where: { id: existingFeedItem.id },
                    data: update,
                  })
                : await transaction.feedItem.upsert({
                    where: {
                      tenantId_interestId_dedupeKey: {
                        tenantId: command.tenantId,
                        interestId: command.interestId,
                        dedupeKey: update.dedupeKey,
                      },
                    },
                    update,
                    create: {
                      id: plan.feedItemId,
                      tenantId: command.tenantId,
                      workspaceId: command.workspaceId,
                      interestId: command.interestId,
                      ...update,
                      publishedAt: plan.snapshot.publishedAt,
                      observedAt: plan.snapshot.ingestedAt,
                      status: "VISIBLE",
                    },
                  });
            assertGitHubTrendingDurableObservationCoherence({
              providerKey: command.providerKey,
              incomingObservedAt: plan.snapshot.ingestedAt,
              persistedObservedAt: feedItem.observedAt,
            });
            const signalSample = feedSignalBaselineSampleFromItem(
              feedItemFromPrisma(feedItem),
            );
            if (signalSample === undefined) {
              await transaction.feedSignalBaselineSample.deleteMany({
                where: {
                  tenantId: command.tenantId,
                  workspaceId: command.workspaceId,
                  feedItemId: feedItem.id,
                },
              });
            } else {
              await transaction.feedSignalBaselineSample.upsert({
                where: {
                  tenantId_workspaceId_feedItemId: {
                    tenantId: command.tenantId,
                    workspaceId: command.workspaceId,
                    feedItemId: feedItem.id,
                  },
                },
                update: {
                  interestId: command.interestId,
                  providerKey: signalSample.providerKey,
                  sourceKey: signalSample.sourceKey,
                  contentType: signalSample.contentType,
                  strength: signalSample.strength,
                  publishedAt: signalSample.publishedAt,
                  observedAt: authoritativeObservedAt,
                },
                create: {
                  id:
                    plan.baselineId ??
                    (plan.baselineId = this.ids.generate()),
                  tenantId: command.tenantId,
                  workspaceId: command.workspaceId,
                  interestId: command.interestId,
                  feedItemId: feedItem.id,
                  providerKey: signalSample.providerKey,
                  sourceKey: signalSample.sourceKey,
                  contentType: signalSample.contentType,
                  strength: signalSample.strength,
                  publishedAt: signalSample.publishedAt,
                  observedAt: authoritativeObservedAt,
                },
              });
            }
            projectedItems.push({
              sourceItemId: plan.snapshot.id,
              sourceExternalId: plan.snapshot.externalId,
              feedItemId: feedItem.id,
            });
          }
          return {
            projected: projectedItems.length,
            projectedItems,
          };
        }),
      );

    const supportsTransactions = this.transaction() !== undefined;
    try {
      return await execute();
    } catch (error) {
      if (!supportsTransactions || !isUniqueConflict(error)) {
        throw error;
      }
      return execute();
    }
  }

  private transaction():
    | TransactionalPrismaFeedClient["$transaction"]
    | undefined {
    return (this.prisma as TransactionalPrismaFeedClient).$transaction;
  }

  private inSerializableTransaction<Result>(
    operation: (transaction: PrismaFeedClient) => Promise<Result>,
  ): Promise<Result> {
    const transaction = this.transaction();
    return transaction === undefined
      ? operation(this.prisma)
      : (transaction.call(this.prisma, operation, {
          isolationLevel: "Serializable",
        }) as Promise<Result>);
  }
}

const providerMetadataPreservingEngagement = (params: {
  readonly providerKey: string;
  readonly incoming: JsonObject;
  readonly current: unknown;
}): JsonObject => {
  const current = normalizeJsonObject(params.current);
  const engagement = buildSourceEngagementMetrics({
    providerKey: params.providerKey,
    metadata: current,
  });
  if (
    engagement.metrics === null ||
    engagement.metricsFingerprint === undefined ||
    !engagement.qualityFlags.metadataKindKnown ||
    engagement.qualityFlags.invalidMetricValue ||
    engagement.qualityFlags.conflictingAliases
  ) {
    return current;
  }

  return deepMergeJson(
    sourceMetadataWithoutEngagementMetrics({
      providerKey: params.providerKey,
      metadata: params.incoming,
    }),
    engagement.providerMetadataPatch,
  );
};

const isUniqueConflict = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { readonly code?: unknown }).code === "P2002";
