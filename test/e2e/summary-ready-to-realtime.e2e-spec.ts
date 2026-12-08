import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { InMemorySummaryEventPublisher } from '@social-monitor/summary/adapters/messaging/in-memory-summary-event-publisher';
import { ExecuteSummaryJobCommandHandler } from '@social-monitor/summary/interfaces/queue/execute-summary-job-command.handler';
import { ProjectSummaryReadyEventHandler } from '@social-monitor/delivery/interfaces/events/project-summary-ready-event.handler';
import { InMemoryQueuePublisher } from '@social-monitor/platform-queue/adapters/in-memory';
import request from 'supertest';

import { DeliveryServiceModule } from '../../apps/delivery-service/src/delivery-service.module';
import { IntelligenceWorkerModule } from '../../apps/intelligence-worker/src/intelligence-worker.module';
import {
  INTELLIGENCE_SUMMARY_JOB_QUEUE_READER,
  type SummaryJobQueueReaderPort,
} from '../../apps/intelligence-worker/src/summary-job-queue-reader';
import { AppModule } from '../../apps/api-gateway/src/app.module';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

describe('Summary lifecycle to realtime replay (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, IntelligenceWorkerModule, DeliveryServiceModule],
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

  it('runs the queued summary through worker and delivery handlers, then replays the committed event', async () => {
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

    // Consume the command produced by the real REST composition through the
    // worker's queue reader and command handler instead of calling the use case
    // directly. This keeps the queue contract and worker tenant boundary in the
    // end-to-end path.
    const queue = app.get<SummaryJobQueueReaderPort>(
      INTELLIGENCE_SUMMARY_JOB_QUEUE_READER,
      { strict: false },
    );
    const deliveries = await queue.drain({
      commandType: 'summary.job.execute',
      limit: 10,
    });
    expect(deliveries).toHaveLength(1);
    const delivery = deliveries[0];
    if (delivery === undefined) {
      throw new Error('Expected the summary request to enqueue a worker command');
    }
    expect(delivery.command).toMatchObject({
      commandType: 'summary.job.execute',
      schemaVersion: 1,
      commandId: summaryJobId,
      payload: { tenantId: tenant, workspaceId: workspace, summaryJobId },
    });

    const worker = app.get<ExecuteSummaryJobCommandHandler>(
      ExecuteSummaryJobCommandHandler,
      { strict: false },
    );
    const executed = await worker.handle(delivery.command);
    await delivery.ack();
    expect(executed).toMatchObject({
      summaryJobId,
      status: 'no_signal',
      summaryId: expect.any(String),
    });
    const summaryId = executed.summaryId;
    if (summaryId === undefined) {
      throw new Error('Expected the worker to persist a summary artifact');
    }
    expect(await queue.drain({ commandType: 'summary.job.execute', limit: 10 })).toHaveLength(0);

    // A redelivery of the same terminal command must return the committed
    // result without another model execution or a second summary.ready event.
    expect(await worker.handle(delivery.command)).toEqual(executed);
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

    // Feed the exact producer envelope through the delivery worker handler.
    // Do not rebuild or overwrite its scope/status in the test: that would hide
    // producer or consumer parsing bugs.
    const deliveryHandler = app.get<ProjectSummaryReadyEventHandler>(
      ProjectSummaryReadyEventHandler,
      { strict: false },
    );
    const projected = await deliveryHandler.handle(summaryReadyEvent);
    expect(projected).toMatchObject({
      realtimeEventId: expect.any(String),
      channel: `interest:${interestId}:summary-status`,
      sequence: 1,
    });
    expect(await deliveryHandler.handle(summaryReadyEvent)).toEqual(projected);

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

    // The in-memory queue must not retain the acknowledged command.
    expect(app.get(InMemoryQueuePublisher).all()).toHaveLength(0);
  });
});
