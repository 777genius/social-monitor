import unittest
from admission import Refusal, server_span
from public_reader_admission import MARKER, retarget_config_guard, transform

FIXTURE = b'''server {
  listen 8084;
  server_name social-monitor.app;
  if ($request_method !~ "^(GET|HEAD|OPTIONS)$") { return 405; }
  location = /reader-summaries {
    proxy_pass http://127.0.0.1:8085/reader-summaries;
    proxy_http_version 1.1;
    proxy_set_header Authorization "Bearer synthetic-public-reader";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
  }
  location ^~ /api/ { return 404; }
  location / { return 200 "synthetic-static-fallback"; }
}
server {
  listen 8084;
  server_name admin.social-monitor.app;
  location / { return 200 "synthetic-admin-unchanged"; }
}
server {
  listen 8085;
  server_name synthetic-upstream;
  add_header Cache-Control "no-store" always;
  location / {
    return 200 "$request_method|$request_uri|$http_authorization|$http_x_tenant_id|$http_x_workspace_id|$http_x_forwarded_proto";
  }
}
'''


class PublicReaderTransformTests(unittest.TestCase):
    def test_comment_only_bearer_and_backup_checksum_bait_are_not_effective(self):
        bearer = b'proxy_set_header Authorization "Bearer synthetic-public-reader";'
        with self.assertRaisesRegex(Refusal, 'public-reader-existing-bearer'):
            transform(FIXTURE.replace(bearer, b'# ' + bearer))
        backup = (f'test "$(sha256sum /etc/nginx/conf.d/default.conf.backup)" = {"a" * 64} # $(sha256sum /etc/nginx/conf.d/default.conf)\n').encode()
        self.assertEqual(retarget_config_guard(backup, 'a' * 64, 'c' * 64), backup)

    def test_public_bearer_cloned_admin_and_old_reader_bytes_unchanged(self):
        changed = transform(FIXTURE)
        a, b = server_span(FIXTURE.decode(), 'admin.social-monitor.app')
        self.assertIn(FIXTURE[a:b], changed)
        self.assertIn(MARKER.encode(), changed)
        self.assertEqual(changed.count(b'Authorization "Bearer synthetic-public-reader"'), 3)
        self.assertEqual(changed.count(b'if ($request_method != GET)'), 2)
        self.assertEqual(changed.count(b'proxy_pass http://127.0.0.1:8085/reader-summaries;'), 1)

    def test_replay_missing_template_and_existing_new_route_refuse(self):
        for source in (transform(FIXTURE), FIXTURE.replace(b'/reader-summaries', b'/other-read'),
                       FIXTURE.replace(b'location / { return 200 "synthetic-static-fallback"; }',
                                       b'location = /preliminary-publication-days { return 404; }')):
            with self.assertRaises(Refusal):transform(source)

    def test_only_optional_exact_config_digest_guard_changes_basic_guard_preserved(self):
        original = (f'test "$(sha256sum /run/secrets/admin.htpasswd)" = {"b" * 64}\n').encode()
        self.assertEqual(retarget_config_guard(original, 'a' * 64, 'c' * 64), original)
        config = (f'test "$(sha256sum /etc/nginx/conf.d/default.conf)" = {"a" * 64}\n').encode()
        self.assertEqual(retarget_config_guard(original + config, 'a' * 64, 'c' * 64), original + config.replace(b'a' * 64, b'c' * 64))
        unrelated = config.replace(b'default.conf', b'default.conf.backup')
        self.assertEqual(retarget_config_guard(original + unrelated, 'a' * 64, 'c' * 64), original + unrelated)
