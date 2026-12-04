import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { seedPreliminarySource, beginPreliminaryTransaction, preliminaryNativeCommand,
  type PreliminaryNativeFixture } from "./preliminary-publication-postgres-fixture";

export async function checkPreliminaryPublicationRaces(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const siblingId = randomUUID();
  await cloneFeed(f, source.feedItemId, siblingId);
  const publisher = await f.runtime.connect();
  const writer = await f.admin.connect();
  try {
    await beginPreliminaryTransaction(publisher, source);
    const admitted = await publisher.query<{ result: { status: string; receipt: { publicationId: string } } }>(
      "SELECT public.reader_preliminary_write($1::jsonb) AS result", [JSON.stringify(preliminaryNativeCommand(source))]);
    assert.equal(admitted.rows[0]!.result.status, "published");
    // These writes are blocked by the actual production row locks, before the
    // publication transaction commits. A NOWAIT/fake fixture guard is not used.
    for (const [sql, values] of [
      ["UPDATE source_items SET body='later revision' WHERE id=$1", [source.sourceItemId]],
      ["UPDATE feed_items SET status='TOMBSTONED' WHERE id=$1", [siblingId]],
      ["UPDATE interests SET query='retargeted' WHERE id=$1", [source.scope.interestId]],
      ["DELETE FROM memberships WHERE workspace_id=$1 AND user_id=$2", [source.scope.workspaceId, source.actorId]],
      [cloneFeedSql, [source.feedItemId, randomUUID(), "TOMBSTONED"]],
    ] as const) await assertBlocked(writer, sql, [...values]);
    await publisher.query("COMMIT");
    await writer.query("UPDATE feed_items SET status='TOMBSTONED' WHERE id=$1", [siblingId]);
    assert.equal((await f.reader.read({ actorId: source.actorId, scope: source.scope,
      publicationId: admitted.rows[0]!.result.receipt.publicationId })).status, "absent");
  } finally {
    await publisher.query("ROLLBACK"); await writer.query("ROLLBACK");
    publisher.release(); writer.release();
  }
  await existingSiblingMove(f);
  await changedBeforeFinalRead(f);
  await oldWriterErasure(f);
}

async function assertBlocked(writer: PoolClient, sql: string, values: unknown[]): Promise<void> {
  await writer.query("BEGIN");
  try {
    await writer.query("SET LOCAL lock_timeout='150ms'");
    await assert.rejects(writer.query(sql, values), { code: "55P03" });
  } finally { await writer.query("ROLLBACK"); }
}

async function existingSiblingMove(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const otherInterest = randomUUID(), otherBinding = randomUUID(), siblingId = randomUUID();
  await f.admin.query(`INSERT INTO interests SELECT (jsonb_populate_record(NULL::interests,to_jsonb(i)||
    jsonb_build_object('id',$2::uuid,'name','other fixture interest'))).* FROM interests i WHERE id=$1`, [source.scope.interestId, otherInterest]);
  await f.admin.query(`INSERT INTO source_bindings SELECT (jsonb_populate_record(NULL::source_bindings,to_jsonb(b)||
    jsonb_build_object('id',$2::uuid,'interest_id',$3::uuid))).* FROM source_bindings b WHERE id=$1`, [source.sourceBindingId, otherBinding, otherInterest]);
  await cloneFeed(f, source.feedItemId, siblingId);
  await f.admin.query("UPDATE feed_items SET interest_id=$2,source_binding_id=$3,status='TOMBSTONED' WHERE id=$1", [siblingId, otherInterest, otherBinding]);
  const publisher = await f.runtime.connect(), writer = await f.admin.connect();
  try {
    await beginPreliminaryTransaction(publisher, source);
    const result = await publisher.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
      [JSON.stringify(preliminaryNativeCommand(source))]);
    assert.equal(result.rows[0]!.result.status, "published", "other-interest tombstones do not revoke this scope");
    await assertBlocked(writer, "UPDATE feed_items SET interest_id=$2,source_binding_id=$3 WHERE id=$1",
      [siblingId, source.scope.interestId, source.sourceBindingId]);
    await publisher.query("COMMIT");
  } finally { await publisher.query("ROLLBACK"); await writer.query("ROLLBACK"); publisher.release(); writer.release(); }
}

async function changedBeforeFinalRead(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const publisher = await f.runtime.connect();
  try {
    await beginPreliminaryTransaction(publisher, source);
    // Establish the caller's earlier snapshot, then commit a sibling tombstone.
    // READ COMMITTED VOLATILE admission must not reuse this old read.
    await publisher.query("SELECT 1 FROM source_items WHERE id=$1", [source.sourceItemId]);
    await cloneFeed(f, source.feedItemId, randomUUID(), "TOMBSTONED");
    const result = await publisher.query<{ result: { status: string } }>("SELECT public.reader_preliminary_write($1::jsonb) AS result",
      [JSON.stringify(preliminaryNativeCommand(source))]);
    assert.equal(result.rows[0]!.result.status, "conflict");
    await publisher.query("COMMIT");
  } finally { await publisher.query("ROLLBACK"); publisher.release(); }
}

async function oldWriterErasure(f: PreliminaryNativeFixture): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const writer = await f.admin.connect();
  try {
    await writer.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await writer.query("SELECT 1 FROM source_items WHERE id=$1", [source.sourceItemId]);
    const published = await f.store.publish(source);
    assert.equal(published.status, "published"); assert("receipt" in published);
    await writer.query("UPDATE feed_items SET status='TOMBSTONED' WHERE id=$1", [source.feedItemId]);
    await writer.query("COMMIT");
    assert.equal((await f.reader.read({ actorId: source.actorId, scope: source.scope,
      publicationId: published.receipt.publicationId })).status, "absent");
    await f.cleanup.cleanup();
    const row = await f.admin.query<{ edition: unknown; refs: number }>(`SELECT p.edition,
      (SELECT count(*)::int FROM reader_preliminary_publication_sources s WHERE s.publication_id=p.id) AS refs
      FROM reader_preliminary_publications p WHERE p.id=$1`, [published.receipt.publicationId]);
    assert.deepEqual(row.rows[0], { edition: null, refs: 0 }, "fresh independent cleanup sees an edition absent from the old writer snapshot");
    assert.equal((await f.store.reconcile(source.key)).status, "withdrawn");
    assert.equal((await f.store.publish(source)).status, "withdrawn");
  } finally { await writer.query("ROLLBACK"); writer.release(); }
}

const cloneFeedSql = `INSERT INTO feed_items SELECT (jsonb_populate_record(NULL::feed_items,to_jsonb(f)||
  jsonb_build_object('id',$2::uuid,'dedupe_key',$2::text,'status',$3::text))).* FROM feed_items f WHERE id=$1`;
async function cloneFeed(f: PreliminaryNativeFixture, id: string, clone: string, status = "VISIBLE"): Promise<void> {
  await f.admin.query(cloneFeedSql, [id, clone, status]);
}
