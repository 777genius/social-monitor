import "reflect-metadata";
import assert from "node:assert/strict";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { StaticWorkspaceAuthorizationPolicy } from "@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy";
import { PrismaIdentityConnection } from "@social-monitor/identity/adapters/persistence/prisma/prisma-identity-connection";
import { PrismaUserWorkspaceMembershipVerifier } from "@social-monitor/identity/adapters/persistence/prisma/prisma-user-workspace-membership.verifier";
import { UserWorkspaceRequestAuthorizer } from "@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer";
import { USER_ACCESS_TOKEN_VERIFIER, USER_WORKSPACE_MEMBERSHIP_VERIFIER, WORKSPACE_AUTHORIZATION_POLICY,
  type UserAccessTokenVerifierPort } from "@social-monitor/identity/ports";
import { defaultPostgresRuntimePoolConfig, getPostgresRuntimePoolDiagnostics } from "@social-monitor/platform-persistence";
import { tenantId, userId, workspaceId } from "@social-monitor/shared-kernel";
import { PreliminaryPublicationDayController } from "@social-monitor/summary/interfaces/rest/preliminary-publication-day.controller";
import { PreliminaryPublicationWithdrawController } from "@social-monitor/summary/interfaces/rest/preliminary-publication-withdraw.controller";
import { PreliminaryPublicationWriteController } from "@social-monitor/summary/interfaces/rest/preliminary-publication-write.controller";
import { PreliminaryPublicationController } from "@social-monitor/summary/interfaces/rest/preliminary-publication.controller";
import { preliminaryPublicationProviders } from "@social-monitor/summary/interfaces/rest/preliminary-publication.providers";
import { PreliminarySourceReferencesController } from "@social-monitor/summary/interfaces/rest/preliminary-source-references.controller";
import type { PreliminarySourceReferencesResponseDto } from "@social-monitor/summary/interfaces/rest/preliminary-source-references.dto";
import { PreliminarySummaryPreviewController } from "@social-monitor/summary/interfaces/rest/preliminary-summary-preview.controller";
import type { PreliminarySummaryPreviewRequestDto, PreliminarySummaryPreviewResponseDto } from
  "@social-monitor/summary/interfaces/rest/preliminary-summary-preview.dto";
import { preliminarySummaryPreviewProviders } from "@social-monitor/summary/interfaces/rest/preliminary-summary-preview.providers";
import { SUMMARY_PRISMA_CLIENT } from "@social-monitor/summary/interfaces/rest/summary-provider-tokens";
import { DomainErrorFilter } from "../../apps/api-gateway/src/domain-error.filter";
import { RequestContextMiddleware } from "../../apps/api-gateway/src/request-context.middleware";
import { mobileApiOperationById, type MobileApiOperationId } from "../../libs/contracts/rest/generated/mobile-api-client";
import { seedPreliminarySource, type PreliminaryNativeFixture, type PreliminaryNativeSource } from
  "./preliminary-publication-postgres-fixture";

/** Full-history PostgreSQL HTTP seam. Only token verification is synthetic;
 * controllers, mapping, use cases, durable membership and SQL capabilities are real. */
