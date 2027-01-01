import { withPrismaWriteRetry } from '@social-monitor/platform-persistence';
import type { IdGenerator } from '@social-monitor/shared-kernel';

import { requireSourceCursorProvider } from '../../../domain/value-objects/source-cursor-provider';
import type { FindScanCursorQuery, SaveScanCursorCommand, ScanCursorRepositoryPort, ScanCursorRecord } from '../../../ports';
import type { PrismaIngestionClient } from './prisma-ingestion-client';
import { cursorFromPrisma, type PrismaCursorCheckpointRecord } from './prisma-ingestion-records';

export class PrismaScanCursorRepository implements ScanCursorRepositoryPort {
  constructor(
    private readonly prisma: PrismaIngestionClient,
    private readonly ids: IdGenerator,
  ) {}

  async save(command: SaveScanCursorCommand): Promise<void> {
    const providerKey = requireSourceCursorProvider(command.providerKey);
    const id = this.ids.generate();
    if (command.scan !== undefined) {
      if (!command.scan.admissionId || !command.scan.scanJobId) throw new Error('Scan cursor admission unavailable');
      const admissionId = command.scan.admissionId, scanJobId = command.scan.scanJobId;
      const rows = await withPrismaWriteRetry(() => this.prisma.$queryRaw<readonly { id: string }[]>`
        WITH generation AS MATERIALIZED (
          SELECT * FROM public.source_scan_cursor_generation(${command.tenantId}::uuid, ${command.workspaceId}::uuid,
            ${command.sourceBindingId}::uuid, ${providerKey}, ${admissionId}::uuid, ${scanJobId}::uuid)
        )
        INSERT INTO public."cursor_checkpoints" AS cursor
          ("id", "tenant_id", "workspace_id", "source_binding_id", "provider_key", "binding_epoch", "catalog_epoch", "profile_epoch", "cursor_payload", "created_at", "updated_at")
        SELECT ${id}::uuid, ${command.tenantId}::uuid, ${command.workspaceId}::uuid, ${command.sourceBindingId}::uuid,
          ${providerKey}, generation.binding_epoch, generation.catalog_epoch, generation.profile_epoch,
          jsonb_build_object('cursor', ${command.cursor}::text), clock_timestamp(), clock_timestamp()
        FROM generation
        ON CONFLICT ("tenant_id", "source_binding_id", "provider_key", "binding_epoch", "catalog_epoch", "profile_epoch") DO UPDATE
        SET "cursor_payload" = EXCLUDED."cursor_payload", "updated_at" = clock_timestamp()
        WHERE cursor."workspace_id" = EXCLUDED."workspace_id"
        RETURNING cursor."id"
      `);
      if (rows.length !== 1) throw new Error('Scan cursor admission unavailable');
      return;
    }

    throw new Error('Scan cursor admission unavailable');
  }

  async findBySourceBinding(query: FindScanCursorQuery): Promise<ScanCursorRecord | null> {
    const providerKey = requireSourceCursorProvider(query.providerKey);
    if (!query.scan?.admissionId || !query.scan.scanJobId) throw new Error('Scan cursor admission unavailable');
    const { admissionId, scanJobId } = query.scan;
    const rows = await this.prisma.$queryRaw<readonly (PrismaCursorCheckpointRecord | null)[]>`
      WITH generation AS MATERIALIZED (
        SELECT * FROM public.source_scan_cursor_generation(${query.tenantId}::uuid, ${query.workspaceId}::uuid,
          ${query.sourceBindingId}::uuid, ${providerKey}, ${admissionId}::uuid, ${scanJobId}::uuid)
      )
      SELECT cursor."id", cursor."tenant_id" AS "tenantId", cursor."workspace_id" AS "workspaceId",
        cursor."source_binding_id" AS "sourceBindingId", cursor."provider_key" AS "providerKey",
        cursor."cursor_payload" AS "cursorPayload", cursor."updated_at" AS "updatedAt"
      FROM generation LEFT JOIN public."cursor_checkpoints" cursor
        ON cursor."tenant_id"=${query.tenantId}::uuid AND cursor."workspace_id"=${query.workspaceId}::uuid
        AND cursor."source_binding_id"=${query.sourceBindingId}::uuid AND cursor."provider_key"=${providerKey}
        AND cursor."binding_epoch"=generation.binding_epoch AND cursor."catalog_epoch"=generation.catalog_epoch
        AND cursor."profile_epoch"=generation.profile_epoch
    `;
    if (rows.length !== 1) throw new Error('Scan cursor authority unavailable');
    return rows[0]?.id == null ? null : cursorFromPrisma(rows[0]);
  }
}
