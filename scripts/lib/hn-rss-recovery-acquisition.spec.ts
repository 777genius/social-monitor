import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";

import { IsolatedScanCursorRepository } from "@social-monitor/ingestion/adapters/persistence/isolated-scan-cursor.repository";
import { InMemoryFeedItemReadRepository } from "@social-monitor/feed/adapters/persistence/in-memory-feed-item-read.repository";
import { InMemoryFeedProjectionAdapter } from "../../apps/ingestion-worker/src/adapters/feed/in-memory-feed-projection.adapter";
import { HackerNewsSourceProvider } from "@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-source.provider";
import { HttpHackerNewsClient } from "@social-monitor/ingestion/adapters/source/hacker-news/http-hacker-news-client";
import type { HackerNewsClientPort, HackerNewsSearchOptions, HackerNewsStory } from "@social-monitor/ingestion/adapters/source/hacker-news/hacker-news-client.port";
import { InMemorySourceProviderRegistry } from "@social-monitor/ingestion/adapters/source/in-memory-source-provider.registry";
import { RegistrySourceFetcherAdapter } from "@social-monitor/ingestion/adapters/source/registry-source-fetcher.adapter";
import { RssSourceProvider } from "@social-monitor/ingestion/adapters/source/rss/rss-source.provider";
import { HttpRssClient } from "@social-monitor/ingestion/adapters/source/rss/http-rss-client";
import { guardedContentGet } from "@social-monitor/ingestion/adapters/http/guarded-content-http";
import type { RssClientPort } from "@social-monitor/ingestion/adapters/source/rss/rss-client.port";
import { ExecuteScanUseCase } from "@social-monitor/ingestion/features/execute-scan/execute-scan.use-case";
import { FixedClock, tenantId, workspaceId } from "@social-monitor/shared-kernel";
import type { PrismaIngestionWorkerConnection } from "../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection";

import {
  FakeScanAttemptRepository, FakeScanExecutionReporter,
  FakeConversationProjection, FakeScanFailureQueue, FakeScanLease, FakeSourceItemRepository, SequenceIdGenerator,
} from "../../libs/ingestion/features/execute-scan/execute-scan.use-case.spec-support";
import { CleanRealDaySourceConfigReader } from "./clean-real-day-source-config-reader";
import { executeRecoveryAcquisition, executeRecoveryAcquisitionInDisposableJournalForTest, openDisposableRecoveryAcquisitionFixture, requireCompleteRecoveryFetch, requireCompleteRecoveryScan, validateRecoveryWindow, type RecoveryBinding } from "./hn-rss-recovery-acquisition";
import { parseRecoveryArgs } from "./hn-rss-recovery-plan";
import { disposablePublicationFixtureRuntimeUrl, registerPublicationFixtureRevocation, withProvisionedPublicationFixture } from "./reader-summary-publication-disposable-fixture";
import { runRecoveryInDisposableJournalForTest } from "../run-hn-rss-recovery";

jest.mock("@social-monitor/ingestion/adapters/http/guarded-content-http", () => ({ guardedContentGet: jest.fn() }));

beforeEach(() => {
  jest.mocked(guardedContentGet).mockImplementation(async (input) => {
    const response = await globalThis.fetch(input.url, { headers: input.headers });
    return { status: response.status, headers: response.headers,
      finalUrl: response.url || input.url, body: await response.text() };
  });
});

const tenant = "00000000-0000-7000-8000-000000000301";
const workspace = "00000000-0000-7000-8000-000000000302";
const bindingId = "00000000-0000-7000-8000-000000000303";
const policyId = "00000000-0000-7000-8000-000000000304";
const interestId = "00000000-0000-7000-8000-000000000305";
const observed = new Date("2026-09-24T00:30:00.000Z");