export async function checkPreliminaryPublicationHttp(f: PreliminaryNativeFixture, runtimeDatabaseUrl: string): Promise<void> {
  const source = await seedPreliminarySource(f.admin);
  const baseline = getPostgresRuntimePoolDiagnostics();
  // Same process owner and registry: one more lease, never a second API pool.
  const identity = await PrismaIdentityConnection.create(defaultPostgresRuntimePoolConfig(runtimeDatabaseUrl, "api-gateway"));
  let app: INestApplication | undefined;
  const failures: unknown[] = [];
  try {
    assert.deepEqual(getPostgresRuntimePoolDiagnostics(), { ...baseline, activeConnectionLeases: baseline.activeConnectionLeases + 1 });
    const verifier: UserAccessTokenVerifierPort = { verify: async token => {
      assert.equal(token, "token-value", "only the documented synthetic token is accepted");
      return { tenantId: tenantId(source.scope.tenantId), workspaceId: workspaceId(source.scope.workspaceId),
        subject: userId(source.actorId), roles: ["owner"], issuer: "synthetic", audience: ["synthetic"] };
    } };
    const module = await Test.createTestingModule({
      controllers: [PreliminarySourceReferencesController, PreliminarySummaryPreviewController,
        PreliminaryPublicationWriteController, PreliminaryPublicationController, PreliminaryPublicationDayController,
        PreliminaryPublicationWithdrawController],
      providers: [UserWorkspaceRequestAuthorizer,
        { provide: USER_ACCESS_TOKEN_VERIFIER, useValue: verifier },
        { provide: USER_WORKSPACE_MEMBERSHIP_VERIFIER, useValue: new PrismaUserWorkspaceMembershipVerifier(identity) },
        { provide: WORKSPACE_AUTHORIZATION_POLICY, useValue: new StaticWorkspaceAuthorizationPolicy() },
        { provide: SUMMARY_PRISMA_CLIENT, useValue: f.client },
        ...preliminarySummaryPreviewProviders, ...preliminaryPublicationProviders],
    }).compile();
    app = module.createNestApplication();
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new DomainErrorFilter());
    await app.init();
    await lifecycle(app, f, source);
  } catch (error) { failures.push(error); }
  const results = await Promise.allSettled([
    Promise.resolve().then(() => app?.close()), Promise.resolve().then(() => identity.close()),
  ]);
  for (const result of results) if (result.status === "rejected") failures.push(result.reason);
  try {
    assert.deepEqual(getPostgresRuntimePoolDiagnostics(), baseline, "HTTP smoke releases its lease without closing the shared API pool");
  } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Preliminary HTTP fixture and cleanup failed");
  console.log("Preliminary publication HTTP/native PostgreSQL capture, preview, replay, reconciliation, read and withdrawal OK");
}

async function lifecycle(app: INestApplication, f: PreliminaryNativeFixture, source: PreliminaryNativeSource): Promise<void> {
  const call = (operation: PreliminaryOperation, options: OperationInput = {}) => httpOperation(app, source, operation, options);
  const captured = (await call("PreliminarySourceReferencesController_read", {
    body: { interestId: source.scope.interestId, feedItemIds: [source.feedItemId] },
  })).body as PreliminarySourceReferencesResponseDto;
  assert.equal(captured.kind, "preliminary_source_references");
  assert.deepEqual(captured.references, source.sealed.edition.claims[0]!.citations);
  const edition = source.sealed.edition;
  const body: PreliminarySummaryPreviewRequestDto = { interestId: edition.interestId, localDay: edition.localDay,
    timezone: edition.timezone, periodStartedAt: edition.periodStartedAt, periodEndedAt: edition.periodEndedAt,
    reviewedAt: edition.reviewedAt, title: edition.title, coverageDisclosure: edition.coverage.disclosure,
    claims: [{ text: edition.claims[0]!.text, citations: [...captured.references], supportingLinks: [] }] };
  const preview = (await call("PreliminarySummaryPreviewController_create", { body })).body as PreliminarySummaryPreviewResponseDto;
  assert.equal(preview.kind, "preliminary_preview");
  assert.equal(preview.digest, source.sealed.digest);
  assert.deepEqual(preview.edition, { ...body, schemaVersion: "preliminary-summary-edition-v1", ...source.scope,
    reviewerId: source.actorId, provenance: "editorially_prepared_preliminary", assessment: "not_jev_assessed", coverage: "incomplete" });
  await assertPersisted(f, source, { editions: 0, sources: 0, audits: 0 });

  const input = { body: { ...body, previewDigest: preview.digest }, idempotencyKey: source.key.idempotencyKey };
  const published = (await call("PreliminaryPublicationWriteController_create", input)).body as Record<string, unknown>;
  assert.equal(published.status, "published");
  const receipt = published.receipt as { publicationId: string; editionDigest: string; provenance: string };
  assert.match(receipt.publicationId, /^[0-9a-f-]{36}$/u);
  assert.equal(receipt.editionDigest, preview.digest);
  assert.equal(receipt.provenance, "editorially_prepared_preliminary");
  assert.deepEqual((await call("PreliminaryPublicationWriteController_create", input)).body, { status: "replayed", receipt });
  // The existing fault happens after a real commit, including an idempotent replay.
  f.client.loseNextAcknowledgement = true;
  assert.deepEqual((await call("PreliminaryPublicationWriteController_create", input)).body, { status: "unknown" });
  assert.deepEqual((await call("PreliminaryPublicationWriteController_reconcile", input)).body, { status: "committed", receipt });
  assert.deepEqual((await call("PreliminaryPublicationWriteController_reconcile", {
    ...input, idempotencyKey: `${source.key.idempotencyKey}-unseen`,
  })).body, { status: "unknown" }, "an unseen key must not claim absence");
  await assertPersisted(f, source, { editions: 1, sources: 1, audits: 1 });

  const address = { publicationId: receipt.publicationId, query: { interestId: source.scope.interestId } };
  const day = { query: { interestId: source.scope.interestId, localDay: edition.localDay, timezone: edition.timezone } };
  const expected = { kind: "published_preliminary", publicationId: receipt.publicationId,
    digest: preview.digest, edition: preview.edition };
  assert.deepEqual((await call("PreliminaryPublicationController_read", address)).body, expected);
  assert.deepEqual((await call("PreliminaryPublicationDayController_read", day)).body, expected);
  // A stale owner claim cannot authorize a write after durable role removal.
  await f.admin.query("UPDATE memberships SET role='VIEWER' WHERE workspace_id=$1 AND user_id=$2", [source.scope.workspaceId, source.actorId]);
  const denied = await call("PreliminaryPublicationWithdrawController_withdraw", { ...address, status: 403 });
  assert.equal((denied.body as { code: string }).code, "authorization.denied");
  await assertPersisted(f, source, { editions: 1, sources: 1, audits: 1 });
  await f.admin.query("UPDATE memberships SET role='OWNER' WHERE workspace_id=$1 AND user_id=$2", [source.scope.workspaceId, source.actorId]);
  assert.deepEqual((await call("PreliminaryPublicationWithdrawController_withdraw", address)).body, { status: "withdrawn", receipt });
  assert.deepEqual((await call("PreliminaryPublicationWriteController_create", input)).body, { status: "withdrawn", receipt });
  assert.deepEqual((await call("PreliminaryPublicationWriteController_reconcile", input)).body, { status: "withdrawn", receipt });
  await call("PreliminaryPublicationController_read", { ...address, status: 404 });
  await call("PreliminaryPublicationDayController_read", { ...day, status: 404 });
  await assertPersisted(f, source, { editions: 1, sources: 0, audits: 2 });
  const erased = await f.admin.query<{ status: string; edition: unknown; reason: string }>(
    "SELECT status,edition,withdrawal_reason AS reason FROM reader_preliminary_publications WHERE id=$1", [receipt.publicationId]);
  assert.deepEqual(erased.rows, [{ status: "withdrawn", edition: null, reason: "owner_withdrawn" }]);
}

