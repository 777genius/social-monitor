import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SummaryReadyEventDispatcher } from '@social-monitor/delivery/interfaces/events/summary-ready-event.dispatcher';
import { InMemoryMetricsRecorder } from '@social-monitor/platform-metrics';
import { SystemClock, tenantId, workspaceId } from '@social-monitor/shared-kernel';
import { InMemorySummaryEventPublisher } from '@social-monitor/summary/adapters/messaging/in-memory-summary-event-publisher';
import { ExecuteSummaryJobCommandHandler } from '@social-monitor/summary/interfaces/queue/execute-summary-job-command.handler';
import request from 'supertest';

import { AppModule } from '../../apps/api-gateway/src/app.module';
import { DeliveryServiceModule } from '../../apps/delivery-service/src/delivery-service.module';
import { DELIVERY_SUMMARY_READY_EVENT_DRAIN_LOOP_OPTIONS } from '../../apps/delivery-service/src/delivery-service-provider-tokens';
import { SummaryReadyEventDrainLoop } from '../../apps/delivery-service/src/summary-ready-event-drain-loop';
import type {
  SummaryReadyEventDelivery,
  SummaryReadyEventQueueReaderPort,
} from '../../apps/delivery-service/src/summary-ready-event-queue-reader';
import { IntelligenceWorkerModule } from '../../apps/intelligence-worker/src/intelligence-worker.module';
import { INTELLIGENCE_SUMMARY_QUEUE_DRAIN_LOOP_OPTIONS } from '../../apps/intelligence-worker/src/intelligence-worker-provider-tokens';
import { SummaryJobQueueDrainLoop } from '../../apps/intelligence-worker/src/summary-job-queue-drain-loop';
import {
  INTELLIGENCE_SUMMARY_JOB_QUEUE_READER,
  type SummaryJobQueueReaderPort,
} from '../../apps/intelligence-worker/src/summary-job-queue-reader';
import { deterministicTestUuid } from './support/deterministic-test-uuid';

