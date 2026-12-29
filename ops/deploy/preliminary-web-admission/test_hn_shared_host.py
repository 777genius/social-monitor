"""Shared literal vhosts admit HN only on normalized exact admin host."""
import re
import unittest
from admission import ADMIN, PUBLIC, Refusal, policy_maps, transform
import hn_audit_admission as hn
from test_admission import FIXTURE
from test_hn_legacy_fixtures import NGINX as LEGACY

ALIAS = 'alias.invalid'


def shared_preimage(original, names=ADMIN + ' ' + ALIAS):
    # Unknown Host reaches the same synthetic Basic/Bearer admin default-server.
    return original.replace(b'  listen 8080;\n  server_name admin.social-monitor.app;',
      ('  listen 8080 default_server;\n  server_name ' + names + ';').encode())


class HnSharedHostTests(unittest.TestCase):
    def profiles(self):
        return (LEGACY, transform(FIXTURE))

    def test_both_shared_profiles_keep_all_original_bytes_except_hn_maps_and_one_if(self):
        added_if = b'  if ($hn_cohort_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
        for original in self.profiles():
            old = shared_preimage(original)
            new = hn.nginx(old)
            self.assertEqual(new.replace(hn.SHARED_HN_MAPS.encode(), b'', 1).replace(added_if, b'', 1), old)
            self.assertEqual(new.count(added_if), 1)
            self.assertIn(b'map "$request_method:$request_uri" $hn_cohort_route_allowed', new)
            self.assertIn(b'map "$hn_cohort_route_allowed:$hn_cohort_host_allowed:$preliminary_origin_allowed:$preliminary_json_allowed"', new)
            self.assertIn(b'"1:1:1:1" 1;', new)
            self.assertIn((hn.LEGACY_NGINX_MAPS if original == LEGACY else policy_maps()).encode(), new)

    def test_host_gate_is_case_sensitive_anchored_admin_only(self):
        expected = r'^admin[.]social-monitor[.]app$'
        new = hn.nginx(shared_preimage(LEGACY)).decode()
        self.assertIn('map $host $hn_cohort_host_allowed {\n  default 0;\n  "~' + expected + '" 1;\n}', new)
        for value in (ALIAS, PUBLIC, 'unknown.invalid', 'admin.social-monitor.app.evil.invalid', 'ADMIN.SOCIAL-MONITOR.APP'):
            self.assertIsNone(re.fullmatch(expected, value))
        self.assertIsNotNone(re.fullmatch(expected, ADMIN))

    def test_literal_quoted_alias_is_supported_without_rewriting_server_name(self):
        for names in (ADMIN + ' "alias.invalid"', ADMIN + ' alias-one.invalid alias-two.invalid'):
            old = shared_preimage(LEGACY, names)
            self.assertIn(('server_name ' + names + ';').encode(), hn.nginx(old))

    def test_public_wildcard_regex_variable_duplicate_and_malformed_hosts_refuse(self):
        for alias in (PUBLIC, PUBLIC.upper(), '*.invalid', '.invalid', '~^alias[.]invalid$', '$host',
                      ADMIN, ADMIN.upper(), 'alias.invalid alias.invalid', '-alias.invalid', 'alias-.invalid',
                      'alias..invalid', '_', 'alias.invalid:443', 'alias/invalid'):
            for original in self.profiles():
                with self.subTest(alias=alias), self.assertRaisesRegex(Refusal, 'admin-literal-hosts'):
                    hn.nginx(shared_preimage(original, ADMIN + ' ' + alias))

    def test_additional_or_nested_server_name_directives_refuse(self):
        for original in self.profiles():
            for suffix in ('\n  server_name another.invalid;', '\n  location /nested { server_name another.invalid; }'):
                old = shared_preimage(original).replace(('server_name ' + ADMIN + ' ' + ALIAS + ';').encode(),
                  ('server_name ' + ADMIN + ' ' + ALIAS + ';' + suffix).encode())
                with self.assertRaisesRegex(Refusal, 'admin-literal-hosts'):hn.nginx(old)

    def test_reserved_host_gate_symbol_and_policy_drift_refuse(self):
        for old in (shared_preimage(LEGACY) + b'\nmap $host $hn_cohort_host_allowed { default 1; }\n',
                    shared_preimage(LEGACY).replace(b'"1:1:1" 1;', b'"0:1:1" 1;')):
            with self.assertRaises(Refusal):hn.nginx(old)
