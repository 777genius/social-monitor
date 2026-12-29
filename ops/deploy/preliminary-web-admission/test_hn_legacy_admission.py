"""Exact historical preimages keep their original publication semantics."""
import unittest
from unittest.mock import patch
from pathlib import Path
from admission import ADMIN, PUBLIC, Refusal, server_span
import caddy_admission as edge
import hn_audit_admission as hn
import hn_audit_reload as reload
from install import digest
from test_hn_legacy_fixtures import NGINX, NGINX_MAPS, CADDY


class HnLegacyAdmissionTests(unittest.TestCase):
    def test_all_four_nginx_maps_and_other_bytes_are_exactly_preserved(self):
        candidate = hn.nginx(NGINX)
        added_if = b'  if ($hn_cohort_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
        self.assertEqual(candidate.replace(hn.HN_MAPS.encode(), b'', 1).replace(added_if, b'', 1), NGINX)
        self.assertEqual(candidate.count(NGINX_MAPS), 1)
        a, b = server_span(NGINX.decode(), PUBLIC)
        c, d = server_span(candidate.decode(), PUBLIC)
        self.assertEqual(NGINX[a:b], candidate[c:d])
        self.assertEqual(candidate.count(b'Authorization "Bearer synthetic-fixture-only"'), 1)
        self.assertIn(b'map "$request_method:$request_uri" $hn_cohort_route_allowed', candidate)

    def test_unknown_map_and_hn_symbol_collision_refuse(self):
        for old in (NGINX.replace(b'$request_method:$uri', b'$request_method:$document_uri'),
          NGINX.replace(b'[0-9a-fA-F-]{36}', b'.*'),
          NGINX + b'\nmap $fixture $preliminary_route_allowed { default 1; }\n',
          NGINX + b'\nmap $fixture $hn_cohort_route_allowed { default 1; }\n',
          NGINX.replace(b'  root /fixture/static;', b'  set $preliminary_origin_allowed 1;\n  root /fixture/static;'),
          NGINX.replace(b'~*^application/json', b'~*^text/plain')):
            with self.subTest(old=old[:30]), self.assertRaises(Refusal):hn.nginx(old)

    def test_map_context_commented_nested_guard_and_shared_admin_refuse(self):
        guard = hn.METHOD_GUARD.encode()
        for old in (b'server {\n' + NGINX_MAPS + b'}\n' + NGINX[len(NGINX_MAPS):],
          NGINX.replace(guard, b'# ' + guard),
          NGINX.replace(guard, b'location /nested {\n' + guard + b'\n}'),
          NGINX.replace(b'server_name admin.social-monitor.app;', b'server_name admin.social-monitor.app social-monitor.app;')):
            with self.assertRaises(Refusal):hn.nginx(old)

    def test_guard_insertion_cannot_target_an_earlier_comment(self):
        old = NGINX.replace(b'  set $preliminary_method_allowed 0;',
          b'  # bait:   if ($preliminary_method_allowed = 0)\n  set $preliminary_method_allowed 0;')
        candidate = hn.nginx(old)
        self.assertIn(b'# bait:   if ($preliminary_method_allowed = 0)\n', candidate)
        self.assertIn(b'  if ($hn_cohort_post_allowed = 1) { set $preliminary_method_allowed 1; }\n'
          b'  if ($preliminary_method_allowed = 0) { return 405; }', candidate)

    def test_legacy_caddy_path_changes_only_by_hn_alternative_and_marker(self):
        candidate, selected = hn.caddy_with_path(CADDY)
        self.assertEqual(selected, hn.LEGACY_WRITE_PATH)
        self.assertEqual(candidate.replace(b'  ' + hn.MARKER.encode() + b'\n', b'', 1)
          .replace(selected.encode(), hn.LEGACY_CADDY_PATH.encode(), 1), CADDY)
        # Preserve the actual broad withdrawal policy; do not silently tighten it.
        for publication in ('-' * 36, '0' * 36):
            self.assertRegex('/preliminary-publications/' + publication + '/withdraw', selected)
        self.assertRegex(hn.PATH, selected)
        for path in ('/api' + hn.PATH, hn.PATH + '/', '/unknown'):
            self.assertNotRegex(path, selected)

    def test_unknown_caddy_matcher_origin_json_context_and_replay_refuse(self):
        for old in (CADDY.replace(b'[0-9a-fA-F-]{36}', b'.*'),
          CADDY.replace(b'header Origin https://admin.social-monitor.app', b'header Origin https://foreign.invalid'),
          CADDY.replace(b'^application/json', b'^text/plain'),
          CADDY.replace(b'  # preliminary-caddy', b'  handle {\n  # preliminary-caddy').replace(
            b'  respond @non_read', b'  }\n  respond @non_read'),
          CADDY.replace(b'admin.social-monitor.app:8082', b'admin.social-monitor.app:8082 alias.invalid'),
          hn.caddy(CADDY)):
            with self.assertRaises(Refusal):hn.caddy(old)

    def test_native_caddy_validation_uses_selected_candidate_not_current_default(self):
        old = CADDY
        spec = {'path': edge.PROJECT, 'sha256': digest(old), 'identity': [1, 2]}
        with patch.object(reload, 'pin', return_value=(spec, old)):
            _, _, candidates = reload.Caddy.prepare(digest(old), 1, 2)
        self.assertIn(hn.LEGACY_WRITE_PATH.encode(), candidates['caddy'])
        model = {'match': [{'host': [ADMIN]}], 'handle': [{'not': [
          {'method': ['GET', 'HEAD', 'OPTIONS']}, {'method': ['POST'],
           'path_regexp': {'pattern': hn.LEGACY_WRITE_PATH}, 'header': {'Origin': ['https://' + ADMIN]},
           'header_regexp': {'Content-Type': {'pattern': edge.JSON_HEADER}}}]}]}
        with patch.object(edge, 'adapted', return_value=model), patch.object(reload, 'run', return_value=b''):
            reload.Caddy.validate_before(Path('/synthetic-only'))
            reload.Caddy.validate_after()
        with self.assertRaises(Refusal):edge.verify_compiled_policy(model, hn.WRITE_PATH)

    def test_validation_without_prepared_policy_fails_closed(self):
        with patch.object(reload.Caddy, 'candidate_write_path', None), patch.object(edge, 'adapted') as adapt:
            with self.assertRaisesRegex(Refusal, 'unbound-policy'):reload.Caddy.validate_after()
            adapt.assert_not_called()
