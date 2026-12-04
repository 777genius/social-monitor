import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { defaultPostgresRuntimePoolConfig, PostgresRuntimePoolRegistry,
  type PrismaPgRuntimeClientConstructor, type PrismaPgRuntimeConnectionLease } from "@social-monitor/platform-persistence";
import { loadPrismaRuntimeClient } from "@social-monitor/platform-persistence/prisma-runtime-client";
import { PrismaSummaryConnection } from "../../libs/summary/adapters/persistence/prisma/prisma-summary-connection";
import type { PreliminaryPublicationSqlClient } from "../../libs/summary/adapters/persistence/prisma/preliminary-publication-sql";
import type { PreliminarySourceTransaction } from "../../libs/summary/adapters/persistence/prisma/prisma-preliminary-summary-preview-sources";
import { PrismaPreliminaryPublicationStore } from "../../libs/summary/adapters/persistence/prisma/prisma-preliminary-publication-store";
import { PrismaPreliminaryPublicationReader } from "../../libs/summary/adapters/persistence/prisma/prisma-preliminary-publication-reader";
import { PrismaPreliminaryPublicationCleanup } from "../../libs/summary/adapters/persistence/prisma/prisma-preliminary-publication-cleanup";
import { sealPreliminarySummaryEdition } from "../../libs/summary/domain/value-objects/preliminary-summary-edition";
import { endDailyCursorFixturePool } from "./reader-summary-daily-cursor-fixture-cleanup";

export type PreliminaryNativeUrls = Readonly<{ adminDatabaseUrl: string; runtimeDatabaseUrl: string; systemRuntimeDatabaseUrl: string }>;
type PreliminarySystemClient = PreliminaryPublicationSqlClient & { $disconnect(): Promise<void> };

/** The caller owns the disposable, fully migrated database and protected roles.
 * No temporary tables, fabricated fence callbacks or optional database fallback. */
