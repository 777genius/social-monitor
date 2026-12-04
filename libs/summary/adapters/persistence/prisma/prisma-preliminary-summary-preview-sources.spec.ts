import {
  PrismaPreliminarySummaryPreviewSources,
  readPreliminarySourcesInTransaction,
  type PreliminaryPreviewSqlClient,
} from "./prisma-preliminary-summary-preview-sources";

const tenantId = "00000000-0000-7000-8000-000000000001";
const workspaceId = "00000000-0000-7000-8000-000000000002";
const interestId = "00000000-0000-7000-8000-000000000003";
const feedId = "00000000-0000-7000-8000-000000000004";
const sourceId = "00000000-0000-7000-8000-000000000005";
const bindingId = "00000000-0000-7000-8000-000000000006";
const actorId = "00000000-0000-7000-8000-000000000007";
const allow = () => ({ check: async () => "allowed" as const });

describe("preliminary preview source reader", () => {
  it("uses a bounded read-only scoped transaction and maps exact timestamps", async () => {
    const row = { tenant_id: tenantId, workspace_id: workspaceId, interest_id: interestId,
      feed_id: feedId, source_id: sourceId, binding_id: bindingId,
      source_tenant_id: tenantId, source_workspace_id: workspaceId, source_binding_id: bindingId,
      content_hash: "a".repeat(64), canonical_url: "https://example.com/article",
      published_at: "2026-11-26T00:00:00.123456Z" };
    const execute = jest.fn().mockResolvedValue(0);
    const query = jest.fn().mockResolvedValue([row]);
    const transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>, options: unknown) => {
      void options;
      return fn({ $executeRawUnsafe: execute, $queryRawUnsafe: query });
    });
    const reader = new PrismaPreliminarySummaryPreviewSources(
      { $transaction: transaction } as unknown as PreliminaryPreviewSqlClient, allow,
    );
    const result = await reader.read({ actorId, scope: { tenantId, workspaceId, interestId }, feedItemIds: [feedId] });
    expect(result.status).toBe("available");
    if (result.status === "available") expect(result.observations[0]).toMatchObject({
      feedItemId: feedId, sourceItemId: sourceId, sourceItemBindingId: bindingId,
      feedPublishedAt: "2026-11-26T00:00:00.123456Z", visibility: "visible",
    });
    expect(transaction.mock.calls[0]![1]).toEqual({ isolationLevel: "Serializable", timeout: 10_000, maxWait: 5_000 });
    expect(execute.mock.calls[0]![0]).toBe("SET TRANSACTION READ ONLY, DEFERRABLE");
    expect(execute.mock.calls[1]!.slice(1)).toEqual([tenantId, workspaceId]);
    expect(query.mock.calls[0]!.slice(1)).toEqual([tenantId, workspaceId, interestId, [feedId]]);
  });

  it("fails closed on malformed or duplicate identifiers and unavailable database", async () => {
    const client = { $transaction: jest.fn().mockRejectedValue(new Error("private detail")) };
    const reader = new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient, allow);
    const scope = { tenantId, workspaceId, interestId };
    expect(await reader.read({ actorId, scope, feedItemIds: [feedId, feedId] })).toEqual({ status: "unavailable" });
    expect(await reader.read({ actorId, scope, feedItemIds: ["not-a-uuid"] })).toEqual({ status: "unavailable" });
    expect(await reader.read({ actorId, scope, feedItemIds: Array<string>(1) })).toEqual({ status: "unavailable" });
    expect(client.$transaction).not.toHaveBeenCalled();
    expect(await reader.read({ actorId, scope, feedItemIds: [feedId] })).toEqual({ status: "unavailable" });
  });

  it("snapshots identifier values once before opening the transaction", async () => {
    const query = jest.fn().mockResolvedValue([]);
    const client = { $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $executeRawUnsafe: async () => 0, $queryRawUnsafe: query }) };
    const reader = new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient, allow);
    let reads = 0;
    const ids: string[] = [];
    Object.defineProperty(ids, 0, { get: () => ++reads === 1 ? feedId : sourceId, enumerable: true });
    expect((await reader.read({ actorId, scope: { tenantId, workspaceId, interestId }, feedItemIds: ids })).status)
      .toBe("available");
    expect(reads).toBe(1);
    expect(query.mock.calls[0]!.slice(1)).toEqual([tenantId, workspaceId, interestId, [feedId]]);
  });

  it("captures scope and feed IDs before awaiting the transaction", async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const query = jest.fn().mockResolvedValue([]);
    const client = { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      await pending;
      return fn({ $executeRawUnsafe: async () => 0, $queryRawUnsafe: query });
    } };
    const reader = new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient, allow);
    const scope = { tenantId, workspaceId, interestId };
    const feedItemIds = [feedId];
    const read = reader.read({ actorId, scope, feedItemIds });
    scope.interestId = sourceId;
    feedItemIds[0] = sourceId;
    release!();
    expect((await read).status).toBe("available");
    expect(query.mock.calls[0]!.slice(1)).toEqual([tenantId, workspaceId, interestId, [feedId]]);
  });

  it("checks access in the same transaction before reading sources", async () => {
    const query = jest.fn().mockResolvedValue([]);
    const tx = { $executeRawUnsafe: jest.fn().mockResolvedValue(0), $queryRawUnsafe: query };
    const client = { $transaction: async (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx) };
    const check = jest.fn().mockResolvedValue("denied");
    const factory = jest.fn().mockReturnValue({ check });
    const reader = new PrismaPreliminarySummaryPreviewSources(client as unknown as PreliminaryPreviewSqlClient, factory);
    const scope = { tenantId, workspaceId, interestId };
    expect(await reader.read({ actorId, scope, feedItemIds: [feedId] })).toEqual({ status: "unavailable" });
    expect(factory).toHaveBeenCalledWith(tx);
    expect(check).toHaveBeenCalledWith({ actorId, scope });
    expect(query).not.toHaveBeenCalled();
  });

  it("reads in the supplied transaction and requires its tenant context in the query", async () => {
    const query = jest.fn().mockResolvedValue([]);
    const execute = jest.fn();
    const tx = { $executeRawUnsafe: execute, $queryRawUnsafe: query };
    const scope = { tenantId, workspaceId, interestId };
    const feedItemIds = [feedId];
    const pending = readPreliminarySourcesInTransaction(tx, { scope, feedItemIds });
    scope.interestId = sourceId;
    feedItemIds[0] = sourceId;
    expect(await pending).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(query.mock.calls[0]!.slice(1)).toEqual([tenantId, workspaceId, interestId, [feedId]]);
    expect(query.mock.calls[0]![0]).toContain("current_setting('social_monitor.tenant_id', true)=$1::text");
    expect(query.mock.calls[0]![0]).toContain("current_setting('social_monitor.workspace_id', true)=$2::text");
    expect(query.mock.calls[0]![0]).toContain("current_setting('social_monitor.system_access', true)='false'");
  });

  it("propagates transaction errors and rejects invalid inputs before querying", async () => {
    const query = jest.fn().mockRejectedValue(new Error("database failed"));
    const tx = { $executeRawUnsafe: jest.fn(), $queryRawUnsafe: query };
    const scope = { tenantId, workspaceId, interestId };
    await expect(readPreliminarySourcesInTransaction(tx, { scope, feedItemIds: [feedId, feedId] }))
      .rejects.toThrow("Invalid preliminary source request");
    await expect(readPreliminarySourcesInTransaction(tx, { scope, feedItemIds: Array<string>(1) }))
      .rejects.toThrow("Invalid preliminary source request");
    expect(query).not.toHaveBeenCalled();
    await expect(readPreliminarySourcesInTransaction(tx, { scope, feedItemIds: [feedId] }))
      .rejects.toThrow("database failed");
  });
});