class SyntheticHnClient implements HackerNewsClientPort {
  readonly calls: { query: string; limit: number; options?: HackerNewsSearchOptions }[] = [];
  async searchStories(query: string, limit: number, options?: HackerNewsSearchOptions): Promise<readonly HackerNewsStory[]> {
    this.calls.push({ query, limit, options });
    const stories: readonly HackerNewsStory[] = [
      { id: 12345, kind: "story", title: "Synthetic HN item", url: "https://example.test/hn/12345", by: "synthetic", time: Date.parse("2026-09-23T16:45:00Z") / 1000, score: 4 },
      { id: 12346, kind: "story", title: "Outside synthetic window", url: "https://example.test/hn/12346", by: "synthetic", time: Date.parse("2026-09-23T19:00:00Z") / 1000, score: 4 },
    ];
    return stories.filter((story) =>
      (options?.from === undefined || (story.time ?? 0) * 1000 >= options.from.getTime()) &&
      (options?.to === undefined || (story.time ?? 0) * 1000 < options.to.getTime()),
    ).slice(0, limit);
  }
  async searchComments(): Promise<readonly HackerNewsStory[]> { return []; }
  async getStory(): Promise<HackerNewsStory | null> { return null; }
  async listStoryComments(): Promise<readonly HackerNewsStory[]> { return []; }
  async listStories(): Promise<readonly HackerNewsStory[]> { throw new Error("Historical recovery must not use live listings"); }
}

