import type { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';

import type { PrismaSourceCandidateMemoryClient } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaSourceCandidateMemoryRepository } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-source-candidate-memory.repository';

/** Exercise the real Prisma DELETE after a second connection refreshes another binding. */
export const checkCandidateMemoryRefreshRace = async (
  admin: Client, prisma: PrismaSourceCandidateMemoryClient,
  scope: { tenant: string; workspace: string; interest: string; binding: string; otherBinding: string },
): Promise<void> => {
  const staleId = randomUUID(), refreshedId = randomUUID();
  const cutoff = new Date('2026-07-11T02:00:00.000Z');
  const oldExpiry = new Date('2026-07-11T01:00:00.000Z');
  const newExpiry = new Date('2026-07-11T10:00:00.000Z');
  for (const [id, binding] of [[staleId, scope.binding], [refreshedId, scope.otherBinding]]) {
    await admin.query('INSERT INTO source_candidate_memory '
      + '(id,tenant_id,workspace_id,interest_id,source_binding_id,provider_key,provider_item_id,scope_fingerprint,'
      + 'fingerprint,policy_version,decision,reason_code,expires_at,first_seen_at,last_seen_at,updated_at) '
      + "VALUES ($1,$2,$3,$4,$5,'fixture-provider',$1::uuid::text,'fixture','old','fixture','processed',"
      + "'already_processed',$6,$6,$6,now())", [id, scope.tenant, scope.workspace, scope.interest, binding, oldExpiry]);
  }
  let interleaved = false;
  const wrapper: PrismaSourceCandidateMemoryClient = { sourceCandidateMemory: {
    findMany: async (args) => {
      const found = await prisma.sourceCandidateMemory.findMany(args);
      if (args.where.expiresAt?.lte && !interleaved) {
        interleaved = true;
        await admin.query("UPDATE source_candidate_memory SET fingerprint='renewed',expires_at=$1 WHERE id=$2", [newExpiry, refreshedId]);
      }
      return found;
    },
    deleteMany: (args) => prisma.sourceCandidateMemory.deleteMany(args),
    upsert: (args) => prisma.sourceCandidateMemory.upsert(args),
  } };
  const repository = new PrismaSourceCandidateMemoryRepository(wrapper, { generate: randomUUID });
  await runWithTenantDatabaseAccess({ tenantId: tenantId(scope.tenant), workspaceId: workspaceId(scope.workspace) },
    () => repository.remember({ tenantId: tenantId(scope.tenant), workspaceId: workspaceId(scope.workspace),
      interestId: scope.interest, sourceBindingId: scope.binding, providerKey: 'fixture-provider',
      scopeFingerprint: 'fixture', policyVersion: 'fixture', rememberedAt: cutoff, candidates: [] }));
  expect(interleaved).toBe(true);
  const rows = await admin.query('SELECT id,fingerprint,expires_at FROM source_candidate_memory WHERE id=ANY($1::uuid[])',
    [[staleId, refreshedId]]);
  expect(rows.rows).toEqual([{ id: refreshedId, fingerprint: 'renewed', expires_at: newExpiry }]);
};
