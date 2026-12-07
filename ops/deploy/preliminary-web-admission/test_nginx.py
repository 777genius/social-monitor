"""Real disposable nginx behavior; run only inside an isolated TEST net namespace."""
import base64
import http.client
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from admission import ADMIN, PATHS, PUBLIC, Refusal, append_basic, transform
from install import new_basic_line
from install import digest
from bootstrap import BASIC_SOURCE, BASIC_ACTIVE, retarget
from test_install import bootstrap_fixture
from test_admission import FIXTURE
import install
from readiness import observe_recreated


@unittest.skipUnless(os.environ.get('PRELIMINARY_TEST_NGINX'), 'explicit isolated nginx fixture required')
class NginxTests(unittest.TestCase):
    policy = staticmethod(transform)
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
        cls.original_users, cls.candidate_users = original_users, candidate_users
        (cls.root / 'source.htpasswd').write_bytes(original_users)
        cls.auth = 'Basic ' + base64.b64encode(('new_test_user:' + password).encode()).decode()
        cls.existing_auth = 'Basic ' + base64.b64encode(('existing_test:' + password).encode()).decode()
        (cls.root / 'static').mkdir()
        (cls.root / 'static' / 'index.html').write_text('synthetic-static-fallback')
        body = cls.policy(FIXTURE).replace(BASIC_ACTIVE.encode(), str(cls.root / 'users').encode())
        body = body.replace(b'/fixture/static', str(cls.root / 'static').encode())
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
        cls.candidate_bootstrap = candidate_bootstrap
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
        headers = {'Host': host, 'Accept': 'application/json'}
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

    def test_readonly_observer_waits_for_real_delayed_bootstrap_copy(self):
        active = self.root / 'users'
        active.write_bytes(self.original_users)
        script = self.candidate_bootstrap.replace(BASIC_SOURCE.encode(), str(self.root / 'source.htpasswd').encode())
        script = script.replace(BASIC_ACTIVE.encode(), str(active).encode())
        child = subprocess.Popen(['/bin/sh'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        child.stdin.write(b'sleep .4\n' + script)
        child.stdin.close(); child.stdin = None
        info = active.stat()
        metadata = f'regular file:{info.st_uid}:{info.st_gid}:{info.st_mode & 0o777:o}:{info.st_nlink}'
        manifest = {'container': 'synthetic-only', 'basic': {'sha256': digest(self.original_users)}, 'activeBasicStat': metadata}
        def runtime(*args, **kwargs):
            if self.process.poll() is not None:
                raise Refusal('frontend-not-running-terminal')
            return {'id': str(self.process.pid), 'pid': self.process.pid}
        def command(args, *, timeout, stage):
            if args[3] == 'nginx':
                result = subprocess.run([os.environ['PRELIMINARY_TEST_NGINX'], '-p', str(self.root),
                                         '-c', str(self.root / 'nginx.conf'), '-t'], capture_output=True, timeout=timeout)
                if result.returncode:
                    raise install.CommandFailure(stage, 'docker-exec-nginx-test', status=result.returncode)
                return result.stdout
            if args[3] == 'sha256sum':
                return (digest(active.read_bytes()) + '  ' + BASIC_ACTIVE + '\n').encode()
            return (metadata + '\n').encode()
        try:
            with patch.object(install, 'check_runtime', side_effect=runtime), patch.object(install, 'run', side_effect=command), \
                    patch.object(install.frontend, 'force_once') as force:
                _, evidence = observe_recreated(manifest, {'id': 'old-fixture'}, digest(self.candidate_users), timeout_seconds=3)
                force.assert_not_called()
            self.assertEqual(evidence['outcome'], 'ready')
            self.assertGreater(evidence['attempts'], 1)
            self.assertEqual(evidence['firstFailure']['reason'], 'active-basic-copy-still-original')
            self.assertEqual(child.wait(timeout=3), 0)
            self.assertEqual(active.read_bytes(), self.candidate_users)
            self.assertEqual(self.request('GET', '/auth/session')[0], 200)
        finally:
            if child.poll() is None:
                child.terminate()
            child.communicate(timeout=3)

    def test_all_publication_paths_forward_server_owned_auth(self):
        paths = (*PATHS, '/preliminary-publications/00000000-0000-4000-8000-000000000001/withdraw')
        for path in paths:
            with self.subTest(path=path):
                status, body = self.request('POST', path)
                self.assertEqual(status, 200)
                self.assertEqual(body, ('POST:' + path + ':Bearer synthetic-fixture-only').encode())
                self.assertEqual(self.request('POST', path, auth=None)[0], 401)

    def test_canonical_queries_and_both_uuid_hex_cases_remain_supported(self):
        paths = [*PATHS, '/preliminary-publications/ABCDEF12-3456-4ABC-8DEF-123456ABCDEF/withdraw']
        for path in paths:
            for suffix in ('', '?interestId=synthetic%2Fquery'):
                status, body = self.request('POST', path + suffix)
                self.assertEqual(status, 200)
                self.assertEqual(body, ('POST:' + path + suffix + ':Bearer synthetic-fixture-only').encode())

    def test_noncanonical_raw_paths_and_malformed_withdrawal_ids_are_refused(self):
        for path in ('/preliminary-summary-%70reviews', '/x/../preliminary-summary-previews', '//preliminary-summary-previews'):
            self.assertEqual(self.request('POST', path)[0], 405)
        ids = ('-' * 36, '0' * 36, '00000000-0000-0000-8000-000000000001', '00000000-0000-4000-7000-000000000001')
        for publication in ids:
            self.assertEqual(self.request('POST', '/preliminary-publications/' + publication + '/withdraw')[0], 405)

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


class HnNginxTests(NginxTests):
    @staticmethod
    def policy(original):
        from hn_audit_admission import nginx
        return nginx(transform(original))

    def test_hn_post_forwards_existing_server_bearer_and_aliases_stay_closed(self):
        from hn_audit_admission import PATH
        self.assertEqual(self.request('POST', PATH), (200, ('POST:' + PATH + ':Bearer synthetic-fixture-only').encode()))
        self.assertEqual(self.request('POST', PATH, auth='existing')[0], 200)
        self.assertEqual(self.request('POST', PATH, auth=None)[0], 401)
        self.assertEqual(self.request('POST', PATH, host=PUBLIC)[0], 405)
        for method, path in (('POST', '/api' + PATH), ('POST', PATH + '/'), ('POST', PATH + '?x=1'),
          ('POST', '/reader-posts/%68n-cohort-audit'), ('POST', '/x/..' + PATH), ('POST', '/' + PATH),
          ('PUT', PATH), ('DELETE', PATH), ('PATCH', PATH)):
            self.assertEqual(self.request(method, path)[0], 405)
        for origin in (None, 'null', 'https://foreign.invalid'):
            self.assertEqual(self.request('POST', PATH, origin=origin)[0], 405)
        for content_type in (None, 'text/plain', 'application/jsonp'):
            self.assertEqual(self.request('POST', PATH, content_type=content_type)[0], 405)
        self.assertEqual(self.request('POST', PATH, content_type='application/json; charset=utf-8')[0], 200)


class LegacyHnNginxTests(HnNginxTests):
    # Historical normalized publication routes intentionally accept these paths.
    # Current-profile strict checks stay active in the original two test classes.
    test_noncanonical_raw_paths_and_malformed_withdrawal_ids_are_refused = None

    @staticmethod
    def policy(original):
        from hn_audit_admission import nginx
        from test_hn_legacy_fixtures import NGINX
        return nginx(NGINX)

    def test_legacy_publication_normalization_queries_and_broad_withdrawal_are_unchanged(self):
        for path in ('/preliminary-summary-%70reviews', '/x/../preliminary-summary-previews', '//preliminary-summary-previews'):
            self.assertEqual(self.request('POST', path)[0], 200)
        for publication in ('-' * 36, '0' * 36, '00000000-0000-0000-8000-000000000001'):
            path = '/preliminary-publications/' + publication + '/withdraw?retained=yes'
            self.assertEqual(self.request('POST', path), (200, ('POST:' + path + ':Bearer synthetic-fixture-only').encode()))
        self.assertEqual(self.request('POST', '/preliminary-publications/invalid/withdraw')[0], 405)


class SharedHnNginxTests(HnNginxTests):
    @staticmethod
    def policy(original):
        from hn_audit_admission import nginx
        from test_hn_shared_host import shared_preimage
        return nginx(shared_preimage(transform(original)))

    def test_shared_alias_and_unknown_default_host_cannot_use_hn_with_valid_origin_and_basic(self):
        from hn_audit_admission import PATH
        from test_hn_shared_host import ALIAS
        self.assertEqual(self.request('POST', PATH)[0], 200)
        self.assertEqual(self.request('POST', PATH, host=ADMIN + ':8080')[0], 200)
        for host in (ALIAS, 'unknown.invalid', ADMIN + '.evil.invalid', '127.0.0.1'):
            self.assertEqual(self.request('GET', '/auth/session', host=host)[0], 200)
            self.assertEqual(self.request('POST', PATHS[0], host=host)[0], 200)
            self.assertEqual(self.request('POST', PATH, host=host)[0], 405)
        self.assertEqual(self.request('POST', PATH, host=PUBLIC)[0], 405)


class SharedLegacyHnNginxTests(LegacyHnNginxTests):
    @staticmethod
    def policy(original):
        from hn_audit_admission import nginx
        from test_hn_legacy_fixtures import NGINX
        from test_hn_shared_host import shared_preimage
        return nginx(shared_preimage(NGINX))

    test_shared_alias_and_unknown_default_host_cannot_use_hn_with_valid_origin_and_basic = (
      SharedHnNginxTests.test_shared_alias_and_unknown_default_host_cannot_use_hn_with_valid_origin_and_basic)


if __name__ == '__main__':
    unittest.main()
