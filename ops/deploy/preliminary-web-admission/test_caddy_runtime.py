"""Real Caddy parser + loopback-only synthetic requests; never production."""
import base64
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest

from admission import PATHS
from caddy_admission import adapted, transform, verify_compiled_policy
from test_caddy_admission import FIXTURE


@unittest.skipUnless(os.environ.get('PRELIMINARY_TEST_CADDY'), 'explicit isolated Caddy fixture required')
class CaddyRuntimeTests(unittest.TestCase):
    policy = staticmethod(transform)
    expected_path = None
    initial_source = FIXTURE
    original_closed_path = PATHS[0]
    @classmethod
    def setUpClass(cls):
        if os.readlink('/proc/self/ns/net') == os.readlink('/proc/1/ns/net'):
            raise RuntimeError('isolated-test-network-required')
        cls.temp = tempfile.TemporaryDirectory(prefix='TEST-preliminary-caddy-')
        cls.root = Path(cls.temp.name)
        cls.process = None
        cls.server = None
        cls.addClassCleanup(cls.cleanup)
        cls.auth = 'Basic ' + base64.b64encode(b'synthetic-user:synthetic-caddy-password').decode()
        class Upstream(BaseHTTPRequestHandler):
            def handle_request(self):
                length = int(self.headers.get('Content-Length', '0'))
                if length:self.rfile.read(length)
                if self.headers.get('Authorization') != cls.auth:
                    self.send_response(401);self.end_headers();return
                self.send_response(200);self.end_headers()
                if self.command != 'HEAD':self.wfile.write(('synthetic-upstream:' + self.command + ':' + self.path).encode())
            do_GET = do_HEAD = do_OPTIONS = do_POST = handle_request
            def log_message(self, *args):pass
        cls.server = ThreadingHTTPServer(('127.0.0.1', 8083), Upstream)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.binary = os.environ['PRELIMINARY_TEST_CADDY']
        cls.start(cls.initial_source)
        if cls.request('POST', cls.original_closed_path)[0] != 405:
            raise RuntimeError('synthetic-original-edge-not-readonly')
        cls.stop()
        candidate = cls.policy(cls.initial_source)
        cls.config = cls.root / 'Caddyfile'
        cls.config.write_bytes(candidate)
        if cls.expected_path is None:verify_compiled_policy(adapted(cls.binary, cls.config))
        else:verify_compiled_policy(adapted(cls.binary, cls.config), cls.expected_path)
        result = subprocess.run([cls.binary, 'validate', '--config', str(cls.config), '--adapter', 'caddyfile'], capture_output=True, timeout=10)
        if result.returncode:raise RuntimeError('synthetic-caddy-validation-failed')
        cls.start(candidate)

    @classmethod
    def start(cls, source):
        cls.config = cls.root / 'Caddyfile'
        cls.config.write_bytes(source)
        env = {'PATH': '/usr/bin:/bin', 'HOME': str(cls.root), 'XDG_DATA_HOME': str(cls.root / 'data'),
               'XDG_CONFIG_HOME': str(cls.root / 'config')}
        cls.process = subprocess.Popen([cls.binary, 'run', '--config', str(cls.config), '--adapter', 'caddyfile'],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        for _ in range(100):
            if cls.process.poll() is not None:raise RuntimeError('synthetic-caddy-start-failed')
            try:
                cls.request('GET', '/')
                return
            except OSError:time.sleep(.03)
        raise RuntimeError('synthetic-caddy-start-timeout')

    @classmethod
    def stop(cls):
        if cls.process is not None and cls.process.poll() is None:
            cls.process.terminate();cls.process.wait(timeout=5)

    @classmethod
    def cleanup(cls):
        cls.stop()
        if cls.server is not None:cls.server.shutdown();cls.server.server_close()
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, host='admin.social-monitor.app', origin='https://admin.social-monitor.app',
                content_type='application/json', authenticated=True):
        headers = {'Host': host}
        if origin is not None:headers['Origin'] = origin
        if content_type is not None:headers['Content-Type'] = content_type
        if authenticated:headers['Authorization'] = cls.auth
        connection = http.client.HTTPConnection('127.0.0.1', 8082, timeout=3)
        connection.request(method, path, body=b'{}' if method == 'POST' else None, headers=headers)
        response = connection.getresponse();status, body = response.status, response.read();connection.close()
        return status, body

    def test_exact_five_posts_reach_upstream_and_basic_gate_is_preserved(self):
        for path in (*PATHS, '/preliminary-publications/00000000-0000-4000-8000-000000000001/withdraw'):
            status, body = self.request('POST', path)
            self.assertEqual(status, 200)
            self.assertEqual(body, ('synthetic-upstream:POST:' + path).encode())
            self.assertEqual(self.request('POST', path, authenticated=False)[0], 401)

    def test_withdrawal_grouped_hex_cases_and_queries(self):
        for publication in ('abcdef12-3456-4abc-8def-123456abcdef', 'ABCDEF12-3456-4ABC-8DEF-123456ABCDEF'):
            for query in ('', '?interestId=synthetic%2Fquery'):
                path = '/preliminary-publications/' + publication + '/withdraw' + query
                self.assertEqual(self.request('POST', path), (200, ('synthetic-upstream:POST:' + path).encode()))
        for publication in ('-' * 36, '0' * 36, '00000000-0000-0000-8000-000000000001', '00000000-0000-4000-7000-000000000001'):
            self.assertEqual(self.request('POST', '/preliminary-publications/' + publication + '/withdraw')[0], 405)

    def test_public_unknown_methods_alias_and_invalid_uuid_stay_closed(self):
        for path in (*PATHS, '/unknown'):
            self.assertEqual(self.request('POST', path, host='social-monitor.app')[0], 405)
        for method, path in (('POST', '/unknown'), ('POST', '/api/preliminary-summary-previews'),
                             ('POST', '/preliminary-publications/invalid/withdraw'), ('PUT', PATHS[0]),
                             ('PATCH', PATHS[0]), ('DELETE', PATHS[0])):
            self.assertEqual(self.request(method, path)[0], 405)

    def test_origin_and_json_guards_and_existing_reads(self):
        for origin in (None, 'null', 'https://foreign.invalid'):
            self.assertEqual(self.request('POST', PATHS[0], origin=origin)[0], 405)
        for content_type in (None, 'text/plain', 'application/jsonp'):
            self.assertEqual(self.request('POST', PATHS[0], content_type=content_type)[0], 405)
        self.assertEqual(self.request('POST', PATHS[0], content_type='application/json; charset=utf-8')[0], 200)
        for host in ('social-monitor.app', 'admin.social-monitor.app'):
            for method in ('GET', 'HEAD', 'OPTIONS'):
                self.assertEqual(self.request(method, '/existing-read', host=host)[0], 200)


