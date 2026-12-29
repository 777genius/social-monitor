import type { PublicationFixtureClient, PublicationRuntimeClient } from "./reader-summary-weekly-publication-github-fixture";
import { readerSummaryPublicationFixtureScope } from "./reader-summary-publication-postgres-fixture-scope";
import { seedVerifiedGitHubScanFixture, type VerifiedGitHubScanFixture } from "./reader-summary-weekly-publication-fixture-scan-seed";

let priorSocketTransport: string | undefined;
beforeEach(() => {
  priorSocketTransport = process.env.READER_SUMMARY_PUBLICATION_TEST_PG18_SOCKET_TRANSPORT;
  delete process.env.READER_SUMMARY_PUBLICATION_TEST_PG18_SOCKET_TRANSPORT;
});
afterEach(() => {
  if (priorSocketTransport === undefined) delete process.env.READER_SUMMARY_PUBLICATION_TEST_PG18_SOCKET_TRANSPORT;
  else process.env.READER_SUMMARY_PUBLICATION_TEST_PG18_SOCKET_TRANSPORT = priorSocketTransport;
});

const suffix = "0123456789abcdef0123";
const database = `reader_summary_publication_test_${suffix}`;
const context = { databaseName: database, adminDatabaseUrl: `postgresql://social_monitor_publication_admin_${suffix}:password@127.0.0.1:5432/${database}` };
const fixture: VerifiedGitHubScanFixture = {
  ...readerSummaryPublicationFixtureScope, sourceBindingId: "synthetic-binding", scanJobId: "synthetic-job",
  scanPolicyId: "synthetic-policy", requestedAt: "2026-07-25T12:00:00.000Z", completedAt: "2026-07-25T12:05:00.000Z",
  executionMetadata: { providerKey: "github-trending-page", status: "succeeded" },
};

function clients(options: { wrongDatabase?: boolean; samePid?: boolean; wrongHost?: boolean; wrongPort?: boolean; bridgeHost?: boolean; missingBinding?: boolean; failJob?: boolean; failRollback?: boolean; failConnect?: boolean; failEnd?: boolean } = {}) {
  const runtimeLogin = `social_monitor_publication_test_${suffix}`;
  const adminLogin = `social_monitor_publication_admin_${suffix}`;
  const serverHost = options.bridgeHost ? "172.18.0.2/32" : "127.0.0.1/32";
  const runtimeQuery = jest.fn(async () => ({ rows: [{ database, pid: 1, login: runtimeLogin, role: runtimeLogin, host: serverHost, port: 5432 }] }));
  const adminQuery = jest.fn(async (sql: string) => {
    if (sql.startsWith("SELECT current_database")) return { rows: [{ database: options.wrongDatabase ? "project" : database,
      pid: options.samePid ? 1 : 2, login: adminLogin, role: adminLogin, host: options.wrongHost ? "127.0.0.2/32" : serverHost, port: options.wrongPort ? 5433 : 5432 }] };
    if (sql.startsWith("SELECT b.id::text FROM source_bindings")) return { rows: options.missingBinding ? [] : [{ id: fixture.sourceBindingId }] };
    if (sql.includes("INSERT INTO scan_jobs") && options.failJob) throw new Error("synthetic insert failure");
    if (sql === "ROLLBACK" && options.failRollback) throw new Error("synthetic rollback failure");
    return { rows: [] };
  });
  const connect = jest.fn(async () => { if (options.failConnect) throw new Error("synthetic connect failure"); });
  const end = jest.fn(async () => { if (options.failEnd) throw new Error("synthetic close failure"); });
  const admin = { query: adminQuery, connect, end } as unknown as Pick<PublicationFixtureClient, "query" | "connect" | "end">;
  return { runtimeQuery, adminQuery, connect, end, runtime: { query: runtimeQuery } as unknown as PublicationRuntimeClient, createClient: () => admin };
}

it("seeds a committed binding using a fresh session for the disposable fixture", async () => {
  const f = clients();
  await seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient);
  expect(f.runtimeQuery).toHaveBeenCalledTimes(1);
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.end).toHaveBeenCalledTimes(1);
  expect(f.adminQuery.mock.calls.map(([sql]) => sql.trim().split(/\s+/u).slice(0, 3).join(" "))).toEqual([
    "SELECT current_database() AS", "BEGIN", "SET LOCAL ROLE", expect.stringContaining("SELECT set_config('social_monitor.tenant_id'"),
    "SELECT b.id::text FROM", "INSERT INTO scan_policies", "INSERT INTO scan_jobs", "COMMIT",
  ]);
});

