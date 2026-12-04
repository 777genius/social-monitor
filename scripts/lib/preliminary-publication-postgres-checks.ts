import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sealPreliminarySummaryEdition } from "../../libs/summary/domain/value-objects/preliminary-summary-edition";
import { canonicalizeReaderSummaryWeeklyJson } from "../../libs/summary/domain/value-objects/reader-summary-weekly-canonical-json";
import { preliminaryNativeFixture, seedPreliminarySource, beginPreliminaryTransaction, preliminaryNativeCommand,
  type PreliminaryNativeFixture, type PreliminaryNativeUrls } from "./preliminary-publication-postgres-fixture";
import { checkPreliminaryPublicationRaces } from "./preliminary-publication-postgres-races";
import { checkPreliminaryPublicationHttp } from "./preliminary-publication-http-postgres-checks";

/** Required by the existing full-history PostgreSQL RLS gate; never skipped. */
export async function checkPreliminaryPublications(urls: PreliminaryNativeUrls): Promise<void> {
  const f = await preliminaryNativeFixture(urls);
  try {
    const version = await f.admin.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    assert(Number(version.rows[0]!.version) >= 180000 && Number(version.rows[0]!.version) < 190000, "native PostgreSQL 18 required");
    await authority(f);
    await publicationLifecycle(f);
    await staleInputs(f);
    await erasure(f);
    await fanoutBound(f);
    await daylightSavingDay(f);
    await boundedCleanup(f);
    await checkPreliminaryPublicationRaces(f);
    await checkPreliminaryPublicationHttp(f, urls.runtimeDatabaseUrl);
  } finally { await f.close(); }
  console.log("Preliminary publication native schema, authority, race and erasure checks OK");
}

