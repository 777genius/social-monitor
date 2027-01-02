import { createHash } from 'node:crypto';
import type { IdGenerator } from '@social-monitor/shared-kernel';
import type { PrismaIngestionWorkerConnection } from '../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection';
import type { RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';
import { redditHistoricalAtomicProjection } from './reddit-historical-atomic-projection';
// This is the existing provider-neutral current-collection role contract used by
// both Reddit archive importers. Its historical filename predates those users.
import { assertFiniteGitHubArchiveRole as assertCurrentCollectionRole } from './github-archive-finite-role-policy';
import { scopedRedditArchiveRelationSql } from './reddit-archive-finite-policy';

function need(value:unknown):asserts value{if(!value)throw new Error('Reddit OAuth native transaction refused');}
type Query={ $queryRawUnsafe:<T>(sql:string,...values:unknown[])=>Promise<T> };

/** Requires the pinned config bytes, then checks the role and live Reddit scope in the serializable write transaction. */
export function redditOAuthNativeAtomicProjection(connection:Pick<PrismaIngestionWorkerConnection,'$transaction'>,
  ids:IdGenerator,manifest:RedditOAuthNativeManifest,configBytes:Buffer,
  afterAuthority?:(tx:Query,interestQuery:string)=>Promise<void>){
  need(configBytes.length>0&&configBytes.length<=256*1024&&
    createHash('sha256').update(configBytes).digest('hex')===manifest.bindingConfigSha256);
  const config=configBytes.toString('utf8'),parsed:unknown=JSON.parse(config);
  need(parsed!==null&&typeof parsed==='object'&&!Array.isArray(parsed));
  const scope={...manifest.scope}, policy={...manifest.scanPolicy};
  return redditHistoricalAtomicProjection(connection,ids,async tx=>{
    const query=(tx as unknown as Query).$queryRawUnsafe.bind(tx);
    await assertCurrentCollectionRole((sql,values)=>query(sql,...values),scope,'write');
    const rows=await query<readonly {interestQuery:string}[]>(scopedRedditArchiveRelationSql.replace('SELECT 1 FROM','SELECT i.query AS "interestQuery" FROM'),
      scope.tenantId,scope.workspaceId,scope.interestId,scope.sourceBindingId,policy.id,config,
      policy.intervalSeconds,policy.freshnessSeconds,policy.retryBudget);
    need(rows.length===1&&typeof rows[0]!.interestQuery==='string');
    if(afterAuthority!==undefined)await afterAuthority(tx as unknown as Query,rows[0]!.interestQuery);
  });
}
