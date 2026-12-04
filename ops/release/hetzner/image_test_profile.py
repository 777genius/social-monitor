"""Closed, synthetic composition for the paused actual-image worker TEST.

This is not a production configuration or model-provider readiness proof. The
caller must own an internal Docker network and an empty-work disposable database.
No setting is copied from the operator environment or a production env file.
"""
import json
from typing import Final

TEST_POSTGRES_PASSWORD: Final[str] = 'synthetic-e2e-only'


def worker_environment():
    """Use the image's normal intelligence entrypoint and durable TEST roles."""
    scope = {
        'tenantId': 'a8310000-0000-4000-8000-000000000001',
        'workspaceId': 'a8310000-0000-4000-8000-000000000002',
        'interestId': 'a8310000-0000-4000-8000-000000000003',
    }
    return {
        'NODE_ENV': 'test', 'SERVICE': 'intelligence',
        'SOCIAL_MONITOR_RUNTIME_PROFILE': 'deterministic-test',
        'COLLECTOR_RUNTIME_PROFILE': 'in-memory',
        'DATABASE_URL': f'postgresql://e2e_system:{TEST_POSTGRES_PASSWORD}@postgres:5432/e2e',
        'REDIS_URL': 'redis://redis:6379/0',
        'SOCIAL_MONITOR_METRICS_MODE': 'in-memory',
        'POSTGRES_RUNTIME_PROCESS': 'intelligence-worker',
        'POSTGRES_RUNTIME_POOL_MIN': '0', 'POSTGRES_RUNTIME_POOL_MAX': '2',
        'POSTGRES_RUNTIME_POOL_CONNECTION_TIMEOUT_MS': '5000',
        'POSTGRES_RUNTIME_POOL_IDLE_TIMEOUT_MS': '10000',
        'SOURCE_CREDENTIAL_SECRET_ENCRYPTION_KEY': 'A' * 43 + '=',
        'MONITORING_PERSISTENCE': 'prisma', 'RELEVANCE_PERSISTENCE': 'prisma',
        'SUMMARY_PERSISTENCE': 'prisma',
        'READER_VALUE_MODE': 'jev_primary_v3',
        'READER_VALUE_SCORING_LOOP': 'enabled',
        'READER_VALUE_DISCOVERY_SCOPES': json.dumps([scope], separators=(',', ':')),
        'READER_VALUE_BACKFILL_FROM': '2026-12-04T00:00:00.000Z',
        'READER_VALUE_SCORING_PROVIDER': 'openrouter-systemone',
        'OPENROUTER_API_KEY': 'synthetic-e2e-only',
        'READER_VALUE_RETENTION_HOLD_WORKSPACE_IDS': '[]',
        'READER_VALUE_ERASE_REVOKED_SCOPES': 'true',
        'INTELLIGENCE_SUMMARY_EXECUTION_PAUSED': 'true',
        'INTELLIGENCE_READER_SUMMARY_JOB_LOOP': 'enabled',
        'INTELLIGENCE_READER_SUMMARY_JOB_LOOP_TENANT_ID': scope['tenantId'],
        'INTELLIGENCE_READER_SUMMARY_JOB_LOOP_WORKSPACE_ID': scope['workspaceId'],
        'INTELLIGENCE_SUMMARY_JOB_LOOP': 'disabled',
        'INTELLIGENCE_SUMMARY_QUEUE_DRAIN_LOOP': 'disabled',
        'INTELLIGENCE_READER_SUMMARY_QUEUE_DRAIN_LOOP': 'disabled',
        'INTELLIGENCE_AUTO_SUMMARY_SCHEDULER': 'disabled',
        'INTELLIGENCE_PERIODIC_READER_SUMMARY_SCHEDULER': 'disabled',
        'INTELLIGENCE_RELEVANCE_MEMORY_PROJECTION_LOOP': 'disabled',
        'INTELLIGENCE_SUMMARY_QUEUE_READER': 'in-memory',
        'SUMMARY_MODEL_PROVIDER': 'deterministic',
        'READER_SUMMARY_MODEL_PROVIDER': 'deterministic',
        'READER_SUMMARY_TOPIC_LABELER': 'deterministic',
        'SUMMARY_MEMORY_MODE': 'disabled',
        # Existing client sentinel; no model work is admitted in this TEST.
        'AGENT_RUNTIME_GRPC_ADDRESS': '127.0.0.1:0',
        'TRUSTED_WORKSPACE_ROLE_HEADER': 'disabled',
    }


def validate_worker_environment(value):
    """Reject changed or extra inputs without disclosing any supplied value."""
    if type(value) is not dict or value != worker_environment():
        raise ValueError('image-worker-test-environment')
