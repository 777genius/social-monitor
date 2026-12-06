import json
import unittest
from admission import ADMIN, PATHS, PUBLIC, Refusal, server_span, transform
import caddy_admission as edge
import hn_audit_admission as hn
from test_admission import FIXTURE as NGINX
from test_caddy_admission import FIXTURE as CADDY

class HnAuditPolicyTests(unittest.TestCase):
    def test_nginx_preserves_every_existing_route_site_auth_and_guard(self):
        old = transform(NGINX)
        new = hn.nginx(old)
        addition = ('  "~^POST:' + hn.PATH + '$" 1;\n').encode()
        self.assertEqual(new.replace((hn.MARKER + '\n').encode(), b'', 1).replace(addition, b'', 1), old)
        for host in (ADMIN, PUBLIC):
            a, b = server_span(old.decode(), host)
            c, d = server_span(new.decode(), host)
            self.assertEqual(old.decode()[a:b], new.decode()[c:d])
        self.assertNotIn(hn.PATH, PATHS)

    def test_caddy_only_extends_exact_closed_existing_matcher(self):
        old = edge.transform(CADDY)
        new = hn.caddy(old)
        self.assertEqual(new.replace(('  ' + hn.MARKER + '\n').encode(), b'', 1).replace(hn.WRITE_PATH.encode(), edge.WRITE_PATH.encode(), 1), old)
        self.assertRegex(hn.PATH, hn.WRITE_PATH)
        for path in ('/api' + hn.PATH, hn.PATH + '/', hn.PATH + '/extra', '/unknown'):
            self.assertNotRegex(path, hn.WRITE_PATH)

    def test_first_admission_drift_replay_and_shared_host_refuse(self):
        for original, upgrade, legacy in ((NGINX, hn.nginx, transform), (CADDY, hn.caddy, edge.transform)):
            with self.assertRaises(Refusal):upgrade(original)
            old = legacy(original)
            with self.assertRaises(Refusal):upgrade(upgrade(old))
            for drift in (old.replace(b'application/json', b'text/plain'), old.replace(PATHS[0].encode(), b'/different'),
                          old.replace(b'not method GET HEAD OPTIONS', b'not method GET') if upgrade == hn.caddy else
                          old.replace(b'$preliminary_method_allowed = 0', b'$preliminary_method_allowed = 1')):
                with self.assertRaises(Refusal):upgrade(drift)
        shared = edge.transform(CADDY).replace(b'admin.social-monitor.app:8082', b'admin.social-monitor.app:8082 alias.invalid')
        with self.assertRaises(Refusal):hn.caddy(shared)

    def test_nginx_requires_exclusive_admin_server_name(self):
        old = transform(NGINX)
        name = f'server_name {ADMIN};'.encode()
        for shared in (f'server_name {ADMIN} alias.invalid;',
                       f'server_name {ADMIN} "alias.invalid";',
                       f'server_name {ADMIN};\n  server_name alias.invalid;'):
            with self.subTest(shared=shared), self.assertRaisesRegex(Refusal, 'hn-nginx-exclusive-admin'):
                hn.nginx(old.replace(name, shared.encode()))
        self.assertIn(hn.MARKER.encode(), hn.nginx(old.replace(name, name + b' # alias.invalid')))

    def test_old_compiled_policy_default_and_new_expected_regex_are_distinct(self):
        def model(pattern):
            return {'match': [{'host': [ADMIN]}], 'handle': [{'not': [
              {'method': ['GET', 'HEAD', 'OPTIONS']}, {'method': ['POST'],
               'path_regexp': {'pattern': pattern}, 'header': {'Origin': ['https://' + ADMIN]},
               'header_regexp': {'Content-Type': {'pattern': edge.JSON_HEADER}}}]}]}
        edge.verify_compiled_policy(model(edge.WRITE_PATH))
        edge.verify_compiled_policy(model(hn.WRITE_PATH), hn.WRITE_PATH)
        with self.assertRaises(Refusal):edge.verify_compiled_policy(model(hn.WRITE_PATH))
        with self.assertRaises(Refusal):edge.verify_compiled_policy(model(edge.WRITE_PATH), hn.WRITE_PATH)
        bad = model(hn.WRITE_PATH);bad['match'][0]['host'] = [PUBLIC]
        with self.assertRaises(Refusal):edge.verify_compiled_policy(bad, hn.WRITE_PATH)
