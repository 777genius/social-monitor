# Admin edge admission

The existing outer `/etc/caddy/projects/social-monitor.caddy` rejects all writes
before nginx. `caddy_admission.py` changes only the exact `@non_read` definition
inside the exclusively `admin.social-monitor.app` site. Shared public/alias sites
refuse. Public and all other bytes remain intact.

The same five canonical POST paths require exact admin Origin and JSON. Other
methods/routes, `/api/` aliases and public writes stay closed; downstream Basic
and durable backend authorization remain unchanged. The
[Caddy not matcher](https://caddyserver.com/docs/caddyfile/matchers#not) combines
the retained non-read check with a negated tightly matched publication request.

After source review, Root captures the current project file whole SHA256 and
device/inode metadata. In a fresh root-owned code directory with the reviewed
common Python modules, run once:

```sh
env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  /opt/social-monitor-release-python/bin/python3 -I -B /root/<code>/caddy_admission.py \
  --expected-sha256 <current-whole-file-sha256> \
  --expected-device <device> --expected-inode <inode> \
  --output /root/<owned-maintenance>/caddy-result
```

The fixed-machine helper takes the existing release flock, verifies current
preimage/custody, retains one private original and candidate, and runs real Caddy
adapt/validate. Compiled policy must bind exactly the admin host. It writes the
project file in place, validates the full existing Caddyfile/import graph, then
issues exactly one normal `systemctl reload caddy.service`. Validation failure
restores before reload. A reload timeout/nonzero retains candidate and intent:
read-only reconciliation and an explicit decision are required, with no retry,
credential operation or frontend recreation. Success awaits normal-origin checks.

`test_caddy_runtime.py` uses the official pinned2.11.4 binary, a lo-only isolated
namespace and a synthetic Basic-protected upstream. It proves the original405,
native parsing/validation, five admitted POSTs, retained Basic401, public/foreign/
non-JSON/unknown405 and unchanged reads. Both official release SHA512 and GitHub
asset SHA256 were verified before executing the portable binary. These tests do
not contact production and do not establish application publication success.
