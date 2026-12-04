"""Refuse accidental production configuration in the finite image TEST."""
import json
import os
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from image_test_profile import TEST_POSTGRES_PASSWORD, worker_environment, validate_worker_environment


class WorkerImageTestProfile(unittest.TestCase):
    def test_profile_does_not_inherit_operator_credentials_or_endpoints(self):
        with patch.dict(os.environ, {'DATABASE_URL': 'postgresql://operator@example.invalid/live',
                                     'OPENROUTER_API_KEY': 'unexpected-operator-value',
                                     'HTTP_PROXY': 'http://proxy.example.invalid:8080'}):
            value = worker_environment()
        validate_worker_environment(value)
        database = urlsplit(value['DATABASE_URL'])
        self.assertEqual((database.hostname, database.username, database.path),
                         ('postgres', 'e2e_system', '/e2e'))
        self.assertEqual(database.password, TEST_POSTGRES_PASSWORD)
        self.assertNotIn('unexpected-operator-value', json.dumps(value))
        self.assertNotIn('HTTP_PROXY', value)
        value['DATABASE_URL'] = 'changed'
        validate_worker_environment(worker_environment())

    def test_primary_composition_keeps_required_loops_and_scoped_pause(self):
        value = worker_environment()
        scope, = json.loads(value['READER_VALUE_DISCOVERY_SCOPES'])
        self.assertEqual(value['INTELLIGENCE_READER_SUMMARY_JOB_LOOP_TENANT_ID'], scope['tenantId'])
        self.assertEqual(value['INTELLIGENCE_READER_SUMMARY_JOB_LOOP_WORKSPACE_ID'], scope['workspaceId'])
        self.assertEqual(value['READER_VALUE_MODE'], 'jev_primary_v3')
        self.assertEqual(value['READER_VALUE_SCORING_LOOP'], 'enabled')
        self.assertEqual(value['INTELLIGENCE_READER_SUMMARY_JOB_LOOP'], 'enabled')
        self.assertEqual(value['INTELLIGENCE_SUMMARY_EXECUTION_PAUSED'], 'true')

    def test_modified_authority_and_generation_settings_are_refused(self):
        changes = (
            ('DATABASE_URL', f'postgresql://postgres:{TEST_POSTGRES_PASSWORD}@postgres:5432/e2e'),
            ('DATABASE_URL', f'postgresql://e2e_system:{TEST_POSTGRES_PASSWORD}@example.invalid:5432/e2e'),
            ('OPENROUTER_API_KEY', 'unexpected-operator-value'),
            ('INTELLIGENCE_SUMMARY_EXECUTION_PAUSED', 'false'),
            ('INTELLIGENCE_PERIODIC_READER_SUMMARY_SCHEDULER', 'enabled'),
            ('READER_VALUE_DISCOVERY_SCOPES', '[]'),
            ('READER_VALUE_SCORING_LOOP', 'disabled'),
            ('POSTGRES_RUNTIME_POOL_MAX', '10'),
            ('AGENT_RUNTIME_GRPC_ADDRESS', 'agent.example.invalid:50051'),
            ('HTTP_PROXY', 'http://proxy.example.invalid:8080'),
        )
        for key, supplied in changes:
            with self.subTest(key=key):
                value = worker_environment()
                value[key] = supplied
                with self.assertRaisesRegex(ValueError, '^image-worker-test-environment$'):
                    validate_worker_environment(value)

    def test_missing_pause_and_non_object_inputs_are_refused(self):
        missing = worker_environment()
        del missing['INTELLIGENCE_SUMMARY_EXECUTION_PAUSED']
        for value in (missing, None, [], 'unexpected-operator-value'):
            with self.subTest(type=type(value).__name__):
                with self.assertRaisesRegex(ValueError, '^image-worker-test-environment$'):
                    validate_worker_environment(value)


if __name__ == '__main__':
    unittest.main()
