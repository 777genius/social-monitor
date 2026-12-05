import unittest
from admission import GUARD, MARKER, Refusal, append_basic, server_span, transform
from install import mounted_readonly

FIXTURE = b'''map "$request_method:$http_sec_fetch_mode:$http_accept" $admin_api_request {
  default 0;
  ~^(POST|PUT|PATCH|DELETE): 1;
  ~^GET:(cors|same-origin): 1;
  ~^GET:.*application/json 1;
}
server {
  listen 8080;
  server_name social-monitor.app;
  if ($request_method !~ "^(GET|HEAD|OPTIONS)$") { return 405; }
  location / { return 200 "public-read"; }
}
server {
  listen 8080;
  server_name admin.social-monitor.app;
  if ($request_method !~ "^(GET|HEAD|OPTIONS)$") { return 405; }
  auth_basic "Synthetic TEST only";
  auth_basic_user_file /fixture/users;
  root /fixture/static;
  error_page 418 = @admin_api;
  location / {
    if ($admin_api_request) { return 418; }
    try_files $uri $uri/ /index.html;
  }
  location @admin_api {
    proxy_set_header Authorization "Bearer synthetic-fixture-only";
    proxy_pass http://127.0.0.1:8081;
  }
}
server {
  listen 8081;
  server_name fixture-upstream;
  location / { return 200 "$request_method:$uri:$http_authorization"; }
}
'''

class AdmissionTests(unittest.TestCase):
    def test_public_and_private_auth_bytes_preserved(self):
        changed = transform(FIXTURE).decode()
        start, end = server_span(FIXTURE.decode(), 'social-monitor.app')
        self.assertIn(FIXTURE.decode()[start:end], changed)
        self.assertEqual(changed.count('Authorization "Bearer synthetic-fixture-only"'), 1)
        self.assertEqual(changed.count('auth_basic "Synthetic TEST only";'), 1)
        self.assertEqual(len(GUARD.findall(changed)), 1)
        self.assertIn(MARKER, changed)

    def test_missing_guards_or_basic_fail_closed(self):
        variants = (FIXTURE.replace(b'auth_basic "Synthetic TEST only";', b'auth_basic off;'),
                    FIXTURE.replace(b'auth_basic_user_file', b'unknown_file'),
                    FIXTURE.replace(b'OPTIONS', b'OTHER'),
                    FIXTURE.replace(b'Bearer synthetic-fixture-only', b'no-bearer'))
        for altered in variants:
            with self.assertRaises(Refusal):
                transform(altered)

    def test_repeated_transform_refuses(self):
        with self.assertRaises(Refusal):
            transform(transform(FIXTURE))

    def test_quoted_braces_and_comments(self):
        decorated = FIXTURE.replace(b'Synthetic TEST only', b'Synthetic { TEST } only')
        decorated = b'# server { server_name admin.social-monitor.app; }\n' + decorated
        self.assertIn(MARKER.encode(), transform(decorated))

    def test_append_preserves_users_and_rejects_replacement(self):
        original = b'existing-test:opaque-fixture-hash\n'
        hashed = b'new_test_user:$2y$12$' + b'.' * 53 + b'\n'
        self.assertEqual(append_basic(original, 'new_test_user', hashed), original + hashed)
        with self.assertRaises(Refusal):
            append_basic(original + hashed, 'new_test_user', hashed)
        with self.assertRaises(Refusal):
            append_basic(original, 'new_test_user', hashed.replace(b'$12$', b'$04$'))

    def test_readonly_directory_mount(self):
        mounts = [{'Source': '/host/secrets', 'Destination': '/fixture', 'RW': False}]
        self.assertTrue(mounted_readonly(mounts, '/host/secrets/users', '/fixture/users'))
        self.assertFalse(mounted_readonly(mounts, '/other/users', '/fixture/users'))
        self.assertFalse(mounted_readonly([dict(mounts[0], RW=True)], '/host/secrets/users', '/fixture/users'))

    def test_deepest_mount_overrides_ancestor_and_duplicates_refuse(self):
        parent = {'Source': '/host/secrets', 'Destination': '/fixture', 'RW': False}
        nested = {'Source': '/other/users', 'Destination': '/fixture/users', 'RW': True}
        self.assertFalse(mounted_readonly([parent, nested], '/host/secrets/users', '/fixture/users'))
        self.assertFalse(mounted_readonly([parent, dict(nested, RW=False)], '/host/secrets/users', '/fixture/users'))
        correct = dict(nested, Source='/host/secrets/users', RW=False)
        self.assertTrue(mounted_readonly([parent, correct], '/host/secrets/users', '/fixture/users'))
        self.assertFalse(mounted_readonly([parent, correct, correct], '/host/secrets/users', '/fixture/users'))

    def test_only_actual_server_level_method_guard_is_replaced(self):
        line = b'if ($request_method !~ "^(GET|HEAD|OPTIONS)$") { return 405; }'
        for replacement in (b'# ' + line, b'location /nested { ' + line + b' }',
                            b'set $example \'' + line + b'\';'):
            altered = FIXTURE.replace(line, replacement)
            with self.assertRaises(Refusal):
                transform(altered)
        decorated = FIXTURE.replace(b'server_name admin.social-monitor.app;',
                                    b'server_name admin.social-monitor.app;\n# ' + line)
        changed = transform(decorated)
        self.assertIn(b'# ' + line, changed)

if __name__ == '__main__':
    unittest.main()
