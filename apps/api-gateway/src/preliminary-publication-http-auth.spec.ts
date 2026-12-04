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
    const module = await Test.createTestingModule({
      controllers: [PreliminaryPublicationWriteController, PreliminaryPublicationWithdrawController, PreliminaryPublicationController],
      providers: [
        { provide: UserWorkspaceRequestAuthorizer, useValue: authorizer },
        { provide: PublishPreliminarySummaryUseCase, useValue: { execute: publish } },
        { provide: ReconcilePreliminaryPublicationUseCase, useValue: { execute: jest.fn().mockResolvedValue(ok({ status: 'unknown' })) } },
        { provide: WithdrawPreliminaryPublicationUseCase, useValue: { execute: withdraw } },
        { provide: ReadPreliminaryPublicationUseCase, useValue: { execute: read } },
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
  });

  it('rejects an API key, removed membership, token-only membership and mismatched workspace before any write', async () => {
    await publishRequest().set('authorization', 'Bearer smk_synthetic').expect(403);
    expect(verifyToken).not.toHaveBeenCalled();
    revoked = true; await publishRequest().expect(403);
    revoked = false; source = 'token_claim'; await publishRequest().expect(403);
    source = 'durable'; await publishRequest().set('x-workspace-id', id(10)).expect(403);
    expect(publish).not.toHaveBeenCalled();
  });
});
