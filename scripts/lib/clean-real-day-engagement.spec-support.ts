import { currentDatabaseAccess } from "@social-monitor/platform-persistence";
import type { PrismaIngestionWorkerConnection } from
  "../../apps/ingestion-worker/src/adapters/persistence/prisma-ingestion-worker-connection";

type Row = Record<string, unknown>;
type Args = { where?: Row; data?: Row; create?: Row; update?: Row };
export const syntheticCursorGeneration = {
  bindingEpoch: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  catalogEpoch: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  profileEpoch: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
} as const;

// Deterministic persistence double, not an imitation of the acquisition wiring.
// The real source/feed/engagement/scan repositories execute against these tables.
export class AcquisitionDatabaseFixture {
  readonly tables = Object.fromEntries([
    "sourceItem", "feedItem", "feedSignalBaselineSample", "sourceCandidateMemory",
    "sourceItemEngagementSnapshot", "sourceItemEngagementObservation",
    "sourceItemEngagementDailyRollup", "scanAttempt", "cursorCheckpoint",
    "scanLeaseEntry", "sourceScanAdmission", "scanJob", "scanFailureQueueEntry", "conversationUnit",
    "conversationSignalBaselineSample",
  ].map((name) => [name, new FixtureTable(name)]));
  readonly accesses: ReturnType<typeof currentDatabaseAccess>[] = [];
  failSnapshots = false;

  readonly connection = {
    ...this.tables,
    $executeRawUnsafe: async (sql: string) => {
      if (sql !== "SET LOCAL lock_timeout = '1000ms'") throw new Error('Unexpected experimental fixture SQL');
      return 0;
    },
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      // This engagement fixture has native self-posts only: no article URL,
      // pending capture or legacy opportunity. Still exercise the real due query.
      const sql = query.join("?");
      if (sql.includes('public.source_scan_cursor_generation(')) {
        const [tenantId, workspaceId, sourceBindingId, providerKey, id, scanJobId] = values;
        const admission = await this.tables.sourceScanAdmission!.findFirst({ where: {
          id, tenantId, workspaceId, sourceBindingId, providerKey, scanJobId,
        } });
        if (admission === null) throw new Error('Synthetic cursor admission unavailable');
        const existing = await this.tables.cursorCheckpoint!.findFirst({ where: {
          tenantId, sourceBindingId, providerKey, ...syntheticCursorGeneration,
        } });
        if (!sql.includes('INSERT INTO public."cursor_checkpoints"')) {
          return [existing?.workspaceId === workspaceId ? existing : { id: null }];
        }
        const [, , , , , , cursorId, cursorTenant, cursorWorkspace, cursorBinding, cursorProvider, cursor] = values;
        if (cursorTenant !== tenantId || cursorWorkspace !== workspaceId ||
            cursorBinding !== sourceBindingId || cursorProvider !== providerKey) return [];
        if (existing !== null && existing.workspaceId !== workspaceId) return [];
        if (existing !== null) existing.cursorPayload = { cursor };
        else await this.tables.cursorCheckpoint!.create({ data: { id: cursorId, tenantId: cursorTenant,
          workspaceId: cursorWorkspace, sourceBindingId: cursorBinding, providerKey: cursorProvider,
          ...syntheticCursorGeneration, cursorPayload: { cursor } } });
        return [{ id: existing?.id ?? cursorId }];
      }
      if (sql.includes('FROM public."source_scan_admissions"')) {
        const [id, tenantId, workspaceId, sourceBindingId, providerKey, scanJobId] = values;
        const admission = await this.tables.sourceScanAdmission!.findFirst({ where: {
          id, tenantId, workspaceId, sourceBindingId, providerKey, scanJobId,
        } });
        if (admission === null) return [];
        return [{ id }];
      }
      if (!sql.includes("SELECT provider_item_id FROM source_items") ||
          !sql.includes("source_binding_id =") || !sql.includes("LIMIT")) {
        throw new Error("Unexpected SQL in engagement fixture");
      }
      this.accesses.push(currentDatabaseAccess());
      for (const row of this.rows("sourceItem")) {
        const metadata = row.metadata as Row | undefined;
        const capture = metadata?.contentCapture as Row | undefined;
        if (capture?.articleUrl || metadata?.articleCaptureAttempt) {
          throw new Error("Engagement fixture does not support linked article captures");
        }
      }
      return [];
    },
    $transaction: async <T>(operation: (connection: unknown) => Promise<T>) => {
      this.accesses.push(currentDatabaseAccess());
      const before = Object.fromEntries(Object.entries(this.tables).map(
        ([name, table]) => [name, structuredClone(table.rows)],
      ));
      this.tables.sourceItemEngagementSnapshot!.failWrites = this.failSnapshots;
      try {
        return await operation(this.connection);
      } catch (error) {
        for (const [name, rows] of Object.entries(before)) this.tables[name]!.rows = rows;
        throw error;
      }
    },
  } as unknown as PrismaIngestionWorkerConnection;

  rows(name: string): Row[] { return this.tables[name]!.rows; }
}

class FixtureTable {
  rows: Row[] = [];
  failWrites = false;

  constructor(private readonly name: string) { this.update = this.update.bind(this); }

  async findMany(args: Args = {}) {
    return this.rows.filter((row) => matches(row, args.where));
  }
  async findFirst(args: Args) { return (await this.findMany(args))[0] ?? null; }
  async findUnique(args: Args) { return this.findFirst(args); }
  async count(args: Args) { return (await this.findMany(args)).length; }
  async create(args: Args) {
    this.requireWrites();
    if (this.name === "sourceScanAdmission" && this.rows.some((row) =>
      row.id === args.data?.id || (row.tenantId === args.data?.tenantId && row.workspaceId === args.data?.workspaceId &&
      (row.sourceBindingId === args.data?.sourceBindingId || row.scanJobId === args.data?.scanJobId)))) {
      throw Object.assign(new Error("Synthetic admission uniqueness conflict"), { code: "P2002" });
    }
    const row = { createdAt: new Date(), updatedAt: new Date(), seenCount: 1, ...args.data };
    this.rows.push(row);
    return row;
  }
  async createMany(args: { data: readonly Row[] }) {
    for (const data of args.data) await this.create({ data });
    return { count: args.data.length };
  }
  async update(args: Args) {
    this.requireWrites();
    const row = await this.findFirst(args);
    if (row === null) throw new Error("Fixture update target is missing");
    for (const [key, value] of Object.entries(args.data ?? {})) {
      row[key] = isRecord(value) && typeof value.increment === "number"
        ? Number(row[key] ?? 0) + value.increment : value;
    }
    return row;
  }
  async upsert(args: Args) {
    return await this.findFirst(args) === null
      ? this.create({ data: args.create })
      : this.update({ where: args.where, data: args.update });
  }
  async deleteMany(args: Args) {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => !matches(row, args.where));
    return { count: before - this.rows.length };
  }
  private requireWrites() {
    if (this.failWrites) throw new Error("Fixture engagement persistence unavailable");
  }
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (!isRecord(expected)) return row[key] === expected;
    if ("in" in expected) return (expected.in as unknown[]).includes(row[key]);
    if ("lt" in expected) return Number(row[key]) < Number(expected.lt);
    if ("lte" in expected) return Number(row[key]) <= Number(expected.lte);
    return matches(row, expected); // Prisma compound unique selector.
  });
}
function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !(value instanceof Date);
}
