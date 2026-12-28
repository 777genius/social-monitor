import { assertRuntimeProfileAllowsMode } from "@social-monitor/platform-config";
import {
  parseRabbitMqDeadLetterExchange,
  parseRabbitMqDeliveryLimit,
  parseRabbitMqQueueType,
  type RabbitMqQueueType,
} from "@social-monitor/platform-queue/adapters/rabbitmq";
import type {
  ConversationProjectionPort,
  FeedProjectionPort,
  ScanAttemptRepositoryPort,
  ScanCursorRepositoryPort,
  ScanExecutionReporterPort,
  ScanFailureQueuePort,
  ScanRetryQueuePort,
  ScanLeasePort,
  SourceCandidateMemoryPort,
  SourceEngagementProjectionPort,
  SourceItemMetadataProjectionPort,
  SourceItemRepositoryPort,
  SourceObservationInboxPort,
  GitHubRepositoryTrendHistoryRepositoryPort,
} from "@social-monitor/ingestion/ports";

export type IngestionScanReporterMode = "noop" | "monitoring";
export type IngestionScanQueueReaderMode = "in-memory" | "rabbitmq";
export type IngestionScanSchedulerLoopOptions = {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly limit: number;
  readonly runOnStart: boolean;
  readonly tenantId?: string;
  readonly workspaceId?: string;
};
export type IngestionScanQueueDrainLoopOptions = {
  readonly concurrency?: number;
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly limit: number;
  readonly runOnStart: boolean;
};
export type IngestionWorkerPersistenceMode = "in-memory" | "prisma";
export type IngestionRabbitMqScanQueueReaderOptions = {
  readonly queue: string;
  readonly deadLetterExchange?: string;
  readonly queueType: RabbitMqQueueType;
  readonly deliveryLimit: number;
};

export const INGESTION_WORKER_PERSISTENCE_MODE = Symbol(
  "INGESTION_WORKER_PERSISTENCE_MODE",
);
export const INGESTION_WORKER_PRISMA_CLIENT = Symbol(
  "INGESTION_WORKER_PRISMA_CLIENT",
);
export const INGESTION_SCAN_REPORTER_MODE = Symbol(
  "INGESTION_SCAN_REPORTER_MODE",
);
export const INGESTION_SCAN_QUEUE_READER_MODE = Symbol(
  "INGESTION_SCAN_QUEUE_READER_MODE",
);
export const INGESTION_RABBITMQ_SCAN_QUEUE_READER_OPTIONS = Symbol(
  "INGESTION_RABBITMQ_SCAN_QUEUE_READER_OPTIONS",
);
export const INGESTION_SCAN_SCHEDULER_LOOP_OPTIONS = Symbol(
  "INGESTION_SCAN_SCHEDULER_LOOP_OPTIONS",
);
export const INGESTION_SCAN_QUEUE_DRAIN_LOOP_OPTIONS = Symbol(
  "INGESTION_SCAN_QUEUE_DRAIN_LOOP_OPTIONS",
);
export const INGESTION_SCAN_EXECUTION_REPORTER = Symbol(
  "INGESTION_SCAN_EXECUTION_REPORTER",
);
export const INGESTION_SOURCE_CANDIDATE_MEMORY = Symbol(
  "INGESTION_SOURCE_CANDIDATE_MEMORY",
);
export const INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX = Symbol(
  "INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX",
);
export const INGESTION_SOURCE_ITEM_REPOSITORY = Symbol(
  "INGESTION_SOURCE_ITEM_REPOSITORY",
);
export const INGESTION_SOURCE_ENGAGEMENT_PROJECTION = Symbol(
  "INGESTION_SOURCE_ENGAGEMENT_PROJECTION",
);
export const INGESTION_SOURCE_ITEM_METADATA_PROJECTION = Symbol(
  "INGESTION_SOURCE_ITEM_METADATA_PROJECTION",
);
export const INGESTION_GITHUB_REPOSITORY_TREND_HISTORY_REPOSITORY = Symbol(
  "INGESTION_GITHUB_REPOSITORY_TREND_HISTORY_REPOSITORY",
);
export const INGESTION_SCAN_ATTEMPT_REPOSITORY = Symbol(
  "INGESTION_SCAN_ATTEMPT_REPOSITORY",
);
export const INGESTION_SCAN_CURSOR_REPOSITORY = Symbol(
  "INGESTION_SCAN_CURSOR_REPOSITORY",
);
export const INGESTION_FEED_PROJECTION = Symbol("INGESTION_FEED_PROJECTION");
export const INGESTION_CONVERSATION_PROJECTION = Symbol(
  "INGESTION_CONVERSATION_PROJECTION",
);
export const INGESTION_SCAN_FAILURE_QUEUE = Symbol(
  "INGESTION_SCAN_FAILURE_QUEUE",
);
export const INGESTION_SCAN_LEASE = Symbol("INGESTION_SCAN_LEASE");

