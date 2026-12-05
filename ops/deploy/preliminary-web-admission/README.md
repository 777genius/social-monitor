# Normal preliminary publication admission (#826)

This finite maintenance uses the existing admin origin and existing durable JWT
principal. It creates no application user, JWT, membership or role. Public writes
remain closed. Backend durable owner/admin authorization stays authoritative.

Only canonical unprefixed POST routes for source references, previews, publication
requests, reconciliation and withdrawal are admitted. POST requires exact
`Origin: https://admin.social-monitor.app` and JSON (optional UTF-8 charset).
Other writes, including `/api/` aliases, remain405. Existing read routes, Basic
gate and server-owned Authorization bytes are retained.

## Existing durable credential source

The active `/etc/nginx/auth/admin.htpasswd` is an installed copy. Its existing RO
source bind is `/etc/platform/projects/social-monitor/secrets/nginx-admin-source.htpasswd`
into `/run/secrets/admin.htpasswd`. The retained frontend entrypoint checks that
source's exact SHA256, installs it to the active path, and checks stat metadata.
The host entrypoint is `/srv/platform/projects/social-monitor/deploy/private-api/frontend-entrypoint.sh`.

Maintenance appends one distinct strong-random bcrypt credential to the retained
source, preserves every existing user line and updates only the corresponding
exact SHA comparison. Any recognized nginx-config SHA guard is also retargeted
exactly; all other entrypoint bytes/guards are preserved. No new mount is added.
Same-inode writes preserve the existing file binds. Normal frontend force-recreate
runs the existing bootstrap and keeps the added credential across later recreates.
Ordinary Compose up can skip recreation when only bind contents change.

Before effects, active credential **whole-file SHA** must equal the retained
source; divergence refuses so active-only users are not erased. After recreation,
active SHA must equal the candidate source and stat metadata must still match.
No credential hash lines are emitted.

## Reviewed preparation and installation

Review source and required checks before production effects. Tests do not grant
maintenance authority or qualify production. Use existing root authority, existing
release flock and normal Docker/Compose. No tunnel, alternate Host or dev role.
The existing Ubuntu Python3.12.3/system crypt BLOWFISH support supplies bcrypt
cost12 internally; Python3.13 without crypt refuses rather than downgrading or
installing a dependency. No plaintext password is argv, stdout or log content.

Capture current private metadata with a distinct username and a nonexistent0600
output beneath a protected root directory:

```sh
env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  /opt/social-monitor-release-python/bin/python3 -I -B /root/<reviewed-code>/preflight.py \
  --username preliminary_operator_<distinct-suffix> \
  --output /root/<owned-maintenance>/manifest.json
env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  /opt/social-monitor-release-python/bin/python3 -I -B /root/<reviewed-code>/install.py \
  --manifest /root/<owned-maintenance>/manifest.json \
  --output /root/<owned-maintenance>/result
```

The manifest contains machine, inode/mode/whole-file-digest pins for config,
credential source, entrypoint and lock; components digest; active stat; and safe
frontend identity/runtime digest, current effective Compose files and three
asset/verifier roots. It contains no JWT, password, raw credential hashes or scope
IDs. Normal live Compose files must have the configured core prefix with at most
one existing effective override. No new override is generated.
Use the fixed isolated interpreter, fresh root-owned reviewed code directory,
cleared environment and `-B` (no pyc). Each entrypoint explicitly adds only its
own resolved module directory for local imports under `-I`.

The result directory must not exist. Its0700 directory and0600 files retain all
three originals/candidates, intents, safe receipts and `new-basic-password` for
ordinary authorized Basic credential entry. Never paste that password into chat,
source, logs or review artifacts. No existing Basic login is reset or replaced.

Under the shared flock, install binds exact frontend process/image/runtime and
RO source mounts. It writes three candidates in place and runs actual incumbent
`nginx -t` before availability changes. Validation/pre-effect identity failure
restores all three originals without recreation or reload. Immediately before
the effect, named paths must match held FD device/inodes and expected contents.

Durable intent precedes exactly one normal frontend Compose up with
`--force-recreate --no-deps --no-build --pull never frontend`. Image, runtime
controls and all three roots remain the same. The bounded issuer is reaped and
its terminal result retained. Timeout/nonzero/post-check failure is **unknown**:
keep candidates/backups and reconcile read-only; never automatically roll back
sources or force-recreate again. Evidence-write failure after launch still waits
for that issuer before releasing the lock.

