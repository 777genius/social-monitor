/** Test only: exact guarded lock prefix versus the ordinary collector source writer. */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { defaultPostgresRuntimePoolConfig, PostgresRuntimePoolRegistry, runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { loadPrismaRuntimeClient } from '@social-monitor/platform-persistence/prisma-runtime-client';
import { SourceItem } from '@social-monitor/ingestion/domain';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { PrismaSourceItemRepository } from '@social-monitor/ingestion/adapters/persistence/prisma/prisma-source-item.repository';
import { sanitizeFetchedSourceItem } from '@social-monitor/ingestion/features/execute-scan/scan-source-sanitization';
import { guardPostgresPoolCommitAcknowledgements } from '../../libs/platform/persistence/src/postgres-runtime-pool-commit-ack';
import { preparedFixture, preparedScope } from './reddit-oauth-prepared.spec-support';
import { planRedditOAuthPrepared } from './reddit-oauth-prepared-plan';

export async function proveCollectorLock(admin:Pool, adminUrl:string, writerUrl:string,
  proof:{attempt:string;key:string;plan:string;manifest:string}) {
  await admin.query(`ALTER ROLE social_monitor_collection_v2 LOGIN VALID UNTIL '${new Date(Date.now()+600_000).toISOString()}'`);
  const Client=loadPrismaRuntimeClient<new(options:{adapter:PrismaPg})=>{$disconnect():Promise<void>}>();
  const registry=new PostgresRuntimePoolRegistry({createPool:config=>guardPostgresPoolCommitAcknowledgements(new Pool({...config,min:0,max:1})),
    createAdapter:pool=>new PrismaPg(pool,{schema:'public',disposeExternalPool:false})});
  const lease=await registry.acquire(defaultPostgresRuntimePoolConfig(writerUrl,'ingestion-worker'),Client);
  const probe=new Pool({connectionString:adminUrl,max:1});
  const holder=await admin.connect();
  try {
    const script='source "$1"; reddit_oauth_atomic_transaction_prefix "$2" "$3" "$4" "$5"';
    const prefix=execFileSync('bash',['-c',script,'fixture',join(process.cwd(),'ops/deploy/production-runtime/reddit-oauth-prepared/receipt-verify.sh'),
      proof.attempt,proof.key,proof.plan,proof.manifest],{encoding:'utf8'});
    const holderPid=(await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await holder.query(prefix);
    const locked=await probe.query("SELECT count(*)::int AS n FROM pg_locks WHERE pid=$1 AND mode='ShareRowExclusiveLock' AND granted",[holderPid]);
    expect(locked.rows[0].n).toBeGreaterThanOrEqual(5);
    const fixture=preparedFixture(['t3_live001']);
    const item=planRedditOAuthPrepared(fixture).items[0]!;
    const scope={...preparedScope,tenantId:tenantId(preparedScope.tenantId),workspaceId:workspaceId(preparedScope.workspaceId)};
    const source=SourceItem.ingest({...sanitizeFetchedSourceItem(item),id:randomUUID(),tenantId:scope.tenantId,
      workspaceId:scope.workspaceId,sourceBindingId:scope.sourceBindingId,ingestedAt:new Date('2026-12-30T00:00:00Z')});
    const repository=new PrismaSourceItemRepository(lease.client as never);
    let deadline:ReturnType<typeof setTimeout>|undefined;
    try {
      const result=await Promise.race([
        runWithTenantDatabaseAccess(scope,()=>repository.saveBatch({tenantId:scope.tenantId,
          workspaceId:scope.workspaceId,providerKey:'reddit',items:[source]})),
        new Promise<never>((_,reject)=>{deadline=setTimeout(()=>reject(new Error('collector blocked by receipt locks')),8000);}),
      ]);
      expect(result.inserted).toBe(1);
    } finally { if(deadline!==undefined)clearTimeout(deadline); }
    await expect(probe.query("BEGIN; SET LOCAL lock_timeout='250ms'; UPDATE source_items SET title=title WHERE provider_item_id='reddit:t3_cli001'; COMMIT"))
      .rejects.toThrow(/lock timeout/i);
    await probe.query('ROLLBACK');
    console.log('PASS real collector saveBatch while receipt SQL prefix held; selected row blocks');
  } finally {
    await holder.query('ROLLBACK');holder.release();await probe.end();await lease.close();
    await admin.query("ALTER ROLE social_monitor_collection_v2 NOLOGIN VALID UNTIL '2000-01-01'");
  }
}