export type IngestionWorkerProviderTokenMap = {
  readonly [INGESTION_WORKER_PERSISTENCE_MODE]: IngestionWorkerPersistenceMode;
  readonly [INGESTION_WORKER_PRISMA_CLIENT]: unknown;
  readonly [INGESTION_SCAN_REPORTER_MODE]: IngestionScanReporterMode;
  readonly [INGESTION_SCAN_QUEUE_READER_MODE]: IngestionScanQueueReaderMode;
  readonly [INGESTION_RABBITMQ_SCAN_QUEUE_READER_OPTIONS]: IngestionRabbitMqScanQueueReaderOptions;
  readonly [INGESTION_SCAN_SCHEDULER_LOOP_OPTIONS]: IngestionScanSchedulerLoopOptions;
  readonly [INGESTION_SCAN_QUEUE_DRAIN_LOOP_OPTIONS]: IngestionScanQueueDrainLoopOptions;
  readonly [INGESTION_SCAN_EXECUTION_REPORTER]: ScanExecutionReporterPort;
  readonly [INGESTION_SOURCE_CANDIDATE_MEMORY]: SourceCandidateMemoryPort;
  readonly [INGESTION_SOURCE_ITEM_REPOSITORY]: SourceItemRepositoryPort;
  readonly [INGESTION_EXPERIMENTAL_SOURCE_OBSERVATION_INBOX]: SourceObservationInboxPort | null;
  readonly [INGESTION_SOURCE_ENGAGEMENT_PROJECTION]: SourceEngagementProjectionPort;
  readonly [INGESTION_SOURCE_ITEM_METADATA_PROJECTION]: SourceItemMetadataProjectionPort;
  readonly [INGESTION_GITHUB_REPOSITORY_TREND_HISTORY_REPOSITORY]: GitHubRepositoryTrendHistoryRepositoryPort;
  readonly [INGESTION_SCAN_ATTEMPT_REPOSITORY]: ScanAttemptRepositoryPort;
  readonly [INGESTION_SCAN_CURSOR_REPOSITORY]: ScanCursorRepositoryPort;
  readonly [INGESTION_FEED_PROJECTION]: FeedProjectionPort;
  readonly [INGESTION_CONVERSATION_PROJECTION]: ConversationProjectionPort;
  readonly [INGESTION_SCAN_FAILURE_QUEUE]: ScanFailureQueuePort &
    ScanRetryQueuePort;
  readonly [INGESTION_SCAN_LEASE]: ScanLeasePort;
};

export const resolveIngestionWorkerPersistenceMode = (
  env: NodeJS.ProcessEnv,
): IngestionWorkerPersistenceMode => {
  const value = env.INGESTION_WORKER_PERSISTENCE ?? "in-memory";

  if (value === "in-memory") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_WORKER_PERSISTENCE",
      selectedMode: value,
      durableModes: ["prisma"],
    });

    return "in-memory";
  }

  if (value === "prisma") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_WORKER_PERSISTENCE",
      selectedMode: value,
      durableModes: ["prisma"],
    });

    if ((env.DATABASE_URL ?? "").trim().length === 0) {
      throw new Error(
        "INGESTION_WORKER_PERSISTENCE=prisma requires DATABASE_URL",
      );
    }

    return "prisma";
  }

  throw new Error(
    'INGESTION_WORKER_PERSISTENCE must be "in-memory" or "prisma"',
  );
};

export const resolveIngestionScanReporterMode = (
  env: NodeJS.ProcessEnv,
): IngestionScanReporterMode => {
  const value = env.INGESTION_SCAN_REPORTER ?? "noop";

  if (value === "noop") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_SCAN_REPORTER",
      selectedMode: value,
      durableModes: ["monitoring"],
    });

    return "noop";
  }

  if (value === "monitoring") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_SCAN_REPORTER",
      selectedMode: value,
      durableModes: ["monitoring"],
    });

    if (env.MONITORING_PERSISTENCE !== "prisma") {
      throw new Error(
        "INGESTION_SCAN_REPORTER=monitoring requires MONITORING_PERSISTENCE=prisma",
      );
    }

    return "monitoring";
  }

  throw new Error('INGESTION_SCAN_REPORTER must be "noop" or "monitoring"');
};

export const resolveIngestionScanQueueReaderMode = (
  env: NodeJS.ProcessEnv,
): IngestionScanQueueReaderMode => {
  const value = env.INGESTION_SCAN_QUEUE_READER ?? "in-memory";

  if (value === "in-memory") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_SCAN_QUEUE_READER",
      selectedMode: value,
      durableModes: ["rabbitmq"],
    });

    return "in-memory";
  }

  if (value === "rabbitmq") {
    assertRuntimeProfileAllowsMode({
      env,
      settingName: "INGESTION_SCAN_QUEUE_READER",
      selectedMode: value,
      durableModes: ["rabbitmq"],
    });

    if ((env.RABBITMQ_URL ?? "").trim().length === 0) {
      throw new Error(
        "INGESTION_SCAN_QUEUE_READER=rabbitmq requires RABBITMQ_URL",
      );
    }

    return "rabbitmq";
  }

  throw new Error(
    'INGESTION_SCAN_QUEUE_READER must be "in-memory" or "rabbitmq"',
  );
};