it("accepts the same container bridge address from both local fixture sessions", async () => {
  const f = clients({ bridgeHost: true });
  await seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient);
  expect(f.end).toHaveBeenCalledTimes(1);
});

it.each([{ wrongDatabase: true }, { samePid: true }, { wrongHost: true }, { wrongPort: true }])("rejects mismatched admin sessions %j before writing", async (options) => {
  const f = clients(options);
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient)).rejects.toThrow("admin identity mismatch");
  expect(f.adminQuery).toHaveBeenCalledTimes(1);
  expect(f.end).toHaveBeenCalledTimes(1);
});

it("rejects an alien tenant or nonlocal URL before connecting", async () => {
  const f = clients();
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, { ...fixture, tenantId: "other" }, f.createClient)).rejects.toThrow("synthetic scope");
  await expect(seedVerifiedGitHubScanFixture(f.runtime, { ...context, adminDatabaseUrl: context.adminDatabaseUrl.replace("127.0.0.1", "example.com") }, fixture, f.createClient)).rejects.toThrow("local disposable database context");
  expect(f.runtimeQuery).not.toHaveBeenCalled();
  expect(f.connect).not.toHaveBeenCalled();
});

it.each([{ missingBinding: true }, { failJob: true }])("rolls back an incomplete fixture %j", async (options) => {
  const f = clients(options);
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient)).rejects.toThrow();
  expect(f.adminQuery.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  expect(f.adminQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
  expect(f.end).toHaveBeenCalledTimes(1);
});

it("reports rollback failure and closes the disposable session", async () => {
  const f = clients({ failJob: true, failRollback: true });
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient)).rejects.toThrow("rollback failed");
  expect(f.end).toHaveBeenCalledTimes(1);
});

it.each(["?port=1", "?user=other", "?password=other", "?host=127.0.0.2", "#fragment"])("rejects URL override %s before connecting", async (query) => {
  const f = clients();
  await expect(seedVerifiedGitHubScanFixture(f.runtime, { ...context, adminDatabaseUrl: context.adminDatabaseUrl + query }, fixture, f.createClient)).rejects.toThrow();
  expect(f.runtimeQuery).not.toHaveBeenCalled();
  expect(f.connect).not.toHaveBeenCalled();
});

it("closes the isolated client when connection setup fails", async () => {
  const f = clients({ failConnect: true });
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient)).rejects.toThrow("connect failure");
  expect(f.adminQuery).not.toHaveBeenCalled();
  expect(f.end).toHaveBeenCalledTimes(1);
});

it("reports both a failed write and a failed connection cleanup", async () => {
  const f = clients({ failJob: true, failEnd: true });
  await expect(seedVerifiedGitHubScanFixture(f.runtime, context, fixture, f.createClient)).rejects.toThrow("connection cleanup failed");
  expect(f.adminQuery.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
});

it("keeps the runtime client out of privileged scan seeding", async () => {
  const { createVerifiedReaderSummaryGitHubFixtureAuthority } = await import("./reader-summary-weekly-publication-github-fixture");
  const query = jest.fn(async (sql: string) => { expect(sql).toEqual(expect.any(String)); return { rows: [] }; });
  const seedScan = jest.fn(async (scan: VerifiedGitHubScanFixture) => { expect(scan.scanPolicyId).toEqual(expect.any(String)); });
  const authority = await createVerifiedReaderSummaryGitHubFixtureAuthority({
    client: { query } as unknown as PublicationRuntimeClient, ...readerSummaryPublicationFixtureScope,
    startedAt: "2026-07-25T00:00:00.000Z", endedAt: "2026-07-26T00:00:00.000Z", seedScan,
  });
  expect(seedScan).toHaveBeenCalledTimes(1);
  expect(seedScan.mock.calls[0]?.[0]).toMatchObject({ ...readerSummaryPublicationFixtureScope,
    sourceBindingId: authority.githubSourceBindingId, executionMetadata: { providerKey: "github-trending-page" } });
  expect(query.mock.calls.some(([sql]) => /INSERT\s+INTO\s+scan_jobs/iu.test(sql))).toBe(false);
});
