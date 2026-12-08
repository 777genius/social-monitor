import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { InMemorySummaryEventPublisher } from '@social-monitor/summary/adapters/messaging/in-memory-summary-event-publisher';
import { ExecuteSummaryJobUseCase } from '@social-monitor/summary/features/execute-summary-job/execute-summary-job.use-case';
import { ProjectSummaryReadyEventUseCase } from '@social-monitor/delivery/features/project-summary-ready-event/project-summary-ready-event.use-case';
import request from 'supertest';

import { AppModule } from '../../apps/api-gateway/src/app.module';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

describe('Summary lifecycle to realtime replay (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('preserves the real summary event through execution, projection, REST reads and duplicate delivery', async () => {
    const tenant = tenantId(deterministicTestUuid('tenant-summary-lifecycle-e2e'));
    const workspace = workspaceId(deterministicTestUuid('workspace-summary-lifecycle-e2e'));
    const foreignTenant = tenantId(deterministicTestUuid('tenant-summary-lifecycle-foreign-e2e'));
    const foreignWorkspace = workspaceId(deterministicTestUuid('workspace-summary-lifecycle-foreign-e2e'));
    const interestId = 'topic-summary-lifecycle-e2e';
    const idempotencyKey = 'summary-lifecycle-request-1';

    const requestSummary = () =>
      request(app.getHttpServer())
        .post(`/interests/${interestId}/summary-requests`)
        .set('x-tenant-id', tenant)
        .set('x-workspace-id', workspace)
        .set('x-workspace-role', 'member')
        .set('x-request-id', idempotencyKey)
        .set('idempotency-key', idempotencyKey);

    const requested = await requestSummary().expect(201);
    expect(requested.body).toEqual({
      summaryJobId: expect.any(String),
      status: 'requested',
      created: true,
    });
    const summaryJobId = requested.body.summaryJobId as string;

    const duplicateRequest = await requestSummary().expect(201);
    expect(duplicateRequest.body).toEqual({
      summaryJobId,
      status: 'requested',
      created: false,
    });

    const beforeExecution = await request(app.getHttpServer())
      .get(`/summary-jobs/${summaryJobId}/status`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(beforeExecution.body).toMatchObject({
      summaryJobId,
      interestId,
      status: 'requested',
      timeline: [{ status: 'requested', message: 'Summary requested' }],
    });

    const execute = () => app.get(ExecuteSummaryJobUseCase).execute({
      tenantId: tenant,
      workspaceId: workspace,
      summaryJobId,
    });
    const executed = await execute();
    expect(executed).toEqual({
      ok: true,
      value: {
        summaryJobId,
        status: 'no_signal',
        summaryId: expect.any(String),
      },
    });
    if (!executed.ok || executed.value.summaryId === undefined) {
      throw new Error('Expected summary execution to produce a summary id');
    }
    const summaryId = executed.value.summaryId;

    // A terminal retry must return the committed result without another model
    // execution or a second summary.ready event.
    expect(await execute()).toEqual(executed);
    const summaryReadyEvents = app.get(InMemorySummaryEventPublisher)
      .all()
      .filter(event => event.eventType === 'summary.ready');
    expect(summaryReadyEvents).toHaveLength(1);
    const summaryReadyEvent = summaryReadyEvents[0];
    if (summaryReadyEvent === undefined) {
      throw new Error('Expected the summary execution to publish summary.ready');
    }

    expect(summaryReadyEvent).toMatchObject({
      eventType: 'summary.ready',
      schemaVersion: 1,
      tenantId: tenant,
      workspaceId: workspace,
      correlationId: summaryJobId,
      causationId: summaryJobId,
      payload: {
        summaryJobId,
        summaryId,
        tenantId: tenant,
        workspaceId: workspace,
        interestId,
        status: 'no_signal',
      },
    });
    expect(summaryReadyEvent.eventId).toEqual(expect.any(String));
    expect(summaryReadyEvent.occurredAt).toBeInstanceOf(Date);

    const afterExecution = await request(app.getHttpServer())
      .get(`/summary-jobs/${summaryJobId}/status`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(afterExecution.body).toMatchObject({
      summaryJobId,
      interestId,
      status: 'no_signal',
      summaryId,
      timeline: [
        { status: 'requested', message: 'Summary requested' },
        { status: 'running', message: 'Summary generation started' },
        { status: 'no_signal', message: 'Summary completed with no reliable signal' },
      ],
    });

    const detail = await request(app.getHttpServer())
      .get(`/summaries/${summaryId}`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(detail.body).toMatchObject({
      schemaVersion: 'summary.artifact.v1',
      summaryId,
      tenantId: tenant,
      workspaceId: workspace,
      interestId,
      qualityFlags: ['no_signal', 'limited_sources'],
      citations: [],
      noSignalReason: 'No eligible evidence items selected for this interest.',
    });

    const list = await request(app.getHttpServer())
      .get(`/summaries?interestId=${interestId}`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({
      schemaVersion: 'summary.artifact.v1',
      summaryId,
      tenantId: tenant,
      workspaceId: workspace,
      interestId,
    });

    // Project the exact envelope produced by execution. Do not rebuild or
    // overwrite its scope/status in the test: that would hide producer bugs.
    const projectSummaryReady = () =>
      app.get(ProjectSummaryReadyEventUseCase).execute({ event: summaryReadyEvent });
    const projected = await projectSummaryReady();
    expect(projected).toMatchObject({
      ok: true,
      value: {
        realtimeEventId: expect.any(String),
        channel: `interest:${interestId}:summary-status`,
        sequence: 1,
      },
    });
    expect(await projectSummaryReady()).toEqual(projected);

    const channel = `interest:${interestId}:summary-status`;
    const replay = await request(app.getHttpServer())
      .get(`/realtime/events?channel=${encodeURIComponent(channel)}`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(replay.body).toEqual({
      events: [
        expect.objectContaining({
          eventType: 'summary.status.changed.v1',
          channel,
          resourceType: 'summary',
          resourceId: summaryId,
          tenantId: tenant,
          workspaceId: workspace,
          sequence: 1,
          payload: {
            summaryJobId,
            summaryId,
            tenantId: tenant,
            workspaceId: workspace,
            interestId,
            status: 'no_signal',
          },
        }),
      ],
      resyncRequired: false,
    });

    const foreignReplay = await request(app.getHttpServer())
      .get(`/realtime/events?channel=${encodeURIComponent(channel)}`)
      .set('x-tenant-id', foreignTenant)
      .set('x-workspace-id', foreignWorkspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(foreignReplay.body).toEqual({
      events: [],
      resyncRequired: false,
    });
  });
});
