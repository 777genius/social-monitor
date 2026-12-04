import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { StaticWorkspaceAuthorizationPolicy } from '@social-monitor/identity/adapters/authorization/static-workspace-authorization-policy';
import { UserWorkspaceRequestAuthorizer } from '@social-monitor/identity/interfaces/authorization/user-workspace-request.authorizer';
import type { UserWorkspaceMembership, WorkspaceRole } from '@social-monitor/identity/ports';
import { ok, tenantId, userId, workspaceId } from '@social-monitor/shared-kernel';
import { PublishPreliminarySummaryUseCase } from '@social-monitor/summary/features/publish-preliminary-summary/publish-preliminary-summary.use-case';
import { ReconcilePreliminaryPublicationUseCase } from '@social-monitor/summary/features/publish-preliminary-summary/reconcile-preliminary-publication.use-case';
import { ReadPreliminaryPublicationUseCase } from '@social-monitor/summary/features/read-preliminary-publication/read-preliminary-publication.use-case';
import { WithdrawPreliminaryPublicationUseCase } from '@social-monitor/summary/features/withdraw-preliminary-publication/withdraw-preliminary-publication.use-case';
import { PreliminaryPublicationWriteController } from '@social-monitor/summary/interfaces/rest/preliminary-publication-write.controller';
import { PreliminaryPublicationWithdrawController } from '@social-monitor/summary/interfaces/rest/preliminary-publication-withdraw.controller';
import { PreliminaryPublicationController } from '@social-monitor/summary/interfaces/rest/preliminary-publication.controller';
import { PreliminarySourceReferencesController } from '@social-monitor/summary/interfaces/rest/preliminary-source-references.controller';
import { ReadPreliminarySourceReferencesUseCase } from '@social-monitor/summary/features/read-preliminary-source-references/read-preliminary-source-references.use-case';
import request from 'supertest';

import { DomainErrorFilter } from './domain-error.filter';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const scope = { tenantId: tenantId(id(1)), workspaceId: workspaceId(id(2)) };
const actor = userId(id(4));
const edition = { interestId: id(3), localDay: '2026-11-26', timezone: 'Europe/Kyiv',
  periodStartedAt: '2026-11-25T22:00:00.000Z', periodEndedAt: '2026-11-26T22:00:00.000Z',
  reviewedAt: '2026-12-03T12:00:00.000Z', coverageDisclosure: 'Synthetic incomplete coverage.', title: 'Synthetic',
  previewDigest: 'a'.repeat(64), claims: [{ text: 'Synthetic claim.', supportingLinks: [], citations: [{
    feedItemId: id(5), sourceItemId: id(6), sourceBindingId: id(7), sourceRevisionSha256: 'a'.repeat(64),
    url: 'https://example.com/article',
  }] }] };

/** Real HTTP/controller/policy boundary; token verification and durable storage
 * are synthetic ports. Native database admission is qualified separately. */
