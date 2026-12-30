import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";

import * as ts from "typescript";

import type { CleanRealDayCollectionReport } from "./clean-real-day-collection-report";
import {
  collectionArtifactPassesBlockingValidation,
  readerSummaryDailyCollectionArtifactPath,
  readerSummaryDailyCollectionArtifactTemporaryPath,
  readExactDayCollectionArtifact,
  refreshCollectionArtifactTargetWindow,
  writeCollectionArtifactAtomically,
} from "./reader-summary-clean-real-day-collection-artifact";
import { readerSummaryDailyMaintenanceScope } from "./reader-summary-daily-maintenance-scope";

describe("reader summary exact-day collection artifacts", () => {
  it('writes Reddit partial evidence only under explicit scope and rejects it as complete-day evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'reddit-partial-'));
    const path = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: '2026-12-19' });
    const base = report('2026-12-19');
    const partial = { ...base, inputs: { ...base.inputs, providerKeys: ['reddit'], coverage: 'BEST_EFFORT_PARTIAL' }, blockingPassed: false } as CleanRealDayCollectionReport;
    try {
      expect(() => writeCollectionArtifactAtomically({ path, report: partial })).toThrow();
      writeCollectionArtifactAtomically({ path, report: partial, allowBestEffortReddit: true,
        requireExactDatePath: true, expectedScope: readerSummaryDailyMaintenanceScope });
      expect(() => readExactDayCollectionArtifact({ path, collectionDate: '2026-12-19', expectedScope: readerSummaryDailyMaintenanceScope })).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("writes a durable explicit artifact for each collection date", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const jul31Path = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-07-31",
    });
    const aug1Path = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-08-01",
    });
    try {
      writeCollectionArtifactAtomically({
        path: jul31Path,
        report: report("2026-07-31"),
        expectedScope: readerSummaryDailyMaintenanceScope,
      });
      writeCollectionArtifactAtomically({
        path: aug1Path,
        report: report("2026-08-01"),
        expectedScope: readerSummaryDailyMaintenanceScope,
      });

      expect(jul31Path).not.toBe(aug1Path);
      expect(jul31Path).toContain("2026-07-31");
      expect(aug1Path).toContain("2026-08-01");
      expect(
        readExactDayCollectionArtifact({
          path: jul31Path,
          collectionDate: "2026-07-31",
          expectedScope: readerSummaryDailyMaintenanceScope,
        })?.run.collectionDate,
      ).toBe("2026-07-31");
      expect(
        readExactDayCollectionArtifact({
          path: aug1Path,
          collectionDate: "2026-08-01",
          expectedScope: readerSummaryDailyMaintenanceScope,
        })?.run.collectionDate,
      ).toBe("2026-08-01");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a fallback tenant or workspace scope", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const path = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-07-31",
    });
    const fallbackScope = {
      tenantId: "00000000-0000-7000-8000-000000007101",
      workspaceId: "00000000-0000-7000-8000-000000007102",
    };
    try {
      expect(() =>
        writeCollectionArtifactAtomically({
          path,
          report: report("2026-07-31", {
            ...fallbackScope,
          }),
          expectedScope: readerSummaryDailyMaintenanceScope,
        }),
      ).toThrow("scope is not the canonical");
      expect(() =>
        writeCollectionArtifactAtomically({
          path,
          report: report("2026-07-31", readerSummaryDailyMaintenanceScope),
          expectedScope: fallbackScope as never,
        }),
      ).toThrow("scope is not canonical");
      writeCollectionArtifactAtomically({
        path,
        report: report("2026-07-31", {
          ...fallbackScope,
        }),
      });

      expect(() =>
        readExactDayCollectionArtifact({
          path,
          collectionDate: "2026-07-31",
          expectedScope: readerSummaryDailyMaintenanceScope,
        }),
      ).toThrow("scope does not match");
      expect(readFileSync(path, "utf8")).toContain("2026-07-31");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects an attempt to write one day under another day's durable path", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const jul31Path = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-07-31",
    });
    try {
      expect(() =>
        writeCollectionArtifactAtomically({
          path: jul31Path,
          report: report("2026-08-01"),
          expectedScope: readerSummaryDailyMaintenanceScope,
        }),
      ).toThrow("not explicit for its report date");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("enforces an exact dated path without imposing maintenance scope", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const priorDayPath = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-08-24",
    });
    try {
      writeCollectionArtifactAtomically({
        path: priorDayPath,
        report: report("2026-08-24"),
        requireExactDatePath: true,
      });

      expect(() =>
        readExactDayCollectionArtifact({
          path: priorDayPath,
          collectionDate: "2026-08-25",
          requireExactDatePath: true,
        }),
      ).toThrow("not explicit for its requested date");
      expect(() =>
        writeCollectionArtifactAtomically({
          path: join(
            directory,
            "reader-summary-clean-real-day-collection.v1.json",
          ),
          report: report("2026-08-25"),
          requireExactDatePath: true,
        }),
      ).toThrow("not explicit for its report date");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a non-date artifact name before it can overwrite another day", () => {
    expect(() =>
      readerSummaryDailyCollectionArtifactPath({
        directory: "/tmp/reader-summary-collection",
        collectionDate: "2026-08-1",
      }),
    ).toThrow("exact UTC date");
  });

  it("gives concurrent artifact invocations unique temporary files in the destination directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const path = readerSummaryDailyCollectionArtifactPath({
      directory,
      collectionDate: "2026-07-31",
    });
    try {
      const temporaryPaths = Array.from({ length: 32 }, () =>
        readerSummaryDailyCollectionArtifactTemporaryPath(path),
      );

      expect(new Set(temporaryPaths).size).toBe(temporaryPaths.length);
      expect(
        temporaryPaths.every(
          (temporaryPath) => dirname(temporaryPath) === directory,
        ),
      ).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cleans a failed atomic temporary file without replacing the destination", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    const destination = join(directory, "occupied.json");
    mkdirSync(destination);
    try {
      expect(() =>
        writeCollectionArtifactAtomically({
          path: destination,
          report: report("2026-07-31"),
        }),
      ).toThrow();
      expect(
        readdirSync(directory).filter((entry) => entry.endsWith(".tmp")),
      ).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects artifact paths that traverse outside their intended directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "reader-summary-collection-"));
    try {
      expect(() =>
        writeCollectionArtifactAtomically({
          path: `${directory}/../escaped.json`,
          report: report("2026-07-31"),
        }),
      ).toThrow("unsafe path segment");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refreshes cumulative exact-day proof without repeating provider calls", () => {
    const existing = refreshableReport();
    const refreshed = refreshCollectionArtifactTargetWindow({
      report: existing,
      targetWindow: {
        ...existing.targetWindow,
        feedItemCount: 137,
        providerCounts: { "x-twitter": 137 },
        newestItemAtByProvider: {
          "x-twitter": "2026-08-27T23:58:00.000Z",
        },
      },
    });

    expect(refreshed.targetWindow.providerCounts["x-twitter"]).toBe(137);
    expect(refreshed.scans[0]?.observability.slo).toMatchObject({
      evaluatedItemCount: 137,
      coverageRatio: 1,
      reasons: ["rate_limited"],
    });
    expect(collectionArtifactPassesBlockingValidation(refreshed)).toBe(true);
  });
});

