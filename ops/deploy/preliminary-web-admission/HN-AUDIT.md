# Private HN cohort query admission

`hn_audit_reload.py` adds only the canonical admin-origin
`POST /reader-posts/hn-cohort-audit` to an **already admitted** preliminary gateway.
It does not run first-admission credential provisioning. Existing publication
`PATHS`, first-admission APIs, public read guards, Basic users/source/guards and
the literal server-owned upstream `Bearer` remain unchanged.

Two exact historical/current nginx map preimages and two exact Caddy closed
matcher preimages are recognized. Unknown maps, symbol collisions, wrong context
or method guards refuse. Unrecognized policy, replay or source drift refuses. Nginx accepts a shared
admin server only when it has exactly one server-level literal `server_name`
directive: admin plus distinct ordinary hostnames. Public-host aliases, wildcard,
regex, variable, malformed, duplicate and nested/multiple name declarations refuse.
Both shared nginx profiles retain every publication map byte and add isolated raw
HN route, case-sensitive exact normalized `$host`, Origin and JSON gates plus one
method allowance. A shared alias or unknown Host reaching the admin default server
cannot admit HN even with the correct Origin and Basic credentials. Existing
publication behavior on those names is preserved. `$host` uses nginx's normal
case/port normalization. Caddy still requires an exclusive admin site.
Only exact admin Origin and JSON are allowed. `/api/` aliases, suffixes and other
write methods remain closed; nginx additionally rejects noncanonical raw paths
and all HN query strings. Private candidate data belongs in the body only.
Existing publication paths retain their existing query behavior. For the historical
normalized `$uri` profile, all four publication maps remain byte-for-byte intact,
including broad withdrawal IDs and normalization behavior. Separate raw
`$request_uri` HN route/post maps share only the retained Origin/JSON gates and
add one exclusive-admin method allowance. The current raw publication profile
keeps its existing strict UUID/query policy. Caddy appends only the HN path to the
selected exact closed regex, retaining its withdrawal expression; both native
compiled-policy validations use that selected candidate regex. This route-only
upgrade does not migrate or tighten historical publication policy.

## Separate route-only phases

Backend deployment alone does not admit this POST at either edge layer.
After source review and isolated Linux qualification, Root separately pins each
current whole-file SHA256/device/inode through its authorized private process.
Do not paste private config, bearer, Basic credential or config values into logs.
Run each component once in a fresh root-owned0700 output directory under the
fixed production machine and shared controller lock:

```sh
/opt/social-monitor-release-python/bin/python3 -I -B /root/<reviewed-code>/hn_audit_reload.py \
  --component nginx --expected-sha256 <nginx-source-sha> \
  --expected-device <device> --expected-inode <inode> --output /root/<nginx-attempt>
/opt/social-monitor-release-python/bin/python3 -I -B /root/<reviewed-code>/hn_audit_reload.py \
  --component caddy --expected-sha256 <caddy-project-sha> \
  --expected-device <device> --expected-inode <inode> --output /root/<caddy-attempt>
```

nginx changes its same-inode RO-bound source plus an existing optional exact
nginx-config checksum in the frontend entrypoint. Its Basic guard/credential files
are never changed or opened. Container/image/process and RO source mounts are
checked before and after one normal `nginx -s reload`; there is no Compose call.
Caddy changes only the same-inode project policy, validates candidate adaptation
and the full current import graph, and performs one normal `systemctl reload`.
Existing Caddy active PID/start identity must remain stable.

Both use private exact originals/candidates, recorded hashes/source identities,
durable source-write and reload intents, held FDs/named-inode checks and fsync.
A source-write interruption leaves an explicit unknown with backups. Candidate
validation failure restores exact still-named candidate files only while the
same runtime baseline remains current, and rechecks it after restoration before
recording success. Runtime/name/content drift refuses compensation; a replacement
may already have loaded the candidate, so keep UNKNOWN even before our reload.
After reload intent, any timeout,
interruption, command/postcheck/receipt failure stays UNKNOWN: preserve candidate
and intent, never automatically reload again, restore or recreate.

Read-only reconciliation classifies retained originals/candidates/partial or
drift bytes while holding the same lock; it authorizes no replay or restoration:

```sh
/opt/social-monitor-release-python/bin/python3 -I -B /root/<reviewed-code>/hn_audit_reload.py \
  --component nginx --output /root/<same-attempt> --reconcile-read-only
```

These phases are not atomic. A successful component receipt explicitly does not
claim both-component admission. After both are delivered and the API activated,
verify one separately authorized ordinary admin-origin HN POST with existing
Basic gateway auth, existing durable scoped bearer membership, exact Origin/JSON
and transport-computed Content-Length. Keep response no-store, private and bounded.
Do not create a JWT/user/grant, extract existing bearer or bypass the gateway.

## Verification and limits

Portable suite: `python3 -I -B -m unittest discover -s ops/deploy/preliminary-web-admission -p 'test_*.py' -v`.
Opt-in `PRELIMINARY_TEST_NGINX` and `PRELIMINARY_TEST_CADDY` cases require an isolated
Linux TEST network namespace; they exercise the actual HN policies, retained
publication reads/writes, Basic/server-`Bearer` behavior and closed foreign/public/
alias/method/Origin/JSON cases. Skips do not prove real parser/runtime behavior.
No tests here establish deployed JWT validity, current grants or recovery authority.
