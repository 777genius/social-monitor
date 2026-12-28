import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import { requireSourceCursorProvider } from '../../../domain/value-objects/source-cursor-provider';
import type { FindScanCursorQuery, SaveScanCursorCommand, ScanCursorRepositoryPort, ScanCursorRecord } from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { cursorFromPrisma } from './prisma-ingestion-records';

export class PrismaScanCursorRepository implements ScanCursorRepositoryPort {
  constructor(
    private readonly prisma: PrismaIngestionClient,
    private readonly ids: IdGenerator,
  ) {}

  async save(command: SaveScanCursorCommand): Promise<void> {
    const providerKey = requireSourceCursorProvider(command.providerKey);
    const id = this.ids.generate();
    // Untagged maintenance writes remain a legacy path; worker scans must supply
    // the durable admission. This is not a database-wide writer fence.
    if (command.scan !== undefined) {
      if (!command.scan.admissionId || !command.scan.scanJobId) throw new Error('Scan cursor admission unavailable');
      const admissionId = command.scan.admissionId, scanJobId = command.scan.scanJobId;
      const rows = await withPrismaWriteRetry(() => this.prisma.$queryRaw<readonly { id: string }[]>`
        WITH admitted AS MATERIALIZED (
          SELECT "id" FROM public."source_scan_admissions"
          WHERE "id" = ${admissionId}::uuid AND "tenant_id" = ${command.tenantId}::uuid
            AND "workspace_id" = ${command.workspaceId}::uuid AND "source_binding_id" = ${command.sourceBindingId}::uuid
            AND "provider_key" = ${providerKey} AND "scan_job_id" = ${scanJobId}::uuid FOR SHARE
        )
        INSERT INTO public."cursor_checkpoints" AS cursor
          ("id", "tenant_id", "workspace_id", "source_binding_id", "provider_key", "cursor_payload", "created_at", "updated_at")
        SELECT ${id}::uuid, ${command.tenantId}::uuid, ${command.workspaceId}::uuid, ${command.sourceBindingId}::uuid,
          ${providerKey}, jsonb_build_object('cursor', ${command.cursor}::text), clock_timestamp(), clock_timestamp()
        FROM admitted
        ON CONFLICT ("tenant_id", "source_binding_id", "provider_key") DO UPDATE
        SET "cursor_payload" = EXCLUDED."cursor_payload", "updated_at" = clock_timestamp()
        WHERE cursor."workspace_id" = EXCLUDED."workspace_id"
        RETURNING cursor."id"
      `);
      if (rows.length !== 1) throw new Error('Scan cursor admission unavailable');
      return;
    }

    await withPrismaWriteRetry(() => this.prisma.cursorCheckpoint.upsert({
      where: {
        tenantId_sourceBindingId_providerKey: {
          tenantId: command.tenantId,
          sourceBindingId: command.sourceBindingId,
          providerKey,
        },
      },
      update: {
        cursorPayload: { cursor: command.cursor },
      },
      create: {
        id,
        tenantId: command.tenantId,
        workspaceId: command.workspaceId,
        sourceBindingId: command.sourceBindingId,
        providerKey,
        cursorPayload: { cursor: command.cursor },
      },
    }));
  }

  async findBySourceBinding(query: FindScanCursorQuery): Promise<ScanCursorRecord | null> {
    const providerKey = requireSourceCursorProvider(query.providerKey);
    const record = await this.prisma.cursorCheckpoint.findFirst({
      where: {
        tenantId: query.tenantId,
        workspaceId: query.workspaceId,
        sourceBindingId: query.sourceBindingId,
        providerKey,
      },
    });

    return record === null ? null : cursorFromPrisma(record);
  }
}
