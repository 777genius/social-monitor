import { withPrismaWriteRetry } from "@social-monitor/platform-persistence";
import type { IdGenerator } from "@social-monitor/shared-kernel";

import { sourceCandidateMemoryRecordIsActive } from "../../../domain/policies/source-candidate-memory-policy";
import type {
  RememberSourceCandidatesCommand,
  ScreenSourceCandidatesCommand,
  ScreenSourceCandidatesResult,
  SourceCandidateMemoryDecision,
  SourceCandidateMemoryPort,
  SourceCandidateMemoryReasonCode,
  SourceCandidateMemoryRecord,
} from "../../../ports/source-candidate-memory.port";
import type { PrismaSourceCandidateMemoryClient } from "./prisma-ingestion-client";
import type { PrismaSourceCandidateMemoryRecord } from "./prisma-ingestion-records";

export class PrismaSourceCandidateMemoryRepository implements SourceCandidateMemoryPort {
  constructor(
    private readonly prisma: PrismaSourceCandidateMemoryClient,
    private readonly ids: IdGenerator,
  ) {}

  async screen(
    command: ScreenSourceCandidatesCommand,
  ): Promise<ScreenSourceCandidatesResult> {
    if (command.candidates.length === 0) {
      return { suppressedExternalIds: [], activeRecords: [] };
    }

    const records = await this.prisma.sourceCandidateMemory.findMany({
      where: {
        tenantId: command.tenantId,
        workspaceId: command.workspaceId,
        interestId: command.interestId,
        sourceBindingId: command.sourceBindingId,
        providerKey: command.providerKey,
        scopeFingerprint: command.scopeFingerprint,
        policyVersion: command.policyVersion,
        providerItemId: {
          in: command.candidates.map((candidate) => candidate.externalId),
        },
      },
    });
    const candidateByExternalId = new Map(
      command.candidates.map((candidate) => [candidate.externalId, candidate]),
    );
    const memoryRecords = records.map(sourceCandidateMemoryFromPrisma);
    const activeRecords = memoryRecords.flatMap((memoryRecord) => {
      const candidate = candidateByExternalId.get(memoryRecord.externalId);
      if (candidate === undefined) {
        return [];
      }

      return sourceCandidateMemoryRecordIsActive({
        record: memoryRecord,
        scope: command,
        candidate,
        now: command.screenedAt,
      })
        ? [memoryRecord]
        : [];
    });

    return {
      suppressedExternalIds: activeRecords.map((record) => record.externalId),
      activeRecords,
      records: memoryRecords,
    };
  }

  async remember(command: RememberSourceCandidatesCommand): Promise<void> {
    const expired = await this.prisma.sourceCandidateMemory.findMany({
      where: {
        tenantId: command.tenantId,
        workspaceId: command.workspaceId,
        sourceBindingId: command.sourceBindingId,
        providerKey: command.providerKey,
        expiresAt: { lte: command.rememberedAt },
      },
      orderBy: { expiresAt: "asc" },
      take: 500,
    });
    if (expired.length > 0) {
      await withPrismaWriteRetry(() =>
        this.prisma.sourceCandidateMemory.deleteMany({
          where: {
            tenantId: command.tenantId,
            workspaceId: command.workspaceId,
            sourceBindingId: command.sourceBindingId,
            providerKey: command.providerKey,
            expiresAt: { lte: command.rememberedAt },
            id: { in: expired.map((record) => record.id) },
            expiresAt: { lte: command.rememberedAt },
          },
        }),
      );
    }
    for (const candidate of command.candidates) {
      const scopeKey = {
        tenantId: command.tenantId,
        workspaceId: command.workspaceId,
        interestId: command.interestId,
        sourceBindingId: command.sourceBindingId,
        providerKey: command.providerKey,
        scopeFingerprint: command.scopeFingerprint,
        providerItemId: candidate.externalId,
      };
      await withPrismaWriteRetry(() =>
        this.prisma.sourceCandidateMemory.upsert({
          where: {
            tenantId_workspaceId_interestId_sourceBindingId_providerKey_scopeFingerprint_providerItemId:
              scopeKey,
          },
          update: {
            fingerprint: candidate.fingerprint,
            contentFingerprint: candidate.contentFingerprint,
            engagementFingerprint: candidate.engagementFingerprint ?? null,
            policyVersion: command.policyVersion,
            decision: candidate.decision,
            reasonCode: candidate.reasonCode,
            expiresAt: candidate.expiresAt,
            lastSeenAt: command.rememberedAt,
            seenCount: { increment: 1 },
            schemaVersion: 2,
          },
          create: {
            id: this.ids.generate(),
            ...scopeKey,
            fingerprint: candidate.fingerprint,
            contentFingerprint: candidate.contentFingerprint,
            engagementFingerprint: candidate.engagementFingerprint ?? null,
            policyVersion: command.policyVersion,
            decision: candidate.decision,
            reasonCode: candidate.reasonCode,
            expiresAt: candidate.expiresAt,
            firstSeenAt: command.rememberedAt,
            lastSeenAt: command.rememberedAt,
            schemaVersion: 2,
          },
        }),
      );
    }
  }
}

const sourceCandidateMemoryFromPrisma = (
  record: PrismaSourceCandidateMemoryRecord,
): SourceCandidateMemoryRecord => ({
  tenantId: record.tenantId as SourceCandidateMemoryRecord["tenantId"],
  workspaceId: record.workspaceId as SourceCandidateMemoryRecord["workspaceId"],
  interestId: record.interestId,
  sourceBindingId: record.sourceBindingId,
  providerKey: record.providerKey,
  scopeFingerprint: record.scopeFingerprint,
  policyVersion: record.policyVersion,
  externalId: record.providerItemId,
  fingerprint: record.fingerprint,
  contentFingerprint: record.contentFingerprint,
  engagementFingerprint: record.engagementFingerprint,
  decision: readDecision(record.decision),
  reasonCode: readReasonCode(record.reasonCode),
  expiresAt: record.expiresAt,
  firstSeenAt: record.firstSeenAt,
  lastSeenAt: record.lastSeenAt,
  seenCount: record.seenCount,
  schemaVersion: record.schemaVersion,
});

const readDecision = (value: string): SourceCandidateMemoryDecision => {
  if (value === "processed" || value === "rejected") {
    return value;
  }
  throw new Error(`Unsupported source candidate memory decision: ${value}`);
};

const reasonCodes: readonly SourceCandidateMemoryReasonCode[] = [
  "already_processed",
  "ranked_out",
  "below_threshold",
  "author_diversity",
  "outside_window",
  "invalid_payload",
  "low_relevance",
  "muted",
  "provider_duplicate",
];

const readReasonCode = (value: string): SourceCandidateMemoryReasonCode => {
  if (reasonCodes.includes(value as SourceCandidateMemoryReasonCode)) {
    return value as SourceCandidateMemoryReasonCode;
  }
  throw new Error(`Unsupported source candidate memory reason: ${value}`);
};
