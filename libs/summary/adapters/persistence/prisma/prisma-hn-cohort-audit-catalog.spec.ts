import { randomUUID } from "node:crypto";
import { Test, type TestingModule } from "@nestjs/testing";
import { hnCohortAuditFixture } from "../../../../../test/support/hn-cohort-audit";
import { AuditHnCohortUseCase } from "../../../features/audit-hn-cohort/audit-hn-cohort.use-case";
import { hnCohortAuditProviders } from "../../../interfaces/rest/hn-cohort-audit.providers";
import { SUMMARY_PRISMA_CLIENT } from "../../../interfaces/rest/summary-provider-tokens";
import type { HnCohortAuditQuery } from "../../../application/contracts/hn-cohort-audit";
import type { ReaderPostsSqlClient } from "./prisma-reader-post-catalog";

describe("HN cohort aggregate SQL snapshot through production composition", () => {
  let f: Awaited<ReturnType<typeof hnCohortAuditFixture>>, module: TestingModule, audit: AuditHnCohortUseCase;
  beforeAll(async () => {
    f = await hnCohortAuditFixture();
    module = await Test.createTestingModule({ providers: [
      { provide: SUMMARY_PRISMA_CLIENT, useValue: f.client }, ...hnCohortAuditProviders,
    ] }).compile();
    audit = module.get(AuditHnCohortUseCase);
  });
  afterAll(async () => { await module?.close(); await f?.db.close(); });
  beforeEach(async () => {
    await f.db.exec("DELETE FROM feed_items; DELETE FROM source_items; UPDATE source_bindings SET status='ENABLED',deleted_at=NULL,config='{\"query\":\"Synthetic\"}'; UPDATE interests SET status='ENABLED',deleted_at=NULL");
    await f.db.query("UPDATE scan_policies SET source_binding_id=$1", [f.query.sourceBindingId]);
  });
  async function report(query: HnCohortAuditQuery = f.query) {
    const result = await audit.execute(query, { interestId: query.interestId, sourceBindingId: query.sourceBindingId,
      scanPolicyId: query.scanPolicyId, startedAt: query.startedAt, endedAt: query.endedAt,
      expectedBindingConfigSha256: query.expectedBindingConfigSha256, candidates: query.candidates });
    if (!result.ok) throw result.error;
    expect(Object.values(result.value.partition).reduce((sum, count) => sum + count, 0)).toBe(query.candidates.length);
    return result.value;
  }

  it("observes source and selected-interest visible row status without leaking identities or authorizing recovery", async () => {
    const source = await f.insertSource(); await f.insertFeed(source);
    const result = await report();
    expect(result.partition.source_present_visible_row_status).toBe(1);
    expect(result.binding).toMatchObject({ state: "current", matchesExpectedConfig: true, configDigestEncoding: "postgres-jsonb-text.v1" });
    expect(result.coverage).toMatchObject({ recoveryAuthorized: false, visibleRowStatusIsBrowseEligibility: false, outsideWorkspaceKeyCollisions: "unknown" });
    const serialized = JSON.stringify(result);
    for (const value of [source, "hn:42", "https://example.test/story", "Synthetic"]) expect(serialized).not.toContain(value);
  });

  it("keeps absent scoped keys unknown while reporting the bounded no-key observation", async () => {
    const result = await report();
    expect(result.partition).toMatchObject({ unknown: 1, source_absent_no_matching_key: 0 });
    expect(result.overlaps.noMatchingScopedKey).toBe(1);
  });

  it("observes a source-absent collision at another provider and binding regardless of hidden status", async () => {
    await f.insertFeed(randomUUID(), { status: "TOMBSTONED", providerKey: "rss", sourceBindingId: randomUUID() });
    const result = await report();
    expect(result.partition.source_absent_existing_key_collision).toBe(1);
    expect(result.overlaps).toMatchObject({ sourcePresent: 0, keyConflict: 1, otherProviderKey: 1, otherBindingKey: 1, nonvisibleKey: 1 });
  });

  it("uses the discussion fallback for a null observed archive URL", async () => {
    await f.insertFeed(randomUUID(), { dedupeKey: "https://news.ycombinator.com/item?id=42" });
    const result = await report({ ...f.query, candidates: [{ ...f.query.candidates[0]!, observedExternalUrl: null }] });
    expect(result.partition.source_absent_existing_key_collision).toBe(1);
  });

  it("keeps RLS active without query predicates and rejects a SQL write under the reader snapshot", async () => {
    await f.insertSource(); await f.insertSource({ workspaceId: randomUUID() });
    const transaction = (operation: Parameters<ReaderPostsSqlClient["$transaction"]>[0]) => f.client.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY, DEFERRABLE");
      await tx.$executeRawUnsafe("SELECT set_config('social_monitor.tenant_id',$1,true),set_config('social_monitor.workspace_id',$2,true),set_config('social_monitor.system_access','false',true)", f.query.tenantId, f.query.workspaceId);
      return operation(tx);
    }, { isolationLevel: "Serializable", timeout: 10000, maxWait: 5000 });
    expect(await transaction(tx => tx.$queryRawUnsafe("SELECT count(*)::int AS count FROM source_items"))).toEqual([{ count: 1 }]);
    await expect(transaction(tx => tx.$executeRawUnsafe("UPDATE source_items SET canonical_url='https://example.test/refused'"))).rejects.toMatchObject({ code: "25006" });
  });

  it("does not borrow rows from another tenant, workspace or interest", async () => {
    const source = await f.insertSource({ tenantId: randomUUID() });
    await f.insertSource({ workspaceId: randomUUID() });
    await f.insertFeed(source, { tenantId: randomUUID() });
    await f.insertFeed(source, { workspaceId: randomUUID(), dedupeKey: "https://example.test/other" });
    await f.insertFeed(source, { interestId: randomUUID() });
    expect((await report()).overlaps).toMatchObject({ sourcePresent: 0, keyConflict: 0 });
    const own = await f.insertSource(); await f.insertFeed(own);
    expect((await report({ ...f.query, workspaceId: randomUUID() as typeof f.query.workspaceId })).binding.state).toBe("unavailable");
  });

  it("observes cross-day sources, missing links, other bindings and source deletion flags", async () => {
    await f.insertSource({ sourceBindingId: randomUUID(), publishedAt: "2026-10-01T00:00:00Z", metadata: { deleted: true } });
    const result = await report();
    expect(result.partition.source_present_other_binding_or_key_conflict).toBe(1);
    expect(result.overlaps).toMatchObject({ sourcePresent: 1, sourceOutsideWindow: 1, sourceDeletionFlag: 1, visibleLink: 0 });
    await f.db.query("UPDATE source_items SET source_binding_id=$1", [f.query.sourceBindingId]);
    expect((await report()).partition.source_present_missing_link).toBe(1);
  });

  it("uses external archive identity separately from current discussion identity and preserves hidden/tombstoned collisions", async () => {
    const source = await f.insertSource({ canonicalUrl: "https://news.ycombinator.com/item?id=42" });
    await f.insertFeed(source, { dedupeKey: "https://news.ycombinator.com/item?id=42" });
    await f.insertFeed(randomUUID(), { status: "HIDDEN", providerKey: "rss", sourceBindingId: randomUUID() });
    const result = await report();
    expect(result.partition.source_present_other_binding_or_key_conflict).toBe(1);
    expect(result.overlaps).toMatchObject({ visibleLink: 1, otherProviderKey: 1, otherBindingKey: 1, nonvisibleKey: 1, keyConflict: 1 });
    await f.insertFeed(source, { status: "TOMBSTONED", dedupeKey: "https://example.test/revoked" });
    expect((await report()).overlaps.tombstonedLink).toBe(1);
  });

  it("looks up fingerprint-derived current keys and preserves tombstone precedence over visible links", async () => {
    const source = await f.insertSource({ metadata: { articleContent: { semanticFingerprint: "synthetic-fingerprint", contentHash: "ignored-hash" } } });
    await f.insertFeed(source, { dedupeKey: "article:synthetic-fingerprint", status: "TOMBSTONED" });
    await f.insertFeed(source);
    expect((await report()).partition.source_present_nonvisible_link).toBe(1);
  });

  it("derives cohort collisions after shared URL sanitation and feed normalization, without deduplicating IDs", async () => {
    const result = await report({ ...f.query, candidates: [
      { ...f.query.candidates[0]!, observedExternalUrl: "https://example.test/story?utm_source=synthetic#fragment" },
      { ...f.query.candidates[0]!, externalId: "hn:43" },
    ] });
    expect(result.partition.source_absent_cohort_key_collision).toBe(2);
    expect(result.overlaps.cohortKeyCollision).toBe(2);
  });

  it.each(["disabled-binding", "deleted-binding", "disabled-interest", "deleted-interest", "wrong-policy", "config-drift"])("keeps %s unknown", async kind => {
    if (kind === "disabled-binding") await f.db.exec("UPDATE source_bindings SET status='DISABLED'");
    if (kind === "deleted-binding") await f.db.exec("UPDATE source_bindings SET deleted_at=clock_timestamp()");
    if (kind === "disabled-interest") await f.db.exec("UPDATE interests SET status='DISABLED'");
    if (kind === "deleted-interest") await f.db.exec("UPDATE interests SET deleted_at=clock_timestamp()");
    if (kind === "wrong-policy") await f.db.query("UPDATE scan_policies SET source_binding_id=$1", [randomUUID()]);
    if (kind === "config-drift") await f.db.exec("UPDATE source_bindings SET config='{}'");
    const result = await report();
    expect(result.partition.unknown).toBe(1);
    expect(result.binding.matchesExpectedConfig).toBe(kind === "config-drift" ? false : null);
    expect(result.overlaps.noMatchingScopedKey).toBe(kind === "config-drift" ? 1 : 0);
  });

  it("refuses source metadata and feed-row overflow without partial evidence", async () => {
    const source = await f.insertSource();
    await f.db.query("UPDATE source_items SET metadata=jsonb_build_object('synthetic',repeat('x',$1::int))", [16 * 1024 * 1024]);
    await expect(report()).rejects.toMatchObject({ code: "external.dependency_unavailable" });
    await f.db.exec("UPDATE source_items SET metadata='{}'");
    await f.db.query(`INSERT INTO feed_items SELECT gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,'hacker-news','HIDDEN',
      'synthetic:'||n FROM generate_series(1,2001) n`, [f.query.tenantId, f.query.workspaceId, f.query.interestId, source, f.query.sourceBindingId]);
    await expect(report()).rejects.toMatchObject({ code: "external.dependency_unavailable" });
  });

  it("fails closed on missing SELECT permission instead of reporting empty source rows", async () => {
    await f.db.exec("REVOKE SELECT ON source_items FROM hn_cohort_audit_reader");
    try { await expect(report()).rejects.toMatchObject({ code: "external.dependency_unavailable" }); }
    finally { await f.db.exec("GRANT SELECT ON source_items TO hn_cohort_audit_reader"); }
  });

  (process.env.HN_COHORT_TEST_SOCKET === undefined ? it.skip : it)("keeps source/feed/config in one snapshot during a concurrent committed change", async () => {
    const source = await f.insertSource();
    let changed = false;
    const concurrent: ReaderPostsSqlClient = { $transaction: (operation, options) => f.client.$transaction(tx => operation({ ...tx,
      $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => {
        const result = await tx.$queryRawUnsafe<T>(sql, ...values);
        if (!changed) {
          changed = true;
          await f.insertFeed(source);
          await f.db.exec("UPDATE source_bindings SET config='{}'; UPDATE source_items SET canonical_url='https://example.test/changed'");
        }
        return result;
      },
    }), options) };
    const competing = await Test.createTestingModule({ providers: [
      { provide: SUMMARY_PRISMA_CLIENT, useValue: concurrent }, ...hnCohortAuditProviders,
    ] }).compile();
    try {
      const input = { interestId: f.query.interestId, sourceBindingId: f.query.sourceBindingId,
        scanPolicyId: f.query.scanPolicyId, startedAt: f.query.startedAt, endedAt: f.query.endedAt,
        expectedBindingConfigSha256: f.query.expectedBindingConfigSha256, candidates: f.query.candidates };
      const snapshot = await competing.get(AuditHnCohortUseCase).execute(f.query, input);
      expect(snapshot).toMatchObject({ ok: true, value: { binding: { matchesExpectedConfig: true }, partition: { source_present_missing_link: 1 } } });
      expect((await report()).binding.matchesExpectedConfig).toBe(false);
    } finally { await competing.close(); }
  });
});
