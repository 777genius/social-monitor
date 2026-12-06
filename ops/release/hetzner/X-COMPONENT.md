# Standalone X component

This source adds a separate manual X route. The automatic app cohort still targets
API, intelligence worker and frontend; X remains its required non-target.
No source installation, host rights change or production action is included.

The finite grammar is `x-receive`, `x-admit`, `x-activate`, `x-recover`, `x-verify`,
`x-rollback`, `x-receipt`, and explicit `x-session-refresh`. X-scoped ephemeral
GitHub auth uses the existing credential lifecycle. There is no shell, arbitrary
exec, account grant/reset, historical replay, migration or database restore verb.
The manual workflow shares the existing production concurrency group/environment.

The received bytes are the entire `x-collector-image-RUN-ATTEMPT` artifact ZIP.
Staging paths include the attempt. A qualified rerun may replace an unadmitted
selection; admission permanently binds one attempt to its SHA/run key. Repeated
identical admission is idempotent, and later attempts cannot replace it.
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
Compose delta is that service's image field. During cutover, every other container
and fenced unit stays bound to the original snapshot. The native launch lock is exclusive
during graceful stop and `compose up --no-start --force-recreate --no-deps`, with the existing persistent database run lock and
every account idle/lease field checked. It downgrades to shared ownership before
starting the image's native container guard. Collector cutover uses graceful stop
only and never restores data. Interrupted create/start is observed by exact ID/image/time;
unknown journal phases and missing/unproved targets fail closed.

Session refresh requires the qualified active receipt and a distinct explicit
intent. The exact foreground chain is host native guard, normal Docker exec,
image native container guard, then the existing session-refresh CLI with one
validated nonsecret handle. The application owns known-account checks, every
lease, cooldown, effective budget, durable request debit, identity proof and CAS.
A completed intent returns its stored result. The application result is persisted
before the follow-up readiness check; if that check fails, retrying the same intent
only completes readiness qualification. Rerun the original workflow to preserve
its run ID and intent. A new workflow dispatch creates a different intent and may
execute another refresh. An unknown intent blocks effects and is
never retried. Activation and startup never invoke authentication.
Native collection minimum-two eligibility and the Nov30 [00,04) denial remain.

## Recovery, rollback and retained storage

`recover` follows the existing journal's activation or rollback direction. It
cannot begin an admitted-only release: `x-recover-unstarted` directs the operator
to rerun `activate`, which provisions fresh CI authority. A persisted start intent
whose container is still unstarted returns `x-start-unobserved`; recovery does
not repeat that start. Use the existing rollback action for that interrupted
activation. Rollback keeps a pending stop pending, and never reports success
while the original process is still draining. Activation and rollback use
separate immutable image overrides. A definite refusal during signal preparation
leaves the journal prepared; stop intent is persisted only immediately before
SIGTERM dispatch. Uncertain dispatch remains fenced and is never resent.
The stop intent binds the original process start time and restart count as well
as its container ID. A later process in the same container cannot prove that stop.
An exact journaled candidate that has already exited before any stop intent can
be replaced by the previous image even after a nonzero startup exit. This separate
`candidate-exited` transition disables automatic restart and rechecks that exact
stopped owner; an actual pending stop still requires a proved graceful exit.

The rollback window is deliberately bounded by the original non-target snapshot.
An ordinary app release or other non-target change closes that window and yields
`x-rollback-window-closed` before an X effect. It does not invalidate read-only
verification or explicit refresh of the exact active X container: those operations
check a fresh stable snapshot, the admitted database and runtime, and readiness.
A subsequent X change requires a fresh qualified current-main release. This path
does not authorize historical rollback across independently changed app state.

If an unrelated container restarts after forward preparation but before any stop
intent, the original X owner can remain live while the historical snapshot no
longer matches. A root operator may close only that never-stopped preparation:

```sh
/opt/social-monitor-release-python/bin/python3 -I -B \
  /opt/social-monitor-release/x_release_reconcile.py SHA CI_RUN
```