describe('preliminary publication HTTP authorization', () => {
  let app: INestApplication;
  let roles: readonly WorkspaceRole[];
  let source: UserWorkspaceMembership['source'];
  let revoked: boolean;
  let verifyToken: jest.Mock;
  let publish: jest.Mock;
  let withdraw: jest.Mock;
  let read: jest.Mock;
  let references: jest.Mock;

  beforeEach(async () => {
    roles = ['owner']; source = 'durable'; revoked = false;
    verifyToken = jest.fn().mockResolvedValue({ ...scope, subject: actor, roles: ['owner'],
      issuer: 'synthetic', audience: ['synthetic'] });
    const authorizer = new UserWorkspaceRequestAuthorizer({ verify: verifyToken }, {
      verify: async () => revoked ? null : { ...scope, userId: actor, roles, source },
    }, new StaticWorkspaceAuthorizationPolicy());
    publish = jest.fn().mockResolvedValue(ok({ status: 'unknown' }));
    withdraw = jest.fn().mockResolvedValue(ok({ status: 'absent' }));
    read = jest.fn().mockResolvedValue(ok(null));
    references = jest.fn().mockResolvedValue(ok({ kind: 'preliminary_source_references', references: edition.claims[0]!.citations }));
    const module = await Test.createTestingModule({
      controllers: [PreliminaryPublicationWriteController, PreliminaryPublicationWithdrawController, PreliminaryPublicationController,
        PreliminarySourceReferencesController],
      providers: [
        { provide: UserWorkspaceRequestAuthorizer, useValue: authorizer },
        { provide: PublishPreliminarySummaryUseCase, useValue: { execute: publish } },
        { provide: ReconcilePreliminaryPublicationUseCase, useValue: { execute: jest.fn().mockResolvedValue(ok({ status: 'unknown' })) } },
        { provide: WithdrawPreliminaryPublicationUseCase, useValue: { execute: withdraw } },
        { provide: ReadPreliminaryPublicationUseCase, useValue: { execute: read } },
        { provide: ReadPreliminarySourceReferencesUseCase, useValue: { execute: references } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new DomainErrorFilter());
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  const publishRequest = () => request(app.getHttpServer()).post('/preliminary-publication-requests')
    .set('x-tenant-id', scope.tenantId).set('x-workspace-id', scope.workspaceId)
    .set('authorization', 'Bearer synthetic-user').set('idempotency-key', 'synthetic-day').send(edition);
  const withdrawRequest = () => request(app.getHttpServer()).post(`/preliminary-publications/${id(9)}/withdraw`)
    .query({ interestId: id(3) }).set('x-tenant-id', scope.tenantId).set('x-workspace-id', scope.workspaceId)
    .set('authorization', 'Bearer synthetic-user');
  const referencesRequest = (feedItemIds = [id(5)]) => request(app.getHttpServer()).post('/preliminary-source-references')
    .set('x-tenant-id', scope.tenantId).set('x-workspace-id', scope.workspaceId)
    .set('authorization', 'Bearer synthetic-user').send({ interestId: id(3), feedItemIds });

  it.each(['owner', 'admin'] as const)('admits %s writes with the verified actor and request scope', async (role) => {
    roles = [role];
    const response = await publishRequest().expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ actorId: actor, edition: expect.objectContaining({
      ...scope, reviewerId: actor, provenance: 'editorially_prepared_preliminary', assessment: 'not_jev_assessed',
    }) }));
    await withdrawRequest().expect(200);
    expect(withdraw).toHaveBeenCalledWith({ actorId: actor, scope: { ...scope, interestId: id(3) }, publicationId: id(9) });
  });

  it.each(['member', 'viewer'] as const)('keeps %s read access without publication or withdrawal rights', async (role) => {
    roles = [role];
    await publishRequest().expect(403);
    await withdrawRequest().expect(403);
    expect(publish).not.toHaveBeenCalled(); expect(withdraw).not.toHaveBeenCalled();
    await request(app.getHttpServer()).get(`/preliminary-publications/${id(9)}`).query({ interestId: id(3) })
      .set('x-tenant-id', scope.tenantId).set('x-workspace-id', scope.workspaceId)
      .set('authorization', 'Bearer synthetic-user').expect(404);
    expect(read).toHaveBeenCalledTimes(1);
    const current = await referencesRequest().expect(200);
    expect(current.headers['cache-control']).toBe('no-store');
    expect(current.body.kind).toBe('preliminary_source_references');
    expect(references).toHaveBeenCalledWith({ actorId: actor, scope: { ...scope, interestId: id(3) }, feedItemIds: [id(5)] });
  });

  it('rejects an API key, removed membership, token-only membership and mismatched workspace before any write', async () => {
    await publishRequest().set('authorization', 'Bearer smk_synthetic').expect(403);
    expect(verifyToken).not.toHaveBeenCalled();
    revoked = true; await publishRequest().expect(403);
    revoked = false; source = 'token_claim'; await publishRequest().expect(403);
    source = 'durable'; await publishRequest().set('x-workspace-id', id(10)).expect(403);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps source capture behind current durable JWT membership with no role-header fallback', async () => {
    await referencesRequest().set('authorization', 'Bearer smk_synthetic').expect(403);
    await referencesRequest().unset('authorization').set('x-workspace-role', 'owner').expect(403);
    revoked = true; await referencesRequest().expect(403);
    revoked = false; source = 'token_claim'; await referencesRequest().expect(403);
    source = 'durable'; await referencesRequest().set('x-workspace-id', id(10)).expect(403);
    expect(references).not.toHaveBeenCalled();
  });

  it('rejects empty, duplicate and oversized reference requests before source capture', async () => {
    for (const ids of [[], [id(5), id(5)], Array.from({ length: 101 }, (_, index) => id(index + 20))]) {
      await referencesRequest(ids).expect(400);
    }
    expect(references).not.toHaveBeenCalled();
  });
});
