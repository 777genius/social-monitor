import { isDeepStrictEqual } from "node:util";
import type { JsonObject, TenantId, WorkspaceId } from "@social-monitor/shared-kernel";
import { ScanAttempt } from "../../libs/ingestion/domain";
import type { ScanAttemptRepositoryPort } from "../../libs/ingestion/ports";
import { assert } from "./check-ingestion-feed-prisma-persistence-assertions";

export async function assertScanAttemptPersistence(
  scanAttempts: ScanAttemptRepositoryPort,
  scope: { readonly tenantId: TenantId; readonly workspaceId: WorkspaceId; readonly sourceBindingId: string },
  startedAt: Date,
): Promise<void> {
  const { tenantId: tenant, workspaceId: workspace, sourceBindingId } = scope;
  const startedAttempt = ScanAttempt.start({
    scanJobId: "00000000-0000-7000-8000-000000000405",
    tenantId: tenant,
    workspaceId: workspace,
    sourceBindingId,
    attemptNumber: 1,
    startedAt: startedAt,
  });
  await scanAttempts.save(startedAttempt);
  const runningAttempt = await scanAttempts.findByScanJob({
    tenantId: tenant,
    workspaceId: workspace,
    scanJobId: startedAttempt.toSnapshot().scanJobId,
  });
  assert(
    runningAttempt?.toSnapshot().status === "running",
    "scan attempt must persist running state",
  );

  await scanAttempts.save(
    startedAttempt.succeed({
      finishedAt: new Date("2026-06-07T00:00:05.000Z"),
      fetched: 2,
      inserted: 1,
      skippedDuplicates: 1,
      projected: 2,
    }),
  );
  const completedAttempt = await scanAttempts.findByScanJob({
    tenantId: tenant,
    workspaceId: workspace,
    scanJobId: startedAttempt.toSnapshot().scanJobId,
  });
  const completedAttemptSnapshot = completedAttempt?.toSnapshot();
  assert(
    completedAttemptSnapshot?.status === "succeeded",
    "scan attempt must persist terminal state",
  );
  assert(
    completedAttemptSnapshot.inserted === 1,
    "scan attempt counters must round-trip",
  );

  const failureMetadata: JsonObject = {
    providerKey: "x-twitter",
    kind: "rate_limited",
    retryable: true,
    retryAfterMs: 900_000,
    rateLimitResetAt: "2026-06-07T00:15:00.000Z",
  };
  const failedAttempt = ScanAttempt.start({
    scanJobId: "00000000-0000-7000-8000-000000000407",
    tenantId: tenant,
    workspaceId: workspace,
    sourceBindingId,
    attemptNumber: 1,
    startedAt: startedAt,
  }).fail({
    finishedAt: new Date("2026-06-07T00:00:05.000Z"),
    failureReason: "provider=x-twitter kind=rate_limited",
    terminalFailure: true,
    failureMetadata,
  });
  await scanAttempts.save(failedAttempt);
  const persistedFailure = await scanAttempts.findByScanJob({
    tenantId: tenant,
    workspaceId: workspace,
    scanJobId: failedAttempt.toSnapshot().scanJobId,
  });
  assert(
    isDeepStrictEqual(persistedFailure?.toSnapshot().failureMetadata, failureMetadata),
    "scan attempt provider failure metadata must round-trip through persistence",
  );
  const retriedAttempt = ScanAttempt.start({
    scanJobId: failedAttempt.toSnapshot().scanJobId,
    tenantId: tenant,
    workspaceId: workspace,
    sourceBindingId,
    attemptNumber: 2,
    startedAt: new Date("2026-06-07T00:01:00.000Z"),
  });
  await scanAttempts.save(retriedAttempt);
  const clearedFailure = await scanAttempts.findByScanJob({
    tenantId: tenant,
    workspaceId: workspace,
    scanJobId: failedAttempt.toSnapshot().scanJobId,
  });
  assert(
    clearedFailure?.toSnapshot().failureMetadata === undefined,
    "starting a new scan attempt must clear the prior failure metadata",
  );
}