The root-local entrypoint requires the exact original running image and process
generation, unchanged runtime/database/model, exclusive native ownership, idle
leases, no active exec and a fresh stable non-target snapshot. It accepts only a
forward `prepared` journal with no create/start/stop intent or terminal receipt.
It restores the admitted restart policy if preparation left `restart=no`, then
preserves the journal and publishes an immutable `abandoned-preparation`
disposition. This releases the shared fence and retires its owned staging, without
claiming activation or rollback. That key can never activate again; a subsequent
release needs a new qualified key. An uncertain stop or start cannot use this path.

### Pending stop with the original process still running

Keep the `stop-intent` journal and its release fence. First inspect the exact
`origin_id`, recorded `stop_process` start time/restart count, immutable image and
native ownership. If the recorded process is draining, wait for it; successful
signal dispatch alone is not completion.

For a process that remains live, a root operator can qualify the actual immutable
image's `server.py` and `rpc_drain.py` against its retained source. The reviewed X
server installs the same one-shot graceful handler for SIGINT and SIGTERM: it
closes RPC admission, waits for active work, stops the server and ignores repeated
signals. The existing archive policy does not bind those two modules in every
historical image, so the current repository and a caught-signal bit alone do not
establish that behavior for the running owner.

After that image-specific qualification and explicit authorization of the root
recovery action, hold the controller lock and exclusive native launch/run
ownership, confirm idle leases and empty exec inventory, and recheck the exact
recorded process and confirm `HostConfig.RestartPolicy.Name` is `no` in the same
inspection. Do not send SIGINT unless both checks pass. The operator may request
SIGINT **once** against that exact container ID immediately after that check.
Record the dispatch as a separate administrative recovery action;
do not resend an uncertain SIGTERM or overwrite its intent. If SIGTERM had already
entered the qualified handler, SIGINT is ignored by its one-shot shutdown guard.
Do not use generic `docker stop`, forced termination or the legacy `hold` helper
for this procedure.

Resume `recover` (or the already selected rollback direction) only after that
same recorded origin is observed stopped with exit code 0. The controller still
checks runtime, database, non-target snapshot and ownership before replacement.
An unqualified image, changed process generation, changed non-target snapshot,
unknown dispatch or nonzero exit remains fenced and requires a separately
qualified host recovery; health or an empty exec list cannot erase that uncertainty.

The in-container refresh supervisor limits its application child to 45 seconds,
terminates and reaps its own child on expiry, and returns `x-refresh-timeout`.
This remains an unknown application outcome. The foreground launch guard stays
alive until Docker exec exits; a stuck Docker transport is not declared quiescent
by killing its client. No successful refresh receipt is synthesized on timeout.

For an unknown refresh, a root operator may invoke the separately installed local
entrypoint with the original SHA, CI run and refresh intent:

```sh
/opt/social-monitor-release-python/bin/python3 -I -B \
  /opt/social-monitor-release/x_refresh_reconcile.py SHA CI_RUN INTENT
```

This operation is absent from the SSH release grammar. It holds the controller
lock, checks other transaction fences and exact active-container authority, then
requires exclusive native launch/run ownership, idle account leases and no Docker
exec IDs. The exact historically qualified owner may be unready or stopped; service
readiness is not evidence that an unknown refresh has quiesced. Both observations
must still agree on its image, runtime, database and process generation.
It preserves the original intent unchanged and writes an immutable
`abandoned-unknown` disposition. That disposition releases the shared release
fence; it proves no authentication result and never permits replay of that intent.
An active or unobservable exec remains fenced. This is an explicit root-local
reconciliation procedure, not a new permission for the release runner.

X image retention uses its own `smrel-x-keep-` tags and durable ledger. Completed
payload ZIP/TARs retire only after their terminal journal and receipt are durable.
The current candidate/rollback images and unfinished transactions remain retained;
container-used images and other release tags are protected. Admissions, journals
and receipts remain available as historical evidence. Cleanup may be retried
after completion without repeating cutover or refresh.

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
