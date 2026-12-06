# Standalone X component

This source adds a separate manual X route. The automatic app cohort still targets
API, intelligence worker and frontend; X remains its required non-target.
No source installation, host rights change or production action is included.

The finite grammar is `x-receive`, `x-admit`, `x-activate`, `x-verify`,
`x-rollback`, `x-receipt`, and explicit `x-session-refresh`. X-scoped ephemeral
GitHub auth uses the existing credential lifecycle. There is no shell, arbitrary
exec, account grant/reset, historical replay, migration or database restore verb.
The manual workflow shares the existing production concurrency group/environment.

The received bytes are the entire `x-collector-image-RUN-ATTEMPT` artifact ZIP.
Independent host GitHub observations require successful current-main push CI,
the complete existing job roster, repository/source/run/attempt identity,
disabled legacy deployment, and the exact artifact digest and byte count.
The ZIP contains only `image.tar` and `manifest.json`; the latter binds its tar
digest and immutable image. The X policy verifies the bounded OCI graph,
linux/amd64, CI labels, SDK policy, four refresh modules, and native guard bytes.
Backend archive admission still independently requires its nonempty Prisma tree.
The reviewed Scweet 5.8.3 wheel declares only a SQLAlchemy lower bound; the image
therefore explicitly pins proven SQLAlchemy 2.1.9 rather than accepting a newly
resolved version or relaxing the qualified SDK policy.

X model authority is separate: root-owned mode 0600
`/etc/social-monitor/release/x-component.conf` must explicitly bind version 1,
project directory, the fixed private X-only baseline
`/etc/social-monitor/release/x-component.compose.json`, and explicit global
`env_files: []`. It also requires qualified `initial_runtime_sha256` and
`baseline_model_sha256` pins. The baseline fingerprint covers the complete model
and transitive protected references/resources, excluding configuration bytes;
the admission fingerprint binds both. The six legacy roots are metadata only,
accepted solely for the exact initial container/image/config-hash and runtime pin.
Later owners must use the private baseline and owned image-only override. This source supplies no project-directory value or installed configuration.
Root must qualify the declared fresh model and its inputs; historical OS/dotenv
inputs are not inferred or reconstructed. X Compose commands use the explicit project
directory as cwd with a clean environment and implicit dotenv disabled, binding
Compose's fallback PWD at qualification and execution.
The app components configuration remains unchanged. X configuration bytes plus
all model/transitive private inputs are rechecked for admission, activation and
rollback using the existing structural/hash policy. Missing X configuration
denies X intents without preventing app-controller imports or operations.

Cutover targets only `platform-social-monitor-social-x-collector-1` and service
`social-x-collector`. Runtime fingerprints preserve UID 1000:1000, workdir,
entrypoint, command, environment, controls and all three mount roles. The same
runtime pin binds the one declared project network: native identity, stable
resource configuration and static attachment options. Dynamic endpoint IDs and
assigned addresses are excluded. Network drift is checked before stop, before
start and on verification/rollback; no external-network boolean is inferred. Image default-environment parity is checked against the prior immutable image
before admission, so a changed base-image environment fails before stopping X. The only
Compose delta is that service's image field. Every other container and fenced
unit stays bound to the original snapshot. The native launch lock is exclusive
during graceful stop and `compose up --no-start --force-recreate --no-deps`, with the existing persistent database run lock and
every account idle/lease field checked. It downgrades to shared ownership before
starting the image's native container guard. No forced termination or data restore
is implemented. Interrupted create/start is observed by exact ID/image/time;
unknown journal phases and missing/unproved targets fail closed.

Session refresh requires the qualified active receipt and a distinct explicit
intent. The exact foreground chain is host native guard, normal Docker exec,
image native container guard, then the existing session-refresh CLI with one
validated nonsecret handle. The application owns known-account checks, every
lease, cooldown, effective budget, durable request debit, identity proof and CAS.
A completed intent returns its stored result; an unknown intent blocks effects
and is never retried. Activation and startup never invoke authentication.
Native collection minimum-two eligibility and the Nov30 [00,04) denial remain.

## Qualification and retained authority

Root must review the source delta before any installation or workflow dispatch.
The installed M697 identity2/D5 closure must be retained: do not overwrite it
wholesale with this repository tree or invoke the fresh-install bootstrap on an
existing installation. Apply only reviewed contract/controller dispatch and
interlock additions, archive scanner extraction, X observer wiring, X-specific
modules, and the byte-identical foreground guard inventory entry. Preserve the
native probe `3ce12f...`, local dispatch, D5 and retained guards. The installer
inventory maps the existing guard source to `x-launch-guard.py`; its legacy
`hold` stop-owner mapping is never invoked by this component.

The Linux lifecycle CI stages root-owned disposable source and runs real native
launch/run flock, SQLite idle, graceful cutover, interruption/rollback and refresh
intent fixtures with simulated Docker. Actual image qualification uses the
existing offline image guard/SDK producer. After source review and CI, a separate
approved retained-closure upgrade and host qualification must verify fixed roots,
current image/rollback identities, UID/mount roles, native locks and idle state.
Only then may the normal manual workflow activate X and a separate refresh intent
run. Unit/fixture success alone proves neither installation nor a live session.