class HnCaddyRuntimeTests(CaddyRuntimeTests):
    from hn_audit_admission import WRITE_PATH as expected_path

    @staticmethod
    def policy(original):
        from hn_audit_admission import caddy
        return caddy(transform(original))

    def test_hn_exact_private_post_and_closed_aliases(self):
        from hn_audit_admission import PATH
        self.assertEqual(self.request('POST', PATH), (200, ('synthetic-upstream:POST:' + PATH).encode()))
        self.assertEqual(self.request('POST', PATH, authenticated=False)[0], 401)
        self.assertEqual(self.request('POST', PATH, host='social-monitor.app')[0], 405)
        for method, path in (('POST', '/api' + PATH), ('POST', PATH + '/'), ('POST', PATH + '/extra'),
                             ('PUT', PATH), ('DELETE', PATH), ('PATCH', PATH)):
            self.assertEqual(self.request(method, path)[0], 405)
        for origin in (None, 'null', 'https://foreign.invalid'):
            self.assertEqual(self.request('POST', PATH, origin=origin)[0], 405)
        for content_type in (None, 'text/plain', 'application/jsonp'):
            self.assertEqual(self.request('POST', PATH, content_type=content_type)[0], 405)
        self.assertEqual(self.request('POST', PATH, content_type='application/json; charset=utf-8')[0], 200)


class LegacyHnCaddyRuntimeTests(HnCaddyRuntimeTests):
    from test_hn_legacy_fixtures import CADDY as initial_source
    from hn_audit_admission import LEGACY_WRITE_PATH as expected_path, PATH as original_closed_path
    # This new fixture preserves historical broad withdrawal behavior; the current
    # profile's strict-UUID test remains unchanged in both original test classes.
    test_withdrawal_grouped_hex_cases_and_queries = None

    @staticmethod
    def policy(original):
        from hn_audit_admission import caddy
        return caddy(original)

    def test_legacy_publication_queries_and_broad_withdrawal_are_unchanged(self):
        for publication in ('-' * 36, '0' * 36, 'ABCDEF12-3456-4ABC-8DEF-123456ABCDEF'):
            for query in ('', '?interestId=synthetic%2Fquery'):
                path = '/preliminary-publications/' + publication + '/withdraw' + query
                self.assertEqual(self.request('POST', path), (200, ('synthetic-upstream:POST:' + path).encode()))
        for path in PATHS:
            self.assertEqual(self.request('POST', path + '?retained=yes')[0], 200)
        self.assertEqual(self.request('POST', '/preliminary-publications/invalid/withdraw')[0], 405)
