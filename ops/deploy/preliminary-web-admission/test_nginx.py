"""Real disposable nginx behavior; run only inside an isolated TEST net namespace."""
import base64
import http.client
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

from admission import ADMIN, PATHS, PUBLIC, append_basic, transform
from install import new_basic_line
from install import digest
from bootstrap import BASIC_SOURCE, BASIC_ACTIVE, retarget
from test_install import bootstrap_fixture
from test_admission import FIXTURE


@unittest.skipUnless(os.environ.get('PRELIMINARY_TEST_NGINX'), 'explicit isolated nginx fixture required')
class NginxTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import crypt  # Ubuntu TEST Python 3.12 only; not an application dependency.
        # Refuse accidental execution in the host network namespace.
        if os.readlink('/proc/self/ns/net') == os.readlink('/proc/1/ns/net'):
            raise RuntimeError('isolated-test-network-required')
        cls.temp = tempfile.TemporaryDirectory(prefix='TEST-preliminary-nginx-')
        cls.root = Path(cls.temp.name)
        cls.process = None
        cls.addClassCleanup(cls.cleanup_fixture)
        password = 'synthetic-admission-test-only'
        hashed = crypt.crypt(password, crypt.mksalt(crypt.METHOD_SHA512))
        original_users = ('existing_test:' + hashed + '\n').encode()
        candidate_users = append_basic(original_users, 'new_test_user', new_basic_line('new_test_user', password.encode()))
        (cls.root / 'source.htpasswd').write_bytes(original_users)
        cls.auth = 'Basic ' + base64.b64encode(('new_test_user:' + password).encode()).decode()
        cls.existing_auth = 'Basic ' + base64.b64encode(('existing_test:' + password).encode()).decode()
        body = transform(FIXTURE).replace(b'/fixture/users', str(cls.root / 'users').encode())
        temp_paths = ''.join(f'{kind}_temp_path {cls.root}/{kind};\n'
                             for kind in ('client_body', 'proxy', 'fastcgi', 'scgi', 'uwsgi'))
        config = (f'pid {cls.root}/nginx.pid;\nerror_log {cls.root}/error.log;\n'
                  'events {}\nhttp { access_log off;\n' + temp_paths).encode() + body + b'\n}\n'
        (cls.root / 'nginx.conf').write_bytes(config)
        original_bootstrap = bootstrap_fixture(digest(original_users))
        cls.bootstrap(original_bootstrap)
        cls.start_nginx()
        if cls.request('GET', '/auth/session', auth='existing')[0] != 200 or cls.request('GET', '/auth/session')[0] != 401:
            raise RuntimeError('synthetic-original-basic-admission-invalid')
        (cls.root / 'source.htpasswd').write_bytes(candidate_users)
        # Updating only the source must fail the retained guard before the copy.
        if cls.bootstrap(original_bootstrap, check=False).returncode == 0:
            raise RuntimeError('synthetic-bootstrap-digest-guard-weakened')
        if (cls.root / 'users').read_bytes() != original_users:
            raise RuntimeError('synthetic-failed-bootstrap-modified-active-users')
        candidate_bootstrap = retarget(original_bootstrap, digest(original_users), digest(candidate_users), digest(FIXTURE), digest(body))
        # Two real process lifetimes prove the added credential survives startup.
        for _ in range(2):
            cls.stop_nginx()
            cls.bootstrap(candidate_bootstrap)
            cls.start_nginx()
            if cls.request('GET', '/auth/session')[0] != 200 or cls.request('GET', '/auth/session', auth='existing')[0] != 200:
                raise RuntimeError('synthetic-basic-did-not-survive-restart')

    @classmethod
    def bootstrap(cls, source, check=True):
        # Only fixture paths change: the real digest guard/install logic is intact.
        source = source.replace(BASIC_SOURCE.encode(), str(cls.root / 'source.htpasswd').encode())
        source = source.replace(BASIC_ACTIVE.encode(), str(cls.root / 'users').encode())
        result = subprocess.run(['/bin/sh'], input=source, capture_output=True)
        if check and result.returncode:
            raise RuntimeError('synthetic-bootstrap-failed')
        return result

    @classmethod
    def start_nginx(cls):
        validation = subprocess.run([os.environ['PRELIMINARY_TEST_NGINX'], '-p', str(cls.root),
                                     '-c', str(cls.root / 'nginx.conf'), '-t'], capture_output=True, text=True)
        if validation.returncode:
            raise RuntimeError('synthetic-nginx-validation: ' + validation.stderr)
        cls.process = subprocess.Popen([os.environ['PRELIMINARY_TEST_NGINX'], '-p', str(cls.root),
                                        '-c', str(cls.root / 'nginx.conf'), '-g', 'daemon off; master_process off;'],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if cls.process.poll() is not None:
                raise RuntimeError('fixture-nginx-start-failed: ' + (cls.root / 'error.log').read_text())
            try:
                cls.request('GET', '/', PUBLIC, auth=None)
                return
            except OSError:
                time.sleep(.05)
        raise RuntimeError('fixture-nginx-start-timeout')

    @classmethod
    def stop_nginx(cls):
        if cls.process is not None and cls.process.poll() is None:
            cls.process.terminate()
            cls.process.wait(timeout=10)

    @classmethod
    def cleanup_fixture(cls):
        cls.stop_nginx()
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, host=ADMIN, auth='new', origin='same', content_type='application/json'):
        # Host header here routes the two synthetic virtual hosts inside lo-only TEST.
        # No production origin, DNS override or production authorization is contacted.
        headers = {'Host': host}
        if auth:
            headers['Authorization'] = cls.existing_auth if auth == 'existing' else cls.auth
        if origin:
            headers['Origin'] = 'https://' + ADMIN if origin == 'same' else origin
        if content_type:
            headers['Content-Type'] = content_type
        connection = http.client.HTTPConnection('127.0.0.1', 8080, timeout=3)
        connection.request(method, path, body=b'{}' if method == 'POST' else None, headers=headers)
        response = connection.getresponse()
        status, data = response.status, response.read()
        connection.close()
        return status, data

    def test_existing_and_new_basic_users_still_authenticate(self):
        for auth in ('existing', 'new'):
            self.assertEqual(self.request('GET', '/auth/session', auth=auth)[0], 200)
        self.assertEqual(self.request('GET', '/auth/session', auth=None)[0], 401)

    def test_all_publication_paths_forward_server_owned_auth(self):
        paths = (*PATHS, '/preliminary-publications/00000000-0000-4000-8000-000000000001/withdraw')
        for path in paths:
            with self.subTest(path=path):
                status, body = self.request('POST', path)
                self.assertEqual(status, 200)
                self.assertEqual(body, ('POST:' + path + ':Bearer synthetic-fixture-only').encode())
                self.assertEqual(self.request('POST', path, auth=None)[0], 401)

    def test_public_and_unrelated_writes_stay_closed(self):
        for path in (*PATHS, '/anything', '/api/preliminary-publication-requests'):
            self.assertEqual(self.request('POST', path, host=PUBLIC)[0], 405)
        for method, path in (('POST', '/anything'), ('POST', '/api/preliminary-publication-requests'),
                             ('PUT', PATHS[0]), ('DELETE', PATHS[0]), ('PATCH', PATHS[0])):
            self.assertEqual(self.request(method, path)[0], 405)

    def test_origin_and_json_are_both_required(self):
        for origin in (None, 'null', 'https://foreign.invalid', 'http://' + ADMIN,
                       'https://' + ADMIN + '.foreign.invalid'):
            self.assertEqual(self.request('POST', PATHS[0], origin=origin)[0], 405)
        for content_type in (None, 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonp'):
            self.assertEqual(self.request('POST', PATHS[0], content_type=content_type)[0], 405)
        self.assertEqual(self.request('POST', PATHS[0], content_type='application/json; charset=utf-8')[0], 200)


if __name__ == '__main__':
    unittest.main()