async function authority(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const connection = await f.runtime.connect();
  try {
    for (const sql of [
      "INSERT INTO reader_preliminary_publications(id) VALUES(gen_random_uuid())",
      "UPDATE reader_preliminary_publications SET edition=NULL",
      "DELETE FROM reader_preliminary_publication_sources",
      "SET ROLE social_monitor_reader_summary_publication_owner",
      "SET ROLE social_monitor_public_schema_owner",
      "SELECT public.reader_preliminary_cleanup(NULL)",
      "SELECT public.reader_preliminary_lock_sources('{}'::jsonb)",
    ]) await assert.rejects(connection.query(sql), { code: "42501" });
    const privileges = await connection.query<{ write: boolean; read: boolean; table_write: boolean }>(`SELECT
      has_function_privilege(current_user,'public.reader_preliminary_write(jsonb)','EXECUTE') AS write,
      has_function_privilege(current_user,'public.reader_preliminary_read(jsonb)','EXECUTE') AS read,
      has_table_privilege(current_user,'public.reader_preliminary_publications','INSERT,UPDATE,DELETE,TRUNCATE') AS table_write`);
    assert.deepEqual(privileges.rows[0], { write: true, read: true, table_write: false });
    const inventory = await f.admin.query<{ name: string; owner: string; rls: boolean; forced: boolean }>(`SELECT c.relname AS name,
      pg_get_userbyid(c.relowner) AS owner,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
      AND c.relname IN ('reader_preliminary_publications','reader_preliminary_publication_sources') ORDER BY c.relname`);
    assert.equal(inventory.rows.length, 2);
    assert(inventory.rows.every((row) => row.owner === "social_monitor_reader_summary_publication_owner" && row.rls && row.forced));
    await beginPreliminaryTransaction(connection, source);
    const command = preliminaryNativeCommand(source);
    for (const action of [null, undefined, "unsupported"]) {
      const input = { ...command, action };
      assert.equal((await connection.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
        [JSON.stringify(input)])).rows[0]!.result.status, "denied");
    }
    const malformed = { ...command, edition: { ...source.sealed.edition, coverage: { status: "incomplete", disclosure: 123 } } };
    malformed.digest = canonicalizeReaderSummaryWeeklyJson(malformed.edition, "malformed fixture").sha256;
    assert.equal((await connection.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
      [JSON.stringify(malformed)])).rows[0]!.result.status, "conflict");
    await connection.query("SELECT set_config('social_monitor.workspace_id',$1,true)", [randomUUID()]);
    assert.equal((await connection.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
      [JSON.stringify(command)])).rows[0]!.result.status, "denied");
    await connection.query("ROLLBACK");
    await connection.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await connection.query("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)",
      [source.scope.tenantId, source.scope.workspaceId]);
    assert.equal((await connection.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
      [JSON.stringify(command)])).rows[0]!.result.status, "denied", "old snapshot isolation cannot invoke admission");
    await connection.query("ROLLBACK");
  } finally { await connection.query("ROLLBACK"); connection.release(); }
  const viewerEdition = sealPreliminarySummaryEdition({ ...source.sealed.edition, reviewerId: source.viewerId });
  assert.equal((await f.store.publish({ key: { ...source.key, actorId: source.viewerId }, sealed: viewerEdition })).status, "denied");
  assert.equal((await f.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM reader_preliminary_publications WHERE tenant_id=$1", [source.scope.tenantId])).rows[0]!.count, 0);
  assert.equal((await f.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM public_api_audit_events WHERE tenant_id=$1", [source.scope.tenantId])).rows[0]!.count, 0);
}

async function publicationLifecycle(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  f.client.loseNextAcknowledgement = true;
  assert.equal((await f.store.publish(source)).status, "unknown");
  const reconciled = await f.store.reconcile(source.key);
  assert.equal(reconciled.status, "committed"); assert("receipt" in reconciled);
  const publicationId = reconciled.receipt.publicationId;
  await f.admin.query("UPDATE source_items SET observed_at=clock_timestamp(),last_observed_at=clock_timestamp() WHERE id=$1", [source.sourceItemId]);
  await f.admin.query("UPDATE source_bindings SET updated_at=clock_timestamp() WHERE id=$1", [source.sourceBindingId]);
  await f.admin.query("UPDATE interests SET updated_at=clock_timestamp() WHERE id=$1", [source.scope.interestId]);
  assert.equal((await f.store.publish(source)).status, "replayed");
  assert.equal((await f.store.reconcile({ ...source.key, idempotencyKey: randomUUID() })).status, "unknown");
  const changed = sealPreliminarySummaryEdition({ ...source.sealed.edition, title: "Changed reviewed input" });
  assert.equal((await f.store.publish({ key: source.key, sealed: changed })).status, "conflict");
  const alias = sealPreliminarySummaryEdition({ ...source.sealed.edition, timezone: "Etc/UTC" });
  assert.equal((await f.store.publish({ key: { ...source.key, timezone: "Etc/UTC", idempotencyKey: randomUUID() }, sealed: alias })).status,
    "conflict", "timezone aliases cannot duplicate a UTC window");
  const read = await f.reader.readDay({ actorId: source.viewerId, scope: source.scope, localDay: source.key.localDay, timezone: source.key.timezone });
  assert.equal(read.status, "available", "another current member can read an edition with old contextual sources");
  assert.equal((await f.reader.read({ actorId: source.viewerId, scope: source.scope, publicationId })).status, "available");
  const persisted = await f.admin.query<{ editions: number; sources: number; audits: number }>(`SELECT
    (SELECT count(*)::int FROM reader_preliminary_publications WHERE id=$1) AS editions,
    (SELECT count(*)::int FROM reader_preliminary_publication_sources WHERE publication_id=$1) AS sources,
    (SELECT count(*)::int FROM public_api_audit_events a JOIN reader_preliminary_publications p ON p.audit_id=a.id WHERE p.id=$1) AS audits`, [publicationId]);
  assert.deepEqual(persisted.rows[0], { editions: 1, sources: 1, audits: 1 });
  await f.admin.query("DELETE FROM memberships WHERE tenant_id=$1 AND workspace_id=$2 AND user_id=$3",
    [source.scope.tenantId, source.scope.workspaceId, source.viewerId]);
  assert.equal((await f.reader.read({ actorId: source.viewerId, scope: source.scope, publicationId })).status, "denied");
  assert.equal((await f.reader.read({ actorId: source.actorId, scope: source.scope, publicationId })).status, "available",
    "one viewer's revocation must not erase a shared edition");
  const withdrawal = { actorId: source.actorId, scope: source.scope, publicationId };
  assert.equal((await f.store.withdraw(withdrawal)).status, "withdrawn");
  assert.equal((await f.store.withdraw(withdrawal)).status, "withdrawn");
  assert.equal((await f.store.publish(source)).status, "withdrawn");
  assert.equal((await f.store.reconcile(source.key)).status, "withdrawn");
  assert.equal((await f.reader.read({ actorId: source.actorId, scope: source.scope, publicationId })).status, "absent");
  await assertErased(f, publicationId);
  assert.equal((await f.store.publish({ key: { ...source.key, idempotencyKey: randomUUID() }, sealed: source.sealed })).status,
    "published", "a new deliberate edition uses a new key");
  const concurrent = await seedPreliminarySource(f.admin);
  const attempts = await Promise.all([f.store.publish(concurrent), f.store.publish(concurrent)]);
  assert.equal(attempts.filter((result) => result.status === "published").length, 1);
  assert(attempts.every((result) => ["published", "replayed", "unavailable"].includes(result.status)));
  assert.equal((await f.store.reconcile(concurrent.key)).status, "committed");
  const count = await f.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM reader_preliminary_publications WHERE tenant_id=$1 AND workspace_id=$2 AND interest_id=$3",
    [concurrent.scope.tenantId, concurrent.scope.workspaceId, concurrent.scope.interestId]);
  assert.equal(count.rows[0]!.count, 1);
}

async function staleInputs(f: PreliminaryNativeFixture): Promise<void> {
  for (const mutation of ["source", "interest", "binding", "tombstone", "membership"] as const) {
    const source = await seedPreliminarySource(f.admin);
    if (mutation === "source") await f.admin.query("UPDATE source_items SET body='Changed content without updating provider hash' WHERE id=$1", [source.sourceItemId]);
    if (mutation === "interest") await f.admin.query("UPDATE interests SET query='Retargeted' WHERE id=$1", [source.scope.interestId]);
    if (mutation === "binding") await f.admin.query("UPDATE source_bindings SET config='{\"feedUrl\":\"https://example.com/retarget\"}' WHERE id=$1", [source.sourceBindingId]);
    if (mutation === "tombstone") await f.admin.query("UPDATE feed_items SET status='TOMBSTONED' WHERE id=$1", [source.feedItemId]);
    if (mutation === "membership") await f.admin.query("UPDATE memberships SET role='VIEWER' WHERE user_id=$1 AND workspace_id=$2", [source.actorId, source.scope.workspaceId]);
    assert.equal((await f.store.publish(source)).status, mutation === "membership" ? "denied" : "conflict", mutation);
  }
}

async function erasure(f: PreliminaryNativeFixture): Promise<void> {
  for (const removed of ["source", "interest", "tenant"] as const) {
    const source = await seedPreliminarySource(f.admin);
    const result = await f.store.publish(source);
    assert.equal(result.status, "published"); assert("receipt" in result);
    const publicationId = result.receipt.publicationId;
    if (removed === "source") {
      await f.admin.query("DELETE FROM feed_items WHERE source_item_id=$1", [source.sourceItemId]);
      await f.admin.query("DELETE FROM source_items WHERE id=$1", [source.sourceItemId]);
    } else if (removed === "interest") {
      await f.admin.query("UPDATE interests SET status='ARCHIVED',deleted_at=clock_timestamp() WHERE id=$1", [source.scope.interestId]);
    } else {
      await f.admin.query("UPDATE tenants SET deleted_at=clock_timestamp() WHERE id=$1", [source.scope.tenantId]);
    }
    assert.notEqual((await f.reader.read({ actorId: source.actorId, scope: source.scope, publicationId })).status, "available");
    const cleaned = await f.cleanup.cleanup();
    assert(cleaned.scanned <= 100 && cleaned.erased >= 1);
    await assertErased(f, publicationId);
  }
}

async function assertErased(f: PreliminaryNativeFixture, publicationId: string): Promise<void> {
  const row = await f.admin.query<{ edition: unknown; status: string; sources: number }>(`SELECT p.edition,p.status,
    (SELECT count(*)::int FROM reader_preliminary_publication_sources s WHERE s.publication_id=p.id) AS sources
    FROM reader_preliminary_publications p WHERE p.id=$1`, [publicationId]);
  assert.deepEqual(row.rows[0], { edition: null, status: "withdrawn", sources: 0 });
}

async function fanoutBound(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  await f.admin.query(`INSERT INTO feed_items SELECT (jsonb_populate_record(NULL::feed_items,to_jsonb(f)||
    jsonb_build_object('id',gen_random_uuid(),'dedupe_key','fanout-'||n::text))).*
    FROM feed_items f CROSS JOIN generate_series(1,1000) n WHERE f.id=$1`, [source.feedItemId]);
  assert.equal((await f.store.publish(source)).status, "conflict", "1001 siblings refuse admission; they are never silently truncated");
  const rows = await f.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM reader_preliminary_publications WHERE tenant_id=$1", [source.scope.tenantId]);
  assert.equal(rows.rows[0]!.count, 0);
}

async function daylightSavingDay(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const sealed = sealPreliminarySummaryEdition({ ...source.sealed.edition, localDay: "2020-10-25", timezone: "Europe/Kyiv",
    periodStartedAt: "2020-10-24T21:00:00.000Z", periodEndedAt: "2020-10-25T22:00:00.000Z", reviewedAt: "2020-10-26T12:00:00.000Z" });
  const result = await f.store.publish({ key: { ...source.key, localDay: sealed.edition.localDay, timezone: sealed.edition.timezone }, sealed });
  assert.equal(result.status, "published"); assert("receipt" in result);
  const row = await f.admin.query<{ hours: number }>("SELECT (extract(epoch FROM period_ended_at-period_started_at)/3600)::int AS hours FROM reader_preliminary_publications WHERE id=$1", [result.receipt.publicationId]);
  assert.equal(row.rows[0]!.hours, 25, "native SQL and the existing local-day resolver agree on DST");
}

async function boundedCleanup(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  // More than one page of valid editions, all admitted through the real writer.
  // The cursor must advance through both eligible and still-live editions.
  for (let day = 0; day < 101; day += 1) {
    const start = new Date(Date.UTC(2020, 0, 2 + day)).toISOString();
    const end = new Date(Date.UTC(2020, 0, 3 + day)).toISOString();
    const sealed = sealPreliminarySummaryEdition({ ...source.sealed.edition, localDay: start.slice(0, 10), periodStartedAt: start, periodEndedAt: end });
    const result = await f.store.publish({ key: { ...source.key, localDay: sealed.edition.localDay, idempotencyKey: `cleanup-${day}` }, sealed });
    assert.equal(result.status, "published");
  }
  await f.admin.query("UPDATE source_items SET body='Superseded source content' WHERE id=$1", [source.sourceItemId]);
  const first = await f.cleanup.cleanup();
  assert.equal(first.scanned, 100); assert(first.erased <= 100);
  const remaining = async () => (await f.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM reader_preliminary_publications WHERE tenant_id=$1 AND edition IS NOT NULL", [source.scope.tenantId])).rows[0]!.count;
  assert(await remaining() >= 1, "one bounded tick cannot erase 101 payloads");
  for (let tick = 0; tick < 3 && await remaining() > 0; tick += 1) {
    const next = await f.cleanup.cleanup();
    assert(next.scanned <= 100 && next.erased <= next.scanned);
  }
  assert.equal(await remaining(), 0, "an import-only scope is not skipped by assessment enumeration");
}