type PreliminaryOperation = Extract<MobileApiOperationId, `Preliminary${string}`>;
type OperationInput = Readonly<{ body?: object; query?: Readonly<Record<string, string>>;
  publicationId?: string; idempotencyKey?: string; status?: number }>;

/** Routes, methods and required headers come from the generated HTTP contract. */
async function httpOperation(app: INestApplication, source: PreliminaryNativeSource,
  operationId: PreliminaryOperation, input: OperationInput) {
  const operation = mobileApiOperationById.get(operationId);
  assert(operation && "requiresBearerJwt" in operation && operation.requiresBearerJwt);
  const path = operation.path.replace("{publicationId}", encodeURIComponent(input.publicationId ?? ""));
  assert(operation.method === "GET" || operation.method === "POST");
  const client = request(app.getHttpServer());
  const call = operation.method === "GET" ? client.get(path) : client.post(path);
  const headers: Record<string, string> = { "x-tenant-id": source.scope.tenantId, "x-workspace-id": source.scope.workspaceId,
    authorization: "Bearer token-value", ...(input.idempotencyKey ? { "idempotency-key": input.idempotencyKey } : {}) };
  for (const header of operation.requiredHeaders) assert(headers[header], `${operationId} requires ${header}`);
  call.set(headers).query(input.query ?? {}).timeout({ response: 5_000, deadline: 10_000 });
  if (input.body !== undefined) call.send(input.body);
  const response = await call.expect(input.status ?? 200);
  if (response.status === 200) assert.equal(response.headers["cache-control"], "no-store");
  return response;
}

async function assertPersisted(f: PreliminaryNativeFixture, source: PreliminaryNativeSource,
  expected: { editions: number; sources: number; audits: number }): Promise<void> {
  const actual = await f.admin.query<typeof expected>(`SELECT
    (SELECT count(*)::int FROM reader_preliminary_publications WHERE tenant_id=$1) AS editions,
    (SELECT count(*)::int FROM reader_preliminary_publication_sources WHERE tenant_id=$1) AS sources,
    (SELECT count(*)::int FROM public_api_audit_events WHERE tenant_id=$1) AS audits`, [source.scope.tenantId]);
  assert.deepEqual(actual.rows, [expected]);
}