export async function preliminaryNativeFixture(urls: PreliminaryNativeUrls) {
  const admin = new Pool({ connectionString: urls.adminDatabaseUrl, min: 0, max: 2 });
  const runtime = new Pool({ connectionString: urls.runtimeDatabaseUrl, min: 0, max: 2 });
  let api: PrismaSummaryConnection | undefined;
  let system: PrismaPgRuntimeConnectionLease<PreliminarySystemClient> | undefined;
  const close = async (): Promise<void> => {
    const results = await Promise.allSettled([
      api?.close(), system?.close(), endDailyCursorFixturePool(runtime), endDailyCursorFixturePool(admin),
    ]);
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Preliminary native fixture cleanup failed");
  };
  try {
    api = await PrismaSummaryConnection.create(defaultPostgresRuntimePoolConfig(urls.runtimeDatabaseUrl, "api-gateway"));
    // Different authenticated roles cannot share the one process-owned registry.
    // The native system peer uses the same bounded registry implementation with
    // its own max=1 lease; production composition keeps its normal worker pool.
    const config = defaultPostgresRuntimePoolConfig(urls.systemRuntimeDatabaseUrl, "admin-tool");
    if (config.max !== 1) throw new Error("Preliminary native system peer requires max=1");
    const Client = loadPrismaRuntimeClient<PrismaPgRuntimeClientConstructor<PreliminarySystemClient>>();
    system = await new PostgresRuntimePoolRegistry().acquire(config, Client);
    const client = new PreliminaryAcknowledgementClient(api as unknown as PreliminaryPublicationSqlClient);
    const store = new PrismaPreliminaryPublicationStore(client);
    const reader = new PrismaPreliminaryPublicationReader(client);
    const cleanup = new PrismaPreliminaryPublicationCleanup(system.client);
    return { admin, runtime, client, store, reader, cleanup, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Preliminary native fixture setup failed"); }
    throw error;
  }
}
export type PreliminaryNativeFixture = Awaited<ReturnType<typeof preliminaryNativeFixture>>;

/** Inject failure strictly after the production Prisma transaction committed. */
class PreliminaryAcknowledgementClient implements PreliminaryPublicationSqlClient {
  loseNextAcknowledgement = false;
  constructor(private readonly client: PreliminaryPublicationSqlClient) {}
  async $transaction<T>(operation: (tx: PreliminarySourceTransaction) => Promise<T>,
    options: { isolationLevel: "ReadCommitted"; timeout: number; maxWait: number }): Promise<T> {
    const result = await this.client.$transaction(operation, options);
    if (this.loseNextAcknowledgement) {
      this.loseNextAcknowledgement = false;
      throw new Error("Fixture lost preliminary commit acknowledgement");
    }
    return result;
  }
}

export async function seedPreliminarySource(admin: Pool) {
  const scope = { tenantId: randomUUID(), workspaceId: randomUUID(), interestId: randomUUID() };
  const actorId = randomUUID(), viewerId = randomUUID(), sourceItemId = randomUUID(), feedItemId = randomUUID(), sourceBindingId = randomUUID();
  await admin.query("INSERT INTO tenants(id,slug,name,updated_at) VALUES($1::uuid,$1::text,'preliminary fixture',clock_timestamp())", [scope.tenantId]);
  await admin.query("INSERT INTO workspaces(id,tenant_id,slug,name,updated_at) VALUES($1::uuid,$2,$1::text,'fixture',clock_timestamp())", [scope.workspaceId, scope.tenantId]);
  await admin.query("INSERT INTO interests(id,tenant_id,workspace_id,name,query,updated_at) VALUES($1,$2,$3,'fixture','fixture',clock_timestamp())",
    [scope.interestId, scope.tenantId, scope.workspaceId]);
  for (const [user, role] of [[actorId, "OWNER"], [viewerId, "VIEWER"]]) {
    await admin.query("INSERT INTO users(id,tenant_id,email,display_name,updated_at) VALUES($1::uuid,$2,$1::text||'@example.test','fixture',clock_timestamp())", [user, scope.tenantId]);
    await admin.query("INSERT INTO memberships(id,tenant_id,workspace_id,user_id,role,updated_at) VALUES($1,$2,$3,$4,$5::\"MembershipRole\",clock_timestamp())",
      [randomUUID(), scope.tenantId, scope.workspaceId, user, role]);
  }
  await admin.query("INSERT INTO source_catalog_entries(id,provider_key,display_name,acquisition_mode,readiness,updated_at) VALUES($1,'rss','fixture','pull','enabled_beta',clock_timestamp()) ON CONFLICT(provider_key) DO NOTHING", [randomUUID()]);
  const catalog = await admin.query<{ id: string }>("SELECT id::text FROM source_catalog_entries WHERE provider_key='rss'");
  await admin.query("INSERT INTO source_bindings(id,tenant_id,workspace_id,interest_id,source_catalog_entry_id,capability_profile_version,status,config,updated_at) VALUES($1,$2,$3,$4,$5,1,'ENABLED','{}',clock_timestamp())",
    [sourceBindingId, scope.tenantId, scope.workspaceId, scope.interestId, catalog.rows[0]!.id]);
  await admin.query(`INSERT INTO source_items(id,tenant_id,workspace_id,source_binding_id,provider_key,provider_item_id,
    canonical_url,title,body,published_at,content_hash,observed_at,metadata) VALUES($1::uuid,$2,$3,$4,'rss',$1::text,
    'https://example.com/article','Synthetic source','Original source body','2019-01-01','fixture-hash',clock_timestamp(),'{}')`,
    [sourceItemId, scope.tenantId, scope.workspaceId, sourceBindingId]);
  await admin.query(`INSERT INTO feed_items(id,tenant_id,workspace_id,interest_id,source_item_id,source_binding_id,provider_key,
    dedupe_key,canonical_url,title,body_preview,published_at,observed_at,updated_at)
    VALUES($1::uuid,$2,$3,$4,$5,$6,'rss',$1::text,'https://example.com/article','Synthetic source',
    'Original source body','2019-01-01',clock_timestamp(),clock_timestamp())`,
    [feedItemId, scope.tenantId, scope.workspaceId, scope.interestId, sourceItemId, sourceBindingId]);
  const revisions = await admin.query<{ content_hash: string }>("SELECT content_hash FROM public.reader_preliminary_sources($1,$2,$3,$4::uuid[])",
    [scope.tenantId, scope.workspaceId, scope.interestId, [feedItemId]]);
  if (revisions.rows.length !== 1) throw new Error("Native preliminary fixture source must be visible");
  const sealed = sealPreliminarySummaryEdition({ schemaVersion: "preliminary-summary-edition-v1", ...scope,
    localDay: "2020-01-02", timezone: "UTC", periodStartedAt: "2020-01-02T00:00:00.000Z", periodEndedAt: "2020-01-03T00:00:00.000Z",
    reviewerId: actorId, reviewedAt: "2020-01-03T12:00:00.000Z", provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed",
    coverage: { status: "incomplete", disclosure: "Synthetic partial coverage; no model assessment." }, title: "Synthetic preliminary edition",
    claims: [{ text: "A synthetic reviewed claim.", supportingLinks: [], citations: [{ feedItemId, sourceItemId, sourceBindingId,
      sourceRevisionSha256: revisions.rows[0]!.content_hash, url: "https://example.com/article" }] }] });
  const key = { actorId, scope, localDay: sealed.edition.localDay, timezone: sealed.edition.timezone, idempotencyKey: randomUUID() };
  return { scope, actorId, viewerId, feedItemId, sourceItemId, sourceBindingId, key, sealed };
}
export type PreliminaryNativeSource = Awaited<ReturnType<typeof seedPreliminarySource>>;

export async function beginPreliminaryTransaction(connection: PoolClient, source: PreliminaryNativeSource): Promise<void> {
  await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await connection.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
    [source.scope.tenantId, source.scope.workspaceId]);
}
export const preliminaryNativeCommand = (source: PreliminaryNativeSource) => ({ ...source.scope, actorId: source.actorId,
  action: "publish", localDay: source.key.localDay, timezone: source.key.timezone, idempotencyKey: source.key.idempotencyKey,
  edition: source.sealed.edition, digest: source.sealed.digest });
