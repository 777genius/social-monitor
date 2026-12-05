"""Actual nginx public-reader request mapping in an isolated synthetic namespace."""
import http.client
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from public_reader_admission import transform
from test_public_reader import FIXTURE


@unittest.skipUnless(os.environ.get('PRELIMINARY_TEST_NGINX'), 'explicit isolated nginx fixture required')
class PublicReaderRuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.readlink('/proc/self/ns/net') == os.readlink('/proc/1/ns/net'):
            raise RuntimeError('isolated-test-network-required')
        cls.temp = tempfile.TemporaryDirectory(prefix='TEST-preliminary-reader-')
        cls.root = Path(cls.temp.name);cls.process = None
        cls.addClassCleanup(cls.cleanup)
        paths = ''.join(f'{kind}_temp_path {cls.root}/{kind};\n' for kind in ('client_body', 'proxy', 'fastcgi', 'scgi', 'uwsgi'))
        config = (f'pid {cls.root}/nginx.pid;\nerror_log {cls.root}/error.log;\nevents {{}}\nhttp {{ access_log off;\n' + paths).encode()
        (cls.root / 'nginx.conf').write_bytes(config + transform(FIXTURE) + b'\n}\n')
        args = [os.environ['PRELIMINARY_TEST_NGINX'], '-p', str(cls.root), '-c', str(cls.root / 'nginx.conf')]
        validated = subprocess.run(args + ['-t'], capture_output=True)
        if validated.returncode:raise RuntimeError('synthetic-reader-nginx-validation-failed')
        cls.process = subprocess.Popen(args + ['-g', 'daemon off; master_process off;'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if cls.process.poll() is not None:raise RuntimeError('synthetic-reader-nginx-start-failed')
            try:cls.request('GET', '/reader-summaries');return
            except OSError:time.sleep(.03)
        raise RuntimeError('synthetic-reader-nginx-start-timeout')

    @classmethod
    def cleanup(cls):
        if cls.process is not None and cls.process.poll() is None:cls.process.terminate();cls.process.wait(timeout=5)
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, host='social-monitor.app'):
        connection = http.client.HTTPConnection('127.0.0.1', 8084, timeout=3)
        connection.request(method, path, headers={'Host': host, 'x-tenant-id': 'synthetic-tenant',
                                                 'x-workspace-id': 'synthetic-workspace'})
        response = connection.getresponse();status, body, cache = response.status, response.read(), response.getheader('Cache-Control')
        connection.close();return status, body, cache

    def test_two_get_routes_preserve_query_public_identity_scope_and_cache(self):
        paths = ['/preliminary-publication-days?localDay=2026-11-26&timezone=Europe%2FKyiv&interestId=synthetic-interest',
                 '/preliminary-publications/00000000-0000-4000-8000-000000000001?interestId=synthetic-interest']
        for path in paths:
            status, body, cache = self.request('GET', path)
            self.assertEqual(status, 200)
            self.assertEqual(body, ('GET|' + path + '|Bearer synthetic-public-reader|synthetic-tenant|synthetic-workspace|https').encode())
            self.assertEqual(cache, 'no-store')

    def test_new_routes_never_admit_post_head_options_or_api_aliases(self):
        for path in ('/preliminary-publication-days', '/preliminary-publications/00000000-0000-4000-8000-000000000001'):
            for method in ('POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'):
                self.assertEqual(self.request(method, path)[0], 405)
        self.assertEqual(self.request('GET', '/api/preliminary-publication-days')[0], 404)
        for path in ('/preliminary-publications/invalid',
                     '/preliminary-publications/00000000-0000-4000-8000-00000000000A',
                     '/preliminary-publications/00000000-0000-0000-8000-000000000001',
                     '/preliminary-publications/00000000-0000-4000-7000-000000000001'):
            self.assertEqual(self.request('GET', path)[1], b'synthetic-static-fallback')

    def test_existing_reader_and_admin_behavior_is_unchanged(self):
        self.assertIn(b'Bearer synthetic-public-reader', self.request('GET', '/reader-summaries?existing=yes')[1])
        self.assertEqual(self.request('GET', '/', host='admin.social-monitor.app')[1], b'synthetic-admin-unchanged')