describe("HN/RSS recovery injected acquisition path", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "hn-rss-acq-test-")); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

  it("rejects arbitrary URLs and a forged active-looking fixture before issuing a synthetic capability", async () => {
    await expect(openDisposableRecoveryAcquisitionFixture("postgresql://runtime@127.0.0.1:5432/social_monitor_production" as never))
      .rejects.toThrow("active provisioned fixture");
    await expect(openDisposableRecoveryAcquisitionFixture(
      "postgresql://social_monitor_publication_test_0123456789abcdef0123@db.example.test:5432/reader_summary_publication_test_0123456789abcdef0123" as never,
    )).rejects.toThrow("active provisioned fixture");
    await expect(openDisposableRecoveryAcquisitionFixture({
      databaseName: "reader_summary_publication_test_0123456789abcdef0123",
      runtimeDatabaseUrl: "postgresql://social_monitor_publication_test_0123456789abcdef0123@127.0.0.1:5432/reader_summary_publication_test_0123456789abcdef0123",
      auditorDatabaseUrl: "",
    })).rejects.toThrow("active provisioned fixture");
  });

  it("revokes fixture provenance and owned resources when the provisioning callback exits", async () => {
    const supplied = { databaseName: "reader_summary_publication_test_0123456789abcdef0123",
      runtimeDatabaseUrl: "synthetic-fixture-url", auditorDatabaseUrl: "synthetic-auditor-url" };
    let issued: typeof supplied | undefined;
    let closes = 0;
    await expect(withProvisionedPublicationFixture(supplied, async (fixture) => {
      issued = fixture;
      expect(fixture).not.toBe(supplied);
      expect(disposablePublicationFixtureRuntimeUrl(fixture)).toBe(supplied.runtimeDatabaseUrl);
      registerPublicationFixtureRevocation(fixture, async () => { closes += 1; });
      throw new Error("synthetic callback failure");
    })).rejects.toThrow("synthetic callback failure");
    expect(closes).toBe(1);
    expect(() => disposablePublicationFixtureRuntimeUrl(issued as typeof supplied)).toThrow("active provisioned fixture");
  });

  it("does not contact a fake loopback PostgreSQL peer even with fixture-shaped URL and role", async () => {
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.end(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const suffix = "0123456789abcdef0123";
      const url = `postgresql://social_monitor_publication_test_${suffix}@127.0.0.1:${port}/reader_summary_publication_test_${suffix}`;
      await expect(openDisposableRecoveryAcquisitionFixture(url as never)).rejects.toThrow("active provisioned fixture");
      const child = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const script = "require('./scripts/lib/hn-rss-recovery-acquisition').openDisposableRecoveryAcquisitionFixtureFromParentIpc().then(() => process.exit(0), (error) => { process.stderr.write(error.message); process.exit(2); })";
        const worker = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "-r", "tsconfig-paths/register", "-e", script], {
          cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe", "ipc"],
          env: { ...process.env, TS_NODE_PROJECT: join(process.cwd(), "tsconfig.build.json") },
        });
        let output = "";
        worker.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        worker.once("message", () => worker.send({ databaseName: `reader_summary_publication_test_${suffix}`, runtimeDatabaseUrl: url }));
        worker.once("error", reject);
        worker.once("close", (code) => resolve({ code, output }));
      });
      expect(child).toEqual({ code: 2, output: "Synthetic recovery requires a provisioned private PostgreSQL 18 socket fixture" });
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects a forged fixture and a real HTTP provider before any provider effect", async () => {
    const provider = new HackerNewsSourceProvider(new HttpHackerNewsClient(), new FixedClock(observed));
    const validate = jest.spyOn(provider, "validateBinding");
    const request = {
      fixture: { close: async () => undefined }, tenantId: tenant, workspaceId: workspace,
      sourceBindingId: bindingId, providerKey: "hacker-news" as const,
      from: "2026-09-23T16:00:00.000Z", to: "2026-09-23T17:00:00.000Z",
      binding: { interestId, scanPolicyId: policyId, interestQuery: "synthetic", config: { mode: "search", query: "synthetic" } },
      runId: "synthetic", attemptId: "synthetic", scanJobId: "synthetic",
      provider,
    };
    await expect(executeRecoveryAcquisitionInDisposableJournalForTest(request as never, directory))
      .rejects.toThrow("fixture-owned connection and provider");
    expect(validate).not.toHaveBeenCalled();
  });

  it("refuses a complete Algolia window whose eleventh valid hit exceeds maxItems", async () => {
    const originalFetch = globalThis.fetch;
    const hits = Array.from({ length: 11 }, (_, index) => ({
      objectID: String(6000 + index), title: "Synthetic HN historical item",
      created_at_i: Date.parse("2026-09-23T16:30:00Z") / 1000, points: 4,
    }));
    globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({
      hits, nbHits: 11, nbPages: 1, page: 0, exhaustiveNbHits: true,
    }), { status: 200 })) as unknown as typeof fetch;
    try {
      const provider = requireCompleteRecoveryScan(new HackerNewsSourceProvider(new HttpHackerNewsClient(), new FixedClock(observed)));
      const scope = {
        tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
        scanJobId: "synthetic", correlationId: "synthetic", config: { maxItems: 10, targetPublishedWindow: {
          startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z",
        } },
      };
      await expect(provider.scan(provider.planScan({ mode: "search", query: "synthetic" }, scope), scope))
        .rejects.toThrow("partial acquisition");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses bounded HN search, canonical ids, isolated per-run cursors and overlap dedupe", async () => {
    const clock = new FixedClock(observed);
    const hn = new SyntheticHnClient();
    const sourceItems = new FakeSourceItemRepository();
    const feedItems = new InMemoryFeedItemReadRepository();
    const feed = new InMemoryFeedProjectionAdapter(feedItems);
    const attempts = new FakeScanAttemptRepository();
    const reporter = new FakeScanExecutionReporter();
    const scanJobs: string[] = [];
    const config = { mode: "search", query: "synthetic", maxItems: 10 };
    const binding = { interestId, scanPolicyId: policyId, interestQuery: "synthetic", config };
    const deps = {
      readBinding: async () => binding,
      acquire: async (request: ReturnType<typeof parseRecoveryArgs>, _binding: RecoveryBinding, identity: { runId: string; attemptId: string; scanJobId: string }) => {
        scanJobs.push(identity.scanJobId);
        const cursor = new IsolatedScanCursorRepository({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId, providerKey: "hacker-news" });
        expect(await cursor.findBySourceBinding({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId, providerKey: "hacker-news" })).toBeNull();
        await expect(cursor.findBySourceBinding({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: "other-binding", providerKey: "hacker-news" })).rejects.toThrow("scope mismatch");
        const provider = new HackerNewsSourceProvider(hn, clock);
        const fetcher = new RegistrySourceFetcherAdapter(
          new InMemorySourceProviderRegistry([provider], []),
          new CleanRealDaySourceConfigReader([{ sourceBindingId: bindingId, config: { ...config, targetPublishedWindow: { startInclusive: request.from, endExclusive: request.to } } }]),
        );
        const scan = new ExecuteScanUseCase(fetcher, sourceItems, feed, attempts, cursor, reporter, new FakeScanFailureQueue(), new FakeScanLease(), new SequenceIdGenerator(), clock);
        const result = await scan.execute({
          tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), scanJobId: identity.scanJobId,
          interestId, sourceBindingId: bindingId, scanPolicyId: policyId,
          providerKey: "hacker-news", sourceQuery: { mode: "search", query: "synthetic" },
          correlationId: identity.runId, causationId: identity.attemptId, retryBudget: 0,
        });
        if (!result.ok) throw result.error;
        expect(result.value.warnings).toEqual([]);
        return { fetched: result.value.fetched, inserted: result.value.inserted, projected: result.value.projected, skippedDuplicates: result.value.skippedDuplicates, warningCount: result.value.warnings.length };
      },
    };
    const execute = async (from: string, to: string) => {
      const argv = ["--tenant-id", tenant, "--workspace-id", workspace, "--source-binding-id", bindingId, "--provider", "hacker-news", "--from", from, "--to", to, "--journal-dir", directory];
      const request = parseRecoveryArgs(argv, observed);
      const plan = await runRecoveryInDisposableJournalForTest(request, deps);
      return runRecoveryInDisposableJournalForTest(parseRecoveryArgs([...argv, "--apply", "--plan-sha256", String(plan.planSha256)], observed), deps);
    };
    const first = await execute("2026-09-23T16:00:00.000Z", "2026-09-23T17:00:00.000Z");
    const second = await execute("2026-09-23T16:30:00.000Z", "2026-09-23T17:30:00.000Z");
    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(sourceItems.all().map((item) => item.toSnapshot().externalId)).toEqual(["hn:12345"]);
    expect(sourceItems.all()[0]?.toSnapshot().ingestedAt).toEqual(observed);
    expect(feedItems.all()).toHaveLength(1);
    expect(feedItems.all()[0]?.toSnapshot().sourceItemId).toBe(sourceItems.all()[0]?.toSnapshot().id);
    expect(scanJobs).toHaveLength(2);
    expect(new Set(scanJobs).size).toBe(2);
    expect(hn.calls).toHaveLength(2);
    expect(hn.calls[0]?.options?.from).toEqual(new Date("2026-09-23T16:00:00.000Z"));
    expect(hn.calls[0]?.options?.to).toEqual(new Date("2026-09-23T17:00:00.000Z"));
  });

  it("retains only dated RSS entries and keeps provider GUID identity", async () => {
    const rssClient: RssClientPort = {
      readFeed: async () => ({ items: [
        { guid: "synthetic-guid-1", link: "https://example.test/rss/1", title: "Synthetic RSS", publishedAt: new Date("2026-09-23T16:45:00Z") },
        { guid: "synthetic-guid-2", link: "https://example.test/rss/2", title: "Out of window", publishedAt: new Date("2026-09-23T18:00:00Z") },
      ] }),
    };
    const provider = new RssSourceProvider(rssClient);
    const result = await provider.scan({ query: { mode: "url", query: "https://example.test/feed.xml" }, maxItems: 10 }, {
      tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
      scanJobId: "synthetic", correlationId: "synthetic",
      config: { targetPublishedWindow: { startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z" } },
    });
    expect(result.items.map((item) => item.externalId)).toEqual(["synthetic-guid-1"]);
  });

  it("recovers the eleventh XML entry after ten newer entries and rejects in-window overflow", async () => {
    const originalFetch = globalThis.fetch;
    const item = (id: string, hour: number) => `<item><guid>${id}</guid><link>https://example.test/${id}</link><title>${id}</title><pubDate>Wed, 23 Sep 2026 ${hour}:30:00 GMT</pubDate></item>`;
    const newer = Array.from({ length: 10 }, (_, index) => item(`new-${index}`, 18)).join("");
    let xml = `<rss><channel>${newer}${item("historical", 16)}</channel></rss>`;
    globalThis.fetch = jest.fn(async () => new Response(xml, { status: 200 })) as unknown as typeof fetch;
    try {
      const provider = requireCompleteRecoveryScan(new RssSourceProvider(new HttpRssClient()));
      const context = {
        tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
        scanJobId: "synthetic", correlationId: "synthetic", config: { targetPublishedWindow: {
          startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z",
        } },
      };
      const plan = provider.planScan({ mode: "url", query: "https://example.test/feed.xml" }, context);
      const bounded = { ...plan, maxItems: 10 };
      const result = await provider.scan(bounded, context);
      expect(result.items.map((entry) => entry.externalId)).toEqual(["historical"]);
      expect(result.warnings).toEqual([]);
      xml = `<rss><channel>${newer}${Array.from({ length: 11 }, (_, index) => item(`historical-${index}`, 16)).join("")}</channel></rss>`;
      await expect(provider.scan(bounded, context)).rejects.toThrow("partial acquisition");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("persists the eleventh in-window XML entry through a complete RSS recovery scan", async () => {
    const originalFetch = globalThis.fetch;
    const item = (id: string, hour: number) => `<item><guid>${id}</guid><link>https://example.test/${id}</link><title>${id}</title><pubDate>Wed, 23 Sep 2026 ${hour}:30:00 GMT</pubDate></item>`;
    const newer = Array.from({ length: 10 }, (_, index) => item(`new-${index}`, 18)).join("");
    globalThis.fetch = jest.fn(async () => new Response(`<rss><channel>${newer}${item("historical", 16)}</channel></rss>`, { status: 200 })) as unknown as typeof fetch;
    try {
      const config = { feedUrl: "https://example.test/feed.xml", maxItems: 10, targetPublishedWindow: {
        startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z",
      } };
      const fetcher = requireCompleteRecoveryFetch(new RegistrySourceFetcherAdapter(
        new InMemorySourceProviderRegistry([requireCompleteRecoveryScan(new RssSourceProvider(new HttpRssClient()))], []),
        new CleanRealDaySourceConfigReader([{ sourceBindingId: bindingId, config }]),
      ));
      const sourceItems = new FakeSourceItemRepository();
      const feedItems = new InMemoryFeedItemReadRepository();
      const scan = new ExecuteScanUseCase(
        fetcher, sourceItems, new InMemoryFeedProjectionAdapter(feedItems),
        new FakeScanAttemptRepository(), new IsolatedScanCursorRepository({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId, providerKey: "rss" }),
        new FakeScanExecutionReporter(), new FakeScanFailureQueue(), new FakeScanLease(), new SequenceIdGenerator(), new FixedClock(observed),
      );
      const result = await scan.execute({
        tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
        scanJobId: "synthetic-rss-scan", providerKey: "rss", sourceQuery: { mode: "url", query: config.feedUrl },
        interestId, scanPolicyId: policyId, correlationId: "synthetic-run", causationId: "synthetic-attempt", retryBudget: 0,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.warnings).toEqual([]);
      expect(sourceItems.all().map((entry) => entry.toSnapshot().externalId)).toEqual(["historical"]);
      expect(feedItems.all()).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects RSS results truncated while merging historical feeds", async () => {
    const provider = requireCompleteRecoveryScan(new RssSourceProvider({
      readFeed: async (feedUrl) => ({ items: [{
        guid: feedUrl, link: feedUrl, title: "Synthetic historical entry",
        publishedAt: new Date("2026-09-23T16:30:00.000Z"),
      }] }),
    }));
    const context = {
      tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
      scanJobId: "synthetic", correlationId: "synthetic", config: {
        feedUrls: ["https://example.test/second.xml"],
        targetPublishedWindow: { startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z" },
      },
    };
    await expect(provider.scan({ query: { mode: "url", query: "https://example.test/first.xml" }, maxItems: 1 }, context))
      .rejects.toThrow("partial acquisition");
  });

  it("refuses partial HN pass and RSS feed results", async () => {
    const hnClient = new SyntheticHnClient();
    const search = hnClient.searchStories.bind(hnClient);
    hnClient.searchStories = async (query, limit, options) => {
      if (query === "synthetic-fail") throw new Error("synthetic provider failure");
      return search(query, limit, options);
    };
    const hn = requireCompleteRecoveryScan(new HackerNewsSourceProvider(hnClient, new FixedClock(observed)));
    const context = {
      tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
      scanJobId: "synthetic", correlationId: "synthetic",
      config: { targetPublishedWindow: { startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z" }, scanPasses: [
        { mode: "search", target: "story", query: "synthetic-fail" },
        { mode: "search", target: "story", query: "synthetic" },
      ] },
    };
    await expect(hn.scan(hn.planScan({ mode: "search", query: "synthetic" }, context), context)).rejects.toThrow("synthetic provider failure");
    const rss = requireCompleteRecoveryScan(new RssSourceProvider({
      readFeed: async (url) => {
        if (url.includes("failed")) throw new Error("synthetic feed failure");
        return { items: [] };
      },
    }));
    const rssContext = { ...context, config: { ...context.config, feedUrls: ["https://example.test/failed.xml"] } };
    await expect(rss.scan(rss.planScan({ mode: "url", query: "https://example.test/feed.xml" }, rssContext), rssContext)).rejects.toThrow("partial acquisition");
  });

  it("rejects every provider warning, including enrichment and root degradation", async () => {
    const provider = new HackerNewsSourceProvider(new SyntheticHnClient(), new FixedClock(observed));
    for (const warning of ["comment enrichment degraded", "missing root", "root lookup degraded"]) {
      const wrapped = requireCompleteRecoveryScan({
        key: () => provider.key(), capabilityProfile: () => provider.capabilityProfile(),
        validateBinding: (query) => provider.validateBinding(query),
        planScan: (query, context) => provider.planScan(query, context),
        classifyError: (error) => provider.classifyError(error),
        scan: async () => ({ items: [], warnings: [warning] }),
      });
      const context = { tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId, scanJobId: "synthetic", correlationId: "synthetic", config: {} };
      await expect(wrapped.scan(wrapped.planScan({ mode: "search", query: "synthetic" }, context), context)).rejects.toThrow("partial acquisition");
    }
  });

  it("retains an older root supporting an in-window HN comment", async () => {
    const client = new SyntheticHnClient();
    client.searchComments = async () => [{
      id: 12348, kind: "comment", storyId: 12347, parentId: 12347,
      text: "synthetic", time: Date.parse("2026-09-23T16:46:00Z") / 1000,
    }];
    client.getStory = async () => ({
      id: 12347, kind: "story", title: "Older synthetic root", url: "https://example.test/hn/12347",
      by: "synthetic", time: Date.parse("2026-09-22T16:00:00Z") / 1000, score: 4,
    });
    const config = { maxItems: 10, targetPublishedWindow: {
      startInclusive: "2026-09-23T16:00:00.000Z", endExclusive: "2026-09-23T17:00:00.000Z",
    }, scanPasses: [
      { mode: "search", target: "story", query: "synthetic" },
      { mode: "search", target: "comment", query: "synthetic" },
    ] };
    const provider = requireCompleteRecoveryScan(new HackerNewsSourceProvider(client, new FixedClock(observed)));
    const fetcher = new RegistrySourceFetcherAdapter(
      new InMemorySourceProviderRegistry([provider], []),
      new CleanRealDaySourceConfigReader([{ sourceBindingId: bindingId, config }]),
    );
    const command = {
      tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId,
      scanJobId: "synthetic-scan", providerKey: "hacker-news", sourceQuery: { mode: "search" as const, query: "synthetic" },
      correlationId: "synthetic-run",
    };
    const raw = await fetcher.fetch(command);
    expect(raw.items.map((item) => item.externalId)).toEqual(["hn:12345", "hn:12347"]);
    expect(raw.warnings).toEqual([]);
    expect(raw.items[1]?.publishedAt.toISOString()).toBe("2026-09-22T16:00:00.000Z");

    const sourceItems = new FakeSourceItemRepository();
    const feedItems = new InMemoryFeedItemReadRepository();
    const conversationProjection = new FakeConversationProjection();
    const scan = new ExecuteScanUseCase(
      requireCompleteRecoveryFetch(fetcher), sourceItems, new InMemoryFeedProjectionAdapter(feedItems),
      new FakeScanAttemptRepository(), new IsolatedScanCursorRepository({ tenantId: tenantId(tenant), workspaceId: workspaceId(workspace), sourceBindingId: bindingId, providerKey: "hacker-news" }),
      new FakeScanExecutionReporter(), new FakeScanFailureQueue(), new FakeScanLease(), new SequenceIdGenerator(), new FixedClock(observed),
      undefined, undefined, conversationProjection,
    );
    const result = await scan.execute({ ...command, interestId, scanPolicyId: policyId, causationId: "synthetic-attempt", retryBudget: 0 });
    expect(result.ok).toBe(true);
    expect(sourceItems.all().map((item) => item.toSnapshot().externalId)).toEqual(["hn:12345", "hn:12347"]);
    expect(feedItems.all()).toHaveLength(2);
    expect(conversationProjection.commands[0]?.conversationUnits).toHaveLength(1);
  });

  it("bounds base and expanded RSS reads before the provider is called", () => {
    const normal = "https://example.test/feed.xml";
    const google = (terms: number) => `https://news.google.com/rss/search?q=${Array.from({ length: terms }, (_, index) => `term${index}`).join("%20OR%20")}`;
    const dayStart = "2026-09-23T00:00:00.000Z";
    const dayEnd = "2026-09-24T00:00:00.000Z";
    expect(() => validateRecoveryWindow("rss", { feedUrl: normal, extraFeedUrls: Array.from({ length: 11 }, (_, index) => `https://example.test/${index}.xml`) }, dayStart, dayEnd, observed)).not.toThrow();
    expect(() => validateRecoveryWindow("rss", { feedUrl: normal, extraFeedUrls: Array.from({ length: 12 }, (_, index) => `https://example.test/${index}.xml`) }, dayStart, dayEnd, observed)).toThrow("exceed 12");
    expect(() => validateRecoveryWindow("rss", { feedUrl: google(12) }, dayStart, dayEnd, observed)).not.toThrow();
    expect(() => validateRecoveryWindow("rss", { feedUrl: google(13) }, dayStart, dayEnd, observed)).toThrow("exceed 12");
    expect(() => validateRecoveryWindow("rss", { feedUrl: google(12), extraFeedUrls: [normal] }, dayStart, dayEnd, observed)).toThrow("exceed 12");
    expect(() => validateRecoveryWindow("rss", { feedUrl: google(1) }, "2026-09-23T16:00:00.000Z", "2026-09-23T17:00:00.000Z", observed)).toThrow("full UTC day");
    expect(() => validateRecoveryWindow("rss", { feedUrl: normal }, "2026-09-23T16:00:00.000Z", "2026-09-23T17:00:00.000Z", observed)).not.toThrow();
  });

  it("rejects invalid RSS acquisition windows before an injected provider effect", async () => {
    let readCalls = 0;
    const provider = new RssSourceProvider({ readFeed: async () => { readCalls += 1; return { items: [] }; } });
    const base = {
      connection: {} as unknown as PrismaIngestionWorkerConnection,
      tenantId: tenant, workspaceId: workspace, sourceBindingId: bindingId,
      providerKey: "rss" as const, runId: "synthetic-run", attemptId: "synthetic-attempt",
      scanJobId: "00000000-0000-7000-8000-000000000399", provider,
    };
    const feedUrl = `https://news.google.com/rss/search?q=${Array.from({ length: 13 }, (_, index) => `term${index}`).join("%20OR%20")}`;
    await expect(executeRecoveryAcquisition({ ...base, from: "2026-09-23T00:00:00.000Z",
      to: "2026-09-24T00:00:00.000Z", binding: { interestId, scanPolicyId: policyId, interestQuery: "synthetic", config: {
        feedUrl: "https://example.test/feed.xml",
        extraFeedUrls: Array.from({ length: 12 }, (_, index) => `https://example.test/${index}.xml`),
      } } }))
      .rejects.toThrow("exceed 12");
    await expect(executeRecoveryAcquisition({ ...base, from: "2026-09-23T00:00:00.000Z",
      to: "2026-09-24T00:00:00.000Z", binding: { interestId, scanPolicyId: policyId, interestQuery: "synthetic", config: { feedUrl } } }))
      .rejects.toThrow("exceed 12");
    await expect(executeRecoveryAcquisition({ ...base, from: "2026-09-23T16:00:00.000Z",
      to: "2026-09-23T17:00:00.000Z", binding: { interestId, scanPolicyId: policyId, interestQuery: "synthetic", config: { feedUrl } } }))
      .rejects.toThrow("full UTC day");
    expect(readCalls).toBe(0);
  });
});