export const resolveIngestionRabbitMqScanQueueReaderOptions = (
  env: NodeJS.ProcessEnv,
): IngestionRabbitMqScanQueueReaderOptions => ({
  queue: nonEmptyOrFallback(env.RABBITMQ_SCAN_QUEUE, "jobs.freshness.scan"),
  deadLetterExchange: parseRabbitMqDeadLetterExchange(
    env.RABBITMQ_DEAD_LETTER_EXCHANGE,
    {
      runtimeProfile: env.SOCIAL_MONITOR_RUNTIME_PROFILE,
      settingName: "INGESTION_SCAN_QUEUE_READER=rabbitmq",
    },
  ),
  queueType: parseRabbitMqQueueType(env.RABBITMQ_QUEUE_TYPE),
  deliveryLimit: parseRabbitMqDeliveryLimit(env.RABBITMQ_QUEUE_DELIVERY_LIMIT),
});

export const resolveIngestionScanSchedulerLoopOptions = (
  env: NodeJS.ProcessEnv,
): IngestionScanSchedulerLoopOptions => {
  const loopMode =
    env.INGESTION_SCAN_SCHEDULER_LOOP ??
    (env.NODE_ENV === "test" ? "disabled" : "enabled");

  if (loopMode !== "enabled" && loopMode !== "disabled") {
    throw new Error(
      'INGESTION_SCAN_SCHEDULER_LOOP must be "enabled" or "disabled"',
    );
  }

  const tenant = emptyToUndefined(env.INGESTION_SCAN_SCHEDULER_TENANT_ID);
  const workspace = emptyToUndefined(env.INGESTION_SCAN_SCHEDULER_WORKSPACE_ID);

  if ((tenant === undefined) !== (workspace === undefined)) {
    throw new Error(
      "INGESTION_SCAN_SCHEDULER_TENANT_ID and INGESTION_SCAN_SCHEDULER_WORKSPACE_ID must be set together",
    );
  }

  return {
    enabled: loopMode === "enabled",
    intervalMs: parseBoundedInteger(
      env.INGESTION_SCAN_SCHEDULER_INTERVAL_MS,
      60_000,
      1_000,
      3_600_000,
    ),
    limit: parseBoundedInteger(env.INGESTION_SCAN_SCHEDULER_LIMIT, 50, 1, 100),
    runOnStart: parseBoolean(env.INGESTION_SCAN_SCHEDULER_RUN_ON_START, true),
    tenantId: tenant,
    workspaceId: workspace,
  };
};

export const resolveIngestionScanQueueDrainLoopOptions = (
  env: NodeJS.ProcessEnv,
): IngestionScanQueueDrainLoopOptions => {
  const loopMode =
    env.INGESTION_SCAN_QUEUE_DRAIN_LOOP ??
    (env.NODE_ENV === "test" ? "disabled" : "enabled");

  if (loopMode !== "enabled" && loopMode !== "disabled") {
    throw new Error(
      'INGESTION_SCAN_QUEUE_DRAIN_LOOP must be "enabled" or "disabled"',
    );
  }

  return {
    enabled: loopMode === "enabled",
    intervalMs: parseBoundedInteger(
      env.INGESTION_SCAN_QUEUE_DRAIN_INTERVAL_MS,
      5_000,
      500,
      3_600_000,
    ),
    limit: parseBoundedInteger(
      env.INGESTION_SCAN_QUEUE_DRAIN_LIMIT,
      20,
      1,
      100,
    ),
    concurrency: parseBoundedInteger(env.INGESTION_SCAN_QUEUE_DRAIN_CONCURRENCY, 1, 1, 4),
    runOnStart: parseBoolean(env.INGESTION_SCAN_QUEUE_DRAIN_RUN_ON_START, true),
  };
};

const emptyToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();

  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

const nonEmptyOrFallback = (
  value: string | undefined,
  fallback: string,
): string => {
  const trimmed = value?.trim();

  return trimmed === undefined || trimmed.length === 0 ? fallback : trimmed;
};

const parseBoolean = (
  value: string | undefined,
  fallback: boolean,
): boolean => {
  if (value === undefined) {
    return fallback;
  }

  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  throw new Error('Boolean environment values must be "true" or "false"');
};

const parseBoundedInteger = (
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `Expected integer environment value between ${min} and ${max}`,
    );
  }

  return parsed;
};