describe('Summary lifecycle to realtime replay (e2e)', () => {
  jest.setTimeout(30_000);

  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, IntelligenceWorkerModule, DeliveryServiceModule],
    })
      // The test drives both real drain-loop classes explicitly below. Keep
      // module lifecycle startup deterministic and prevent parallel consumers.
      .overrideProvider(INTELLIGENCE_SUMMARY_QUEUE_DRAIN_LOOP_OPTIONS)
      .useValue({
        enabled: false,
        intervalMs: 60_000,
        limit: 10,
        runOnStart: false,
      })
      .overrideProvider(DELIVERY_SUMMARY_READY_EVENT_DRAIN_LOOP_OPTIONS)
      .useValue({
        enabled: false,
        intervalMs: 60_000,
        limit: 10,
        runOnStart: false,
      })
      .compile();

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
    // directly. This exercises queue payload parsing and worker tenant scope.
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
    expect(executed).toMatchObject({
      summaryJobId,
      status: 'no_signal',
      summaryId: expect.any(String),
    });
    const summaryId = executed.summaryId;
    if (summaryId === undefined) {
      throw new Error('Expected the worker to persist a summary artifact');
    }

    // The producer must have committed summary.ready before any redelivery.
    const summaryPublisher = app.get(InMemorySummaryEventPublisher);
    const initialSummaryReadyEvents = summaryPublisher
      .all()
      .filter(event => event.eventType === 'summary.ready');
    expect(initialSummaryReadyEvents).toHaveLength(1);
    const summaryReadyEvent = initialSummaryReadyEvents[0];
    if (summaryReadyEvent === undefined) {
      throw new Error('Expected the initial execution to publish summary.ready');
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

    // Simulate an uncertain acknowledgement after the worker committed. The
    // queue must redeliver the command and the terminal job must remain safe.
    await delivery.nack({ requeue: true });
    const redeliveryDiagnostics: boolean[] = [];
    let redeliveryAcks = 0;
    let redeliveryNacks = 0;
    const observedQueue: SummaryJobQueueReaderPort = {
      drain: async params => {
        const batch = await queue.drain(params);
        redeliveryDiagnostics.push(...batch.map(item => item.diagnostics.redelivered));
        return batch.map(item => ({
          ...item,
          ack: async () => {
            await item.ack();
            redeliveryAcks += 1;
          },
          nack: async (...args: Parameters<typeof item.nack>) => {
            redeliveryNacks += 1;
            await item.nack(...args);
          },
        }));
      },
    };
    const workerLoop = new SummaryJobQueueDrainLoop(
      observedQueue,
      worker,
      { enabled: true, intervalMs: 60_000, limit: 10, runOnStart: true },
      new InMemoryMetricsRecorder(),
      new SystemClock(),
    );
    try {
      await workerLoop.onModuleInit();
    } finally {
      await workerLoop.onModuleDestroy();
    }
    expect(redeliveryDiagnostics).toEqual([true]);
    expect(redeliveryAcks).toBe(1);
    expect(redeliveryNacks).toBe(0);
    expect(await queue.drain({ commandType: 'summary.job.execute', limit: 10 })).toHaveLength(0);

    const finalSummaryReadyEvents = summaryPublisher
      .all()
      .filter(event => event.eventType === 'summary.ready');
    expect(finalSummaryReadyEvents).toHaveLength(1);
    expect(finalSummaryReadyEvents[0]).toEqual(summaryReadyEvent);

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

    // Deliver the producer envelope one at a time so the initial projection
    // is proven before a duplicate is replayed through the delivery loop.
    const deliveryHandler = app.get<SummaryReadyEventDispatcher>(
      SummaryReadyEventDispatcher,
      { strict: false },
    );
    const deliveryHandlerSpy = jest.spyOn(deliveryHandler, 'handle');
    const acknowledgedEventIds: string[] = [];
    const eventDeliveryDiagnostics: boolean[] = [];
    const eventDeliveries: SummaryReadyEventDelivery[] = [];
    const createEventDelivery = (redelivered: boolean): SummaryReadyEventDelivery => ({
      event: summaryReadyEvent,
      diagnostics: { redelivered, deadLetterCount: 0 },
      ack: async () => {
        acknowledgedEventIds.push(summaryReadyEvent.eventId);
      },
      nack: async () => {
        throw new Error('Unexpected summary-ready event nack');
      },
    });
    const eventQueue: SummaryReadyEventQueueReaderPort = {
      drain: async ({ limit }) => {
        const batch = eventDeliveries.splice(0, limit);
        eventDeliveryDiagnostics.push(...batch.map(item => item.diagnostics.redelivered));
        return batch;
      },
    };
    const runDeliveryLoop = async (): Promise<void> => {
      const deliveryLoop = new SummaryReadyEventDrainLoop(
        eventQueue,
        deliveryHandler,
        { enabled: true, intervalMs: 60_000, limit: 10, runOnStart: true },
        new InMemoryMetricsRecorder(),
        new SystemClock(),
      );
      try {
        await deliveryLoop.onModuleInit();
      } finally {
        await deliveryLoop.onModuleDestroy();
      }
    };

    eventDeliveries.push(createEventDelivery(false));
    await runDeliveryLoop();
    expect(eventDeliveryDiagnostics).toEqual([false]);
    expect(acknowledgedEventIds).toEqual([summaryReadyEvent.eventId]);
    expect(deliveryHandlerSpy).toHaveBeenCalledTimes(1);
    expect(deliveryHandlerSpy).toHaveBeenNthCalledWith(1, summaryReadyEvent);

    const channel = `interest:${interestId}:summary-status`;
    const readRealtimeReplay = () =>
      request(app.getHttpServer())
        .get(`/realtime/events?channel=${encodeURIComponent(channel)}`)
        .set('x-tenant-id', tenant)
        .set('x-workspace-id', workspace)
        .set('x-workspace-role', 'viewer')
        .expect(200);
    const firstReplay = await readRealtimeReplay();
    expect(firstReplay.body).toEqual({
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

    eventDeliveries.push(createEventDelivery(true));
    await runDeliveryLoop();
    expect(eventDeliveryDiagnostics).toEqual([false, true]);
    expect(acknowledgedEventIds).toEqual([
      summaryReadyEvent.eventId,
      summaryReadyEvent.eventId,
    ]);
    expect(deliveryHandlerSpy).toHaveBeenCalledTimes(2);
    expect(deliveryHandlerSpy).toHaveBeenNthCalledWith(2, summaryReadyEvent);
    const replayAfterRedelivery = await readRealtimeReplay();
    expect(replayAfterRedelivery.body).toEqual(firstReplay.body);

    const foreignTenantReplay = await request(app.getHttpServer())
      .get(`/realtime/events?channel=${encodeURIComponent(channel)}`)
      .set('x-tenant-id', foreignTenant)
      .set('x-workspace-id', workspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(foreignTenantReplay.body).toEqual({
      events: [],
      resyncRequired: false,
    });

    const foreignWorkspaceReplay = await request(app.getHttpServer())
      .get(`/realtime/events?channel=${encodeURIComponent(channel)}`)
      .set('x-tenant-id', tenant)
      .set('x-workspace-id', foreignWorkspace)
      .set('x-workspace-role', 'viewer')
      .expect(200);
    expect(foreignWorkspaceReplay.body).toEqual({
      events: [],
      resyncRequired: false,
    });
  });
});
