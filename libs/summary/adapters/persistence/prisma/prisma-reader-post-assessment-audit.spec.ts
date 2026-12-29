import { randomUUID } from "node:crypto";
import { readerPostAuditFixture } from "../../../../../test/support/reader-post-assessment-audit";

describe("complete assessment identity aggregate over scoped PostgreSQL SQL", () => {
  let f: Awaited<ReturnType<typeof readerPostAuditFixture>>;
  beforeEach(async () => { f = await readerPostAuditFixture(); });
  afterEach(async () => { await f.db.close(); });
  const report = () => f.reader.audit(f.window);

  it("reports a valid current result using a real read-only/deferrable RLS snapshot and aggregate-only output", async () => {
    const post = await f.insertPost();
    await f.insertAssessment(post.input);
    const result = await report();
    expect(result.total).toMatchObject({ denominator: 1, reasons: { valid: 1 }, backlogCount: 0, oldestBacklogAgeMs: null });
    expect(result.configuration).toMatchObject({ provider: "openrouter-systemone", requestedModel: "typesafe/jev-1.13", resultSchemaVersion: "reader_value.v1" });
    expect(Number.isFinite(Date.parse(result.observedAt))).toBe(true);
    expect(f.transactionSettings.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(result);
    for (const privateValue of [post.source.title, post.source.body, post.source.canonicalUrl, post.source.interest,
      post.input.requestBody, post.input.sourceItemId]) expect(serialized).not.toContain(privateValue);
    expect((await f.db.query("SELECT count(*)::int AS count FROM reader_value_assessments")).rows).toEqual([{ count: 1 }]);
  });

  it.each(["source_revision_key", "source_snapshot_sha256", "interest_sha256", "rubric_version", "rubric_sha256",
    "input_builder_version", "model_config_version", "request_sha256"])("does not count a stale %s as valid", async column => {
    const post = await f.insertPost();
    await f.insertAssessment(post.input);
    await f.db.query(`UPDATE reader_value_assessments SET ${column}=$1`, ["b".repeat(64)]);
    expect((await report()).total.reasons).toMatchObject({ valid: 0, stale_identity: 1 });
  });

  it.each(["pending", "running", "retryable_failed", "permanent_failed"])("classifies current %s ahead of an older assessed identity", async state => {
    const post = await f.insertPost();
    await f.insertAssessment({ ...post.input, rubricSha256: "b".repeat(64) });
    await f.insertAssessment(post.input, state);
    const result = await report();
    expect(result.total.reasons[state as keyof typeof result.total.reasons]).toBe(1);
    expect(result.total.reasons.valid).toBe(0);
    expect(result.total.backlogCount).toBe(state === "permanent_failed" ? 0 : 1);
  });

  it.each(["input-mismatch", "expired", "invalid-result", "oversized-result", "unknown-state"])("preserves unavailable outcome %s", async kind => {
    const post = await f.insertPost();
    await f.insertAssessment(post.input);
    if (kind === "input-mismatch") await f.db.query("UPDATE reader_value_assessments SET input_sha256=$1", ["0".repeat(64)]);
    if (kind === "expired") await f.db.exec("UPDATE reader_value_assessments SET expires_at=transaction_timestamp()-interval '1 second'");
    if (kind === "invalid-result") await f.db.exec("UPDATE reader_value_assessments SET result='{}'");
    if (kind === "oversized-result") await f.db.query("UPDATE reader_value_assessments SET result=$1", [JSON.stringify({ privateRaw: "x".repeat(9000) })]);
    if (kind === "unknown-state") await f.db.exec("UPDATE reader_value_assessments SET state='future-state'");
    const expected = { "input-mismatch": "input_mismatch", expired: "expired", "invalid-result": "invalid_result",
      "oversized-result": "invalid_result", "unknown-state": "unknown_state" }[kind]!;
    const result = await report();
    expect(result.total.reasons[expected as keyof typeof result.total.reasons]).toBe(1);
    expect(result.total.reasons.valid).toBe(0);
  });

  it("counts expired pinned work only for current scoped active jobs", async () => {
    const post = await f.insertPost(), job = randomUUID();
    await f.insertAssessment(post.input, "pending");
    await f.db.query("UPDATE reader_value_assessments SET expires_at=transaction_timestamp()-interval '1 second',created_at=transaction_timestamp()-interval '2 hours',pinned_job_ids=ARRAY[$1::uuid]", [job]);
    await f.db.query("INSERT INTO reader_summary_jobs VALUES($1,$2,$3,'RUNNING')", [job, f.window.tenantId, f.window.workspaceId]);
    expect((await report()).total).toMatchObject({ reasons: { expired: 1 }, backlogCount: 1 });
    expect((await report()).total.oldestBacklogAgeMs).toBeGreaterThanOrEqual(7200000);
    await f.db.query("UPDATE reader_summary_jobs SET workspace_id=$1", [randomUUID()]);
    expect((await report()).total.backlogCount).toBe(0);
  });

  it("does not borrow assessments from another tenant, workspace or interest", async () => {
    const post = await f.insertPost();
    for (const column of ["tenantId", "workspaceId", "interestId"] as const) {
      await f.insertAssessment({ ...post.input, [column]: randomUUID() });
    }
    expect((await report()).total.reasons).toMatchObject({ missing: 1, valid: 0 });
    expect((await f.reader.audit({ ...f.window, workspaceId: randomUUID() as typeof f.window.workspaceId })).total.denominator).toBe(0);
  });

  it("enforces RLS even when a reader query has no explicit tenant predicate", async () => {
    await f.insertPost();
    await f.db.query(`INSERT INTO feed_items SELECT $1,$2,$3,source_item_id,provider_key,interest_id,
      source_binding_id,published_at,provider_metadata,status FROM feed_items LIMIT 1`, [randomUUID(), randomUUID(), randomUUID()]);
    const rows = await f.client.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY, DEFERRABLE");
      await tx.$executeRawUnsafe("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)", f.window.tenantId, f.window.workspaceId);
      return tx.$queryRawUnsafe<{ count: number }[]>("SELECT count(*)::int AS count FROM feed_items");
    }, { isolationLevel: "Serializable", timeout: 10000, maxWait: 5000 });
    expect(rows).toEqual([{ count: 1 }]);
  });

  it("distinguishes incomplete Telegram source capture and refuses changed binding identity", async () => {
    const post = await f.insertPost();
    const metadata = { channel: "example_channel", messageId: "42", nativeContentComplete: false, nativeContentIncomplete: true };
    await f.db.exec("UPDATE source_catalog_entries SET provider_key='telegram'; UPDATE source_bindings SET config='{\"channel\":\"example_channel\"}'");
    await f.db.query("UPDATE source_items SET provider_key='telegram',canonical_url='https://t.me/example_channel/42',metadata=$1 WHERE id=$2", [JSON.stringify(metadata), post.input.sourceItemId]);
    await f.db.query("UPDATE feed_items SET provider_key='telegram',provider_metadata=$1", [JSON.stringify(metadata)]);
    expect((await report()).total.reasons.incomplete_source).toBe(1);
    const complete = { ...metadata, nativeContentComplete: true, nativeContentIncomplete: false };
    await f.db.query("UPDATE source_items SET metadata=$1", [JSON.stringify(complete)]);
    await f.db.query("UPDATE feed_items SET provider_metadata=$1", [JSON.stringify(complete)]);
    await f.db.exec("UPDATE source_bindings SET config='{\"channel\":\"another_channel\"}'");
    expect((await report()).total.reasons).toMatchObject({ unsupported_kind: 1, valid: 0 });
  });

  it("uses safe unique-source denominator and excludes revoked/disabled sources", async () => {
    const post = await f.insertPost();
    await f.insertAssessment(post.input);
    await f.db.query("INSERT INTO feed_items SELECT $1,tenant_id,workspace_id,source_item_id,provider_key,interest_id,source_binding_id,published_at,provider_metadata,status FROM feed_items LIMIT 1", [randomUUID()]);
    expect((await report()).total.denominator).toBe(1);
    await f.db.exec("UPDATE source_bindings SET status='DISABLED'");
    expect((await report()).total.denominator).toBe(0);
  });

  it("refuses more than sixteen matching rows rather than silently truncating evidence", async () => {
    const post = await f.insertPost();
    for (let n = 0; n < 17; n += 1) await f.insertAssessment({ ...post.input, inputSha256: n.toString(16).padStart(64, "0") });
    await expect(report()).rejects.toMatchObject({ code: "operation.conflict", message: "Assessment audit identity limit exceeded" });
  });

  it("keeps an exact 2000-candidate audit complete across bounded identity batches", async () => {
    await f.insertPosts(2000);
    const result = await report();
    expect(result.total.denominator).toBe(2000);
    expect(result.total.reasons.missing).toBe(2000);
    expect(result.providers.map(provider => provider.denominator)).toEqual([2000]);
  }, 15_000);

  it("refuses 2001 candidates and byte overflow before rebuilding any input", async () => {
    await f.insertPosts(2001);
    const inspect = jest.spyOn(f.identity, "inspect");
    await expect(report()).rejects.toMatchObject({ code: "operation.conflict" });
    expect(inspect).not.toHaveBeenCalled();
    await f.db.exec("DELETE FROM feed_items WHERE id NOT IN (SELECT id FROM feed_items LIMIT 1)");
    Object.defineProperty(f.identity, "maxSourceBytes", { value: 1 });
    await expect(report()).rejects.toMatchObject({ code: "operation.conflict" });
    expect(inspect).not.toHaveBeenCalled();
  });
});
