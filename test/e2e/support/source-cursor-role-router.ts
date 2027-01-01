import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { Client } from 'pg';
import {
  PostgresRuntimePoolRegistry, resolvePostgresRuntimePoolConfig,
  type PrismaPgRuntimeClientConstructor, type PrismaPgRuntimeConnectionLease,
} from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { CryptoIdGenerator } from '@social-monitor/shared-kernel';
import type { PrismaIngestionClient } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client';
import { PrismaScanCursorRepository } from '../../../libs/ingestion/adapters/persistence/prisma/prisma-scan-cursor.repository';
import type { FindScanCursorQuery, SaveScanCursorCommand, ScanCursorRecord, ScanCursorRepositoryPort } from '../../../libs/ingestion/ports';

type RuntimeClient = PrismaIngestionClient & { $disconnect(): Promise<void> };
type Role = { name: string; lease: PrismaPgRuntimeConnectionLease<RuntimeClient>; provider: string;
  closing: boolean; active: Set<Promise<unknown>> };

/** Routes synthetic cursor operations to real separately authenticated roles.
 * The caller must first verify its disposable database and directory identity. */
export class SourceCursorRoleRouter implements ScanCursorRepositoryPort {
  private readonly roles = new Map<string, Role>();
  private readonly ids = new CryptoIdGenerator();
  private custodyProven = true;
  constructor(private readonly admin: Client, private readonly databaseUrl: string,
    private readonly tenant: string, private readonly workspace: string) {}

  async provision(binding: string, provider: string): Promise<void> {
    if (!this.custodyProven) throw new Error('Synthetic cursor custody unproven');
    await this.verifyPrivateCluster();
    if (this.roles.has(binding)) throw new Error('Synthetic cursor role already exists');
    const name = `source_cursor_router_${randomUUID().replaceAll('-', '')}`;
    const registry = new PostgresRuntimePoolRegistry();
    let created = false;
    try {
      await this.admin.query(`CREATE ROLE ${name} LOGIN NOINHERIT NOBYPASSRLS`);
      created = true;
      await this.admin.query(`GRANT USAGE ON SCHEMA public TO ${name}; GRANT SELECT,INSERT,UPDATE ON cursor_checkpoints TO ${name}; GRANT SELECT ON source_scan_admissions TO ${name}`);
      await this.admin.query(`GRANT EXECUTE ON FUNCTION public.source_scan_scope_matches(uuid,uuid,uuid,text),public.source_scan_cursor_generation(uuid,uuid,uuid,text,uuid,uuid),public.source_scan_cursor_generation_matches(uuid,uuid,uuid,text,uuid,uuid,uuid),public.source_scan_cursor_admission_matches(uuid,uuid,uuid,text) TO ${name}`);
      await this.admin.query('INSERT INTO source_scan_role_scopes(role_oid,role_name,tenant_id,workspace_id,source_binding_id,provider_key) '
        + 'SELECT oid::bigint,rolname,$1,$2,$3,$4 FROM pg_roles WHERE rolname=$5',
      [this.tenant, this.workspace, binding, provider, name]);
      await this.admin.query('UPDATE source_scan_role_scopes SET active=true WHERE role_name=$1', [name]);
      const url = new URL(this.databaseUrl); url.username = name;
      const ctor = loadPrismaRuntimeClient<PrismaPgRuntimeClientConstructor<RuntimeClient>>();
      const lease = await registry.acquire(resolvePostgresRuntimePoolConfig({ DATABASE_URL: url.toString(),
        POSTGRES_RUNTIME_PROCESS: 'ingestion-worker', POSTGRES_RUNTIME_POOL_MIN: '0', POSTGRES_RUNTIME_POOL_MAX: '2' }), ctor);
      this.roles.set(binding, { name, lease, provider, closing: false, active: new Set() });
    } catch (error) {
      const failures: unknown[] = [error];
      try { await registry.teardownForTests(); } catch (cleanupError) { failures.push(cleanupError); }
      if (failures.length === 1 && created) {
        try { await this.retireName(name); } catch (cleanupError) { failures.push(cleanupError); }
      }
      if (failures.length > 1) {
        this.custodyProven = false;
        throw new AggregateError(failures, 'Synthetic cursor provisioning cleanup unproven');
      }
      throw error;
    }
  }

  async retire(binding: string): Promise<void> {
    if (!this.custodyProven) throw new Error('Synthetic cursor custody unproven');
    const role = this.roles.get(binding);
    if (!role) return;
    if (role.closing) throw new Error('Synthetic cursor role cleanup already started');
    role.closing = true;
    try {
      await Promise.allSettled([...role.active]);
      await role.lease.close();
      await this.retireName(role.name);
      this.roles.delete(binding);
    } catch (error) {
      this.custodyProven = false;
      throw error;
    }
  }

  async close(): Promise<void> {
    if (!this.custodyProven) throw new Error('Synthetic cursor custody unproven');
    for (const binding of this.roles.keys()) {
      await this.retire(binding);
    }
  }

  markCustodyUnproven(): void { this.custodyProven = false; }

  save(command: SaveScanCursorCommand): Promise<void> {
    return this.execute(command, (repository) => repository.save(command));
  }
  findBySourceBinding(query: FindScanCursorQuery): Promise<ScanCursorRecord | null> {
    return this.execute(query, (repository) => repository.findBySourceBinding(query));
  }
  private execute<T>(query: FindScanCursorQuery, action: (repository: PrismaScanCursorRepository) => Promise<T>): Promise<T> {
    const role = this.roles.get(query.sourceBindingId);
    if (!this.custodyProven || !role || role.closing || role.provider !== query.providerKey || query.tenantId !== this.tenant || query.workspaceId !== this.workspace) {
      throw new Error('Synthetic cursor role scope mismatch');
    }
    const pending = Promise.resolve().then(() => action(new PrismaScanCursorRepository(role.lease.client, this.ids)));
    role.active.add(pending);
    void pending.then(() => role.active.delete(pending), () => role.active.delete(pending));
    return pending;
  }
  private async retireName(name: string): Promise<void> {
    await this.admin.query('UPDATE source_scan_role_scopes SET active=false WHERE role_name=$1 AND active', [name]);
    await this.admin.query(`DROP OWNED BY ${name}`);
    await this.admin.query(`DROP ROLE ${name}`);
  }
  private async verifyPrivateCluster(): Promise<void> {
    const url = new URL(this.databaseUrl), root = process.env.SOURCE_ISOLATION_TEST_PG_ROOT;
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port ||
        ['5432', '5433'].includes(url.port) || url.password || url.search || url.hash ||
        !/^test_source_isolation_[a-z0-9_]+$/.test(url.pathname.slice(1)) ||
        !root || !/^\/tmp\/TEST-source-isolation-pg\.[A-Za-z0-9]+$/.test(root)) {
      throw new Error('Invalid synthetic cursor cluster');
    }
    const stat = lstatSync(root), data = lstatSync(`${root}/data`);
    if (!stat.isDirectory() || !data.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('Synthetic cursor cluster custody mismatch');
    }
    const result = await this.admin.query<{ data: string; database: string; port: number; superuser: boolean }>(
      "SELECT current_setting('data_directory') AS data,current_database() AS database,inet_server_port() AS port, " +
      '(SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS superuser');
    const identity = result.rows[0];
    if (!identity || realpathSync(identity.data) !== realpathSync(`${root}/data`) ||
        identity.database !== url.pathname.slice(1) || identity.port !== Number(url.port) || !identity.superuser) {
      throw new Error('Synthetic cursor cluster identity mismatch');
    }
  }
}