it('runs the Reddit-only candidate through the real collection control flow as partial even with passing quality gates', async () => {
  const source = readFileSync(join(process.cwd(), 'scripts/run-reader-summary-clean-real-day-collection.ts'), 'utf8');
  const ast = ts.createSourceFile('collection.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter((n: ts.Statement) => ts.isFunctionDeclaration(n) && n.name && ['main', 'tryRunCollection'].includes(n.name.text));
  const code = ts.transpileModule(functions.map((n: ts.Statement) => n.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;
  const directory = mkdtempSync(join(tmpdir(), 'reddit-candidate-flow-'));
  const outputPath = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: '2026-12-19' });
  const scope = { tenantId: '00000000-0000-7000-8000-000000006101', workspaceId: '00000000-0000-7000-8000-000000006102' };
  const baseline = refreshableReport();
  const report = { ...baseline, inputs: { ...baseline.inputs, scope, providerKeys: ['reddit'], coverage: 'BEST_EFFORT_PARTIAL',
    targetPublishedWindow: { startInclusive: '2026-12-19T00:00:00.000Z', endExclusive: '2026-12-20T00:00:00.000Z' } },
    run: { ...baseline.run, collectionDate: '2026-12-19' }, qualityGates: { source: true }, blockingPassed: false };
  const target = { providerKey: 'reddit', config: {} };
  const acquire = jest.fn(async () => [{ status: 'succeeded' }]);
  const close = async () => undefined;
  const context = { process: { env: {} }, console: { log() {}, warn() {} }, Date,
    recalculateExisting: false, artifactOnly: false, update: true, xLateWindow: false, redditHistoricalBestEffort: true, exactDateArtifact: true,
    scheduledCurrentSlot: false, targetCollectionDate: '2026-12-19', targetPublishedWindow: report.inputs.targetPublishedWindow,
    outputPath, maintenanceScope: scope, providerCatchUp: false, requestedProviderKeys: ['reddit'], databaseUrl: 'synthetic',
    collectionPolicyEvaluatedAt: new Date(), allowHistoricalProviderCollection: true,
    allowUnprovenExistingRowsForExactFullCollection: false, waitForXReadiness: false,
    loadDotenvIfPresent() {}, resolvePostgresRuntimePoolConfig: () => ({}), Pool: class { end = close; },
    createTargetDiscoveryConnection: async () => ({ client: {}, close }), PrismaIngestionWorkerConnection: { create: async () => ({ close }) },
    isReaderSummaryProductionHistoryScope: () => true, discoverReaderSummaryProductionHistoryTargets: async () => [target], createTenantScopedPgQuery: () => ({}),
    readTargetWindowProof: async () => ({ providerCounts: {}, newestItemAtByProvider: {} }),
    planDailyProviderCatchUp: () => ({ barrierMessage: null, providerKeysToCollect: ['reddit'], requiredProviderKeys: ['reddit'] }),
    executeCleanRealDayProviderAcquisition: acquire, PrismaGitHubTrendingDurableSnapshotReader: class {}, readFreshWindowProof: async () => ({}),
    buildReport: () => report, noRawSecretFragments: () => true, providerMeetsProductionBlockingPolicy: () => true,
    isLocalDataSourceUnavailable: () => false, writeCollectionArtifactAtomically };
  try {
    const runMain = runInNewContext(`${code}\nmain`, context) as () => Promise<void>;
    await expect(runMain()).rejects.toThrow('collection gates failed');
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ targets: [target], waitForXReadiness: false, redditHistoricalBestEffort: true }));
    expect(JSON.parse(readFileSync(outputPath, 'utf8')).blockingPassed).toBe(false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function report(
  collectionDate: string,
  scope: {
    readonly tenantId: string;
    readonly workspaceId: string;
  } = readerSummaryDailyMaintenanceScope,
): CleanRealDayCollectionReport {
  return {
    schemaVersion: 1,
    artifactFormat: "reader-summary-clean-real-day-collection-v1",
    generatedBy: "npm run run:reader-summary-clean-real-day-collection",
    inputs: {
      database: "local-postgres",
      scope,
      targetPublishedWindow: {
        startInclusive: `${collectionDate}T00:00:00.000Z`,
        endExclusive: nextUtcDate(collectionDate),
      },
    },
    run: { collectionDate },
  } as unknown as CleanRealDayCollectionReport;
}

function nextUtcDate(collectionDate: string): string {
  const value = new Date(`${collectionDate}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString();
}

function refreshableReport(): CleanRealDayCollectionReport {
  const collectionDate = "2026-08-27";
  const window = {
    feedItemCount: 34,
    providerCounts: { "x-twitter": 34 },
    newestItemAtByProvider: {
      "x-twitter": "2026-08-27T23:58:00.000Z",
    },
    sourceQueryLaneCoverageByProvider: { "x-twitter": 1 },
    distinctSourceQueryLaneCountByProvider: { "x-twitter": 7 },
    orphanInterestCount: 0,
    orphanSourceBindingCount: 0,
    interestSnapshotCoverage: 1,
    sourceBindingSnapshotCoverage: 1,
    sourceQueryLaneCoverage: 1,
    distinctSourceQueryLaneCount: 7,
  };
  const qualityGates = {
    everyRequestedProviderSucceeded: true,
    everyRequestedProviderHasTargetItems: true,
    everyRequestedProviderMeetsCollectionSlo: false,
    everyRequestedProviderMeetsBlockingCoveragePolicy: false,
    durableSnapshotProofMatchesRequestedDay: true,
    providerRetriesAreBounded: true,
    noRawSecretFragments: true,
  };

  return {
    schemaVersion: 1,
    artifactFormat: "reader-summary-clean-real-day-collection-v1",
    generatedBy: "npm run run:reader-summary-clean-real-day-collection",
    model: {
      mode: "targeted_real_binding_collection",
      liveNetwork: true,
      liveNetworkProviderKeys: ["x-twitter"],
      durableSnapshotReuseProviderKeys: [],
      rawProviderPayloadPersistedInReport: false,
      rawPostTextPersistedInReport: false,
      rawProviderConfigPersistedInReport: false,
    },
    inputs: {
      database: "local-postgres",
      providerKeys: ["x-twitter"],
      xCollectorConfigured: true,
      targetPublishedWindow: {
        startInclusive: `${collectionDate}T00:00:00.000Z`,
        endExclusive: nextUtcDate(collectionDate),
      },
    },
    run: {
      startedAt: "2026-08-28T00:15:00.000Z",
      completedAt: "2026-08-28T00:17:00.000Z",
      collectionDate,
    },
    targets: [
      {
        providerKey: "x-twitter",
        bindingFingerprint: "binding",
        interestFingerprint: "interest",
        workspaceFingerprint: "workspace",
        plannerEnabled: true,
        canaryRollout: true,
      },
    ],
    scans: [
      {
        providerKey: "x-twitter",
        bindingFingerprint: "binding",
        acquisitionMode: "live_collection",
        attemptCount: 1,
        status: "succeeded",
        fetched: 34,
        inserted: 34,
        projected: 34,
        skippedDuplicates: 0,
        warningCount: 1,
        observability: {
          targetItemCount: 100,
          collectedItemCount: 34,
          acceptedItemCount: 34,
          insertedItemCount: 34,
          outsideWindowItemCount: 0,
          paginationDuplicateItemCount: 0,
          storageDuplicateItemCount: 0,
          totalDuplicateItemCount: 0,
          pageCount: 3,
          paginationStopReason: "target_items",
          rateLimitEventCount: 1,
          coverageState: "degraded",
          slo: {
            met: false,
            targetItemCount: 100,
            evaluatedItemCount: 34,
            coverageRatio: 0.34,
            freshnessLagSeconds: 120,
            maxFreshnessLagSeconds: 21_600,
            reasons: ["target_shortfall", "rate_limited"],
            retryDisposition: "deferred",
          },
          freshness: {
            newestAcceptedPublishedAt: "2026-08-27T23:58:00.000Z",
            lagToWindowEndSeconds: 120,
          },
        },
      },
    ],
    freshWindow: window,
    targetWindow: window,
    qualityGates,
    blockingPassed: false,
  };
}

describe("bounded X recovery artifacts", () => {
  it("sends the same explicit segment to the X collector", () => {
    const source = readFileSync(join(process.cwd(), "scripts/run-reader-summary-clean-real-day-collection.ts"), "utf8");
    const ast = ts.createSourceFile("collection.ts", source, ts.ScriptTarget.Latest, true);
    const fn = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "configForTargetPublishedWindow");
    if (fn === undefined) throw new Error("Collection window configuration not found");
    const code = ts.transpileModule(fn.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    const targetPublishedWindow = { startInclusive: "2026-11-25T04:00:00.000Z", endExclusive: "2026-11-25T12:00:00.000Z" };
    const targetPublishedWindowConfig = { ...targetPublishedWindow, observedAt: "2026-11-28T00:00:00.000Z" };
    const configure = runInNewContext(`${code}\nconfigForTargetPublishedWindow`, {
      Date, xLateWindow: true, targetPublishedWindow, targetPublishedWindowConfig,
    }) as (provider: string, config: Record<string, unknown>) => Record<string, unknown>;
    expect(configure("x-twitter", {})).toEqual({ windowEnd: targetPublishedWindow.endExclusive,
      windowHours: 8, targetPublishedWindow: targetPublishedWindowConfig });
  });

  it("binds an explicit X segment to the requested bounds and keeps it partial", () => {
    const directory = mkdtempSync(join(tmpdir(), "x-segment-"));
    const path = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: "2026-11-25" });
    const baseline = refreshableReport();
    const window = { startInclusive: "2026-11-25T04:00:00.000Z", endExclusive: "2026-11-25T12:00:00.000Z" };
    const partial: CleanRealDayCollectionReport = { ...baseline,
      inputs: { ...baseline.inputs, coverage: "PARTIAL_PROVIDER_WINDOW", targetPublishedWindow: window },
      run: { ...baseline.run, collectionDate: "2026-11-25" }, blockingPassed: false };
    try {
      expect(() => writeCollectionArtifactAtomically({ path, report: partial, allowPartialProviderWindow: true,
        partialProviderWindow: { ...window, endExclusive: "2026-11-25T13:00:00.000Z" } })).toThrow();
      writeCollectionArtifactAtomically({ path, report: partial, allowPartialProviderWindow: true, partialProviderWindow: window });
      expect(collectionArtifactPassesBlockingValidation(partial)).toBe(false);
      expect(() => readExactDayCollectionArtifact({ path, collectionDate: "2026-11-25" })).toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("writes successful X-only scans as partial after final gate recomputation", () => {
    const source = readFileSync(join(process.cwd(), "scripts/run-reader-summary-clean-real-day-collection.ts"), "utf8");
    const ast = ts.createSourceFile("collection.ts", source, ts.ScriptTarget.Latest, true);
    const matches: ts.PropertyAssignment[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "blockingPassed" && node.initializer.getText(ast).includes("Object.values(qualityGates)")) matches.push(node);
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(matches).toHaveLength(1);
    const match = matches[0];
    if (match === undefined) throw new Error("Final gate recomputation not found");
    const expression = match.initializer.getText(ast);
    const evaluate = (xLateWindow: boolean, qualityGates: Record<string, boolean>, redditHistoricalBestEffort = false): boolean => runInNewContext(expression, { xLateWindow, redditHistoricalBestEffort, qualityGates });
    expect(evaluate(false, { source: true }, true)).toBe(false);
    expect(evaluate(false, { source: true })).toBe(true);
    expect(evaluate(false, { source: false })).toBe(false);
    expect(evaluate(true, { source: true })).toBe(false);
    expect(evaluate(true, { source: false })).toBe(false);
    const directory = mkdtempSync(join(tmpdir(), "x-late-success-"));
    const path = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: "2026-11-07" });
    const baseline = refreshableReport();
    const partial: CleanRealDayCollectionReport = { ...baseline,
      inputs: { ...baseline.inputs, coverage: "PARTIAL_PROVIDER_WINDOW", targetPublishedWindow: { startInclusive: "2026-11-07T22:00:00.000Z", endExclusive: "2026-11-08T00:00:00.000Z" } },
      run: { ...baseline.run, collectionDate: "2026-11-07" }, blockingPassed: evaluate(true, { source: true }) };
    try { writeCollectionArtifactAtomically({ path, report: partial, allowPartialProviderWindow: true });
      expect(collectionArtifactPassesBlockingValidation(partial)).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it.each([true, false])("runs the real acquisition/report/write path for X gate=%s", async (sourcePassed) => {
    const source = readFileSync(join(process.cwd(), "scripts/run-reader-summary-clean-real-day-collection.ts"), "utf8");
    const ast = ts.createSourceFile("collection.ts", source, ts.ScriptTarget.Latest, true);
    const names = ["main", "tryRunCollection"];
    const functions = ast.statements.filter((n: ts.Statement) => ts.isFunctionDeclaration(n) && n.name && names.includes(n.name.text));
    expect(functions).toHaveLength(2);
    const code = ts.transpileModule(functions.map((n: ts.Statement) => n.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;
    const directory = mkdtempSync(join(tmpdir(), "x-late-pipeline-"));
    const outputPath = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: "2026-11-07" });
    const baseline = refreshableReport();
    const syntheticReport = { ...baseline,
      inputs: { ...baseline.inputs, scope: { tenantId: "00000000-0000-7000-8000-000000006101", workspaceId: "00000000-0000-7000-8000-000000006102" }, coverage: "PARTIAL_PROVIDER_WINDOW", targetPublishedWindow: { startInclusive: "2026-11-07T22:00:00.000Z", endExclusive: "2026-11-08T00:00:00.000Z" } },
      run: { ...baseline.run, collectionDate: "2026-11-07" }, qualityGates: { source: sourcePassed }, blockingPassed: false };
    const xTarget = { providerKey: "x-twitter", config: {} };
    const close = async () => undefined;
    const acquire = jest.fn(async () => [{ status: sourcePassed ? "succeeded" : "failed" }]);
    const context = { process: { env: { SOCIAL_MONITOR_X_DEFERRED_RETRY_DEADLINE_MS: "1796070000000" } }, console: { log() {}, warn() {} }, Date,
      recalculateExisting: false, artifactOnly: false, update: true, xLateWindow: true, redditHistoricalBestEffort: false, exactDateArtifact: true,
      scheduledCurrentSlot: false,
      targetCollectionDate: "2026-11-07", targetPublishedWindow: syntheticReport.inputs.targetPublishedWindow,
      outputPath, maintenanceScope: undefined, providerCatchUp: false, requestedProviderKeys: ["x-twitter"],
      databaseUrl: "synthetic", collectionPolicyEvaluatedAt: new Date(), allowHistoricalProviderCollection: true,
      allowUnprovenExistingRowsForExactFullCollection: false, waitForXReadiness: false,
      loadDotenvIfPresent() {}, resolvePostgresRuntimePoolConfig: () => ({}), Pool: class { end = close; },
      createTargetDiscoveryConnection: async () => ({ client: {}, close }), PrismaIngestionWorkerConnection: { create: async () => ({ close }) },
      discoverUnboundedCleanRealDayTargets: async () => [xTarget], createTenantScopedPgQuery: () => ({}),
      readTargetWindowProof: async () => ({ providerCounts: {}, newestItemAtByProvider: {} }),
      planDailyProviderCatchUp: () => ({ barrierMessage: null, providerKeysToCollect: ["x-twitter"], requiredProviderKeys: ["x-twitter"] }),
      xTargetWindowAlreadyMeetsProductionPolicy: () => false, configuredProviderCollectionTargetItemCount: () => 100,
      executeCleanRealDayProviderAcquisition: acquire,
      PrismaGitHubTrendingDurableSnapshotReader: class {}, readFreshWindowProof: async () => ({}),
      buildReport: () => syntheticReport, noRawSecretFragments: () => true, providerMeetsProductionBlockingPolicy: () => sourcePassed,
      isLocalDataSourceUnavailable: () => false, writeCollectionArtifactAtomically };
    try {
      const runMain = runInNewContext(`${code}\nmain`, context) as () => Promise<void>;
      await expect(runMain()).rejects.toThrow("collection gates failed");
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(acquire).toHaveBeenCalledWith(expect.objectContaining({
        scheduledXRetryDeadline: undefined,
        xMissingOnly: true,
      }));
      const written = JSON.parse(readFileSync(outputPath, "utf8"));
      expect(written.blockingPassed).toBe(false);
      expect(written.qualityGates.source).toBe(sourcePassed);
      execFileSync("bash", ["-c", 'source "$1"; x_late_partial_artifact "$2" 2026-11-07', "_", process.env.X_LATE_MODE_FIXTURE ?? join(process.cwd(), "ops/deploy/x-late-window/mode.sh"), outputPath]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("stores a partial segment without presenting it as a full-day artifact", () => {
    const directory = mkdtempSync(join(tmpdir(), "x-late-window-"));
    const path = readerSummaryDailyCollectionArtifactPath({ directory, collectionDate: "2026-11-07" });
    const baseline = refreshableReport();
    const partial: CleanRealDayCollectionReport = {
      ...baseline,
      inputs: { ...baseline.inputs, coverage: "PARTIAL_PROVIDER_WINDOW", targetPublishedWindow: {
        startInclusive: "2026-11-07T22:00:00.000Z", endExclusive: "2026-11-08T00:00:00.000Z" } },
      run: { ...baseline.run, collectionDate: "2026-11-07" },
      blockingPassed: false,
    };
    try {
      expect(() => writeCollectionArtifactAtomically({ path, report: partial })).toThrow();
      writeCollectionArtifactAtomically({ path, report: partial, allowPartialProviderWindow: true });
      expect(collectionArtifactPassesBlockingValidation(partial)).toBe(false);
      expect(() => readExactDayCollectionArtifact({ path, collectionDate: "2026-11-07" })).toThrow();
      expect(() => writeCollectionArtifactAtomically({ path, report: { ...partial, blockingPassed: true }, allowPartialProviderWindow: true })).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