Success says `recreated-awaiting-normal-origin-verification`. Verify ordinary
Basic login, real durable owner/admin `/auth/session`, reader behavior and normal
preliminary preview before publishing seven marked reviewed drafts with #826
idempotency/reconciliation. nginx200 and fixture results do not prove publication.

After a successful Compose issuer, a read-only observer has one30-second deadline
shared by every inspect/nginx/SHA/stat subprocess and retry delay. It waits for
startup availability or the recognized original-to-candidate active copy, while
runtime/mount drift, unexpected active users or closing process-identity changes
refuse immediately. It never recreates, reloads or restores. Safe diagnostics
retain stage/program-family/exit/signal/timeout only, never arguments or stderr.
`post-recreate-observation.json` records that observation; an old failed install
result is never rewritten as successful by a later separate reconciliation.

## Unknown outcome and explicit restoration

First run `recover.py --manifest <same-manifest> --output <same-result>` read-only.
It accepts only retained exact original/candidate bytes, reconstructs candidate
integrity, and checks active SHA/stat plus recognized frontend identity. Unknown
truncated files, unexpected active users or unavailable frontend refuse effects.
Never rerun install or generate another credential for an unknown outcome.

Explicit reviewed `--restore-originals` restores all three original sources. With
no availability intent, the original process must still be intact; no recreation
is needed. If availability was requested, the saved issuer must be terminal with
actual exit0, `effectKnownSuccessful=true`, `timedOut=false`, `interrupted=false`, and
its PID/birth gone, and a stable recognized live ID must match
`--expected-current-id <ID>`. Only then can restoration validate originals and
issue one explicit recreation with its own durable intent. That intent prevents
replay; another unknown outcome again requires read-only reconciliation. Only
this attempt's added transport user is removed; existing users remain preserved.
An original timeout/nonzero/interruption permits read-only reconciliation only;
CLI exit alone cannot prove that a Docker daemon request finished. This profile
does not restore or issue another recreation in that unknown branch. A separate
reviewed operator decision must resolve it without relabeling it successful.

## Focused checks

```sh
python3 -m unittest discover -s ops/deploy/preliminary-web-admission -p 'test_*.py' -v
```

Five actual nginx tests require `PRELIMINARY_TEST_NGINX` inside an isolated Linux
network namespace with lo only. Otherwise they are explicitly skipped. Synthetic
source changes with the old guard must fail without changing active users; the
retargeted real guard/install then passes, and existing/new Basic logins survive
two actual nginx process restarts. Fixture Host fields address only synthetic
vhosts. This proves no production authorization or publication.
The fixture also uses the retained418 named-location dispatcher and real static
fallback, and delays a real bootstrap copy while the read-only observer waits.

Portable fixture nginx was extracted, not installed globally, from signed Ubuntu
package nginx=1.24.0-2ubuntu7.21 amd64, SHA256
`c125a2ad6bfd25b6fdf92e3534a3facbf35180e05a054dcb84f68b63fc38227e`.
Production currently reports nginx1.29.8. Separate native private-Docker QA checks
normal Compose same-image/runtime/three-root recreation; neither test replaces
live interface verification.

### Recovery of an interrupted pre-effect source write

An owned `write_fd` interruption can leave a managed source truncated. Ordinary
read-only reconciliation and post-effect restoration still reject unknown bytes.
A separate explicit `recover.py --restore-pre-effect-sources --manifest … --output …`
repairs only this pre-effect case: the original durable prepare intent and pinned
original/candidate backups must exist; no activation, restoration or earlier
source-repair intent may exist. The same original frontend process and original
active Basic bytes must remain. Root custody, modes and exact original inodes are
rechecked. Only exact retained bytes or a prefix of the retained original or
candidate write is recognized; unrelated content refuses. Original fragments are
backed up privately before the source-only intent and writes. Completion requires
`nginx -t`, unchanged runtime and original active credentials. No reload or
recreation is issued. A failed/interrupted source repair remains explicit
reconciliation; it is never replayed automatically.

A failed restoration preparation may be retried explicitly only after its
compensation record proves the exact previous sources, frontend and active Basic
state were restored and validated. Each attempt retains a separate numbered
intent/audit, with at most ten preparation attempts. Once `restore-intent.json`
exists, no preparation or recreation retry is allowed. Successful restoration
uses the same bounded read-only readiness observer, recognizing the retained
candidate Basic digest while waiting for the original digest; hard drift refuses.

After an owned Compose timeout, cleanup keeps the existing release flock until
the issuer is actually reaped, including after a final wait timeout or interrupted
cleanup. Timeout/interruption remains unknown and never becomes a successful
availability effect merely because the issuer later exits.
