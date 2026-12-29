# Exact D5 to T release with application-only rollback

This finite operator profile is separate from the historical November migration
profile. Its recovery retains the expanded schema and committed database writes;
it does not restore a database backup. The historical restore observer and
journals retain their original meaning and behavior.

## Current application inputs

The compatible Istanbul dependency repair is included in the exact target below.
Historical target journals, backups and proof files retain their original meaning;
none qualifies a different application image or authorizes replay.

- Base: `d5e94b4264112583235b42fe2fd9fa1450b2af50`, actual local image
  `sha256:f4a44bf2d51cd6a241b4df9d2b6062a453c0e3b1c4fb89431a232bb6d7a5da59`.
- Target: `697b86f55a2763362ec7de9653d8e65f960461f6`, successful main-push run
  `47480215737`, attempt 1, backend artifact `15915727560`, image
  `sha256:1ff8c31914dcedb0d01b24355fecf5f73b9755fb9970994151470084c29d2a34`.
- Archive: `sha256:0db9cafda398586b8265ba9fff7ef1690cd2ee4edd9320792cdab92c86104051`,
  1,261,409,792 bytes; raw manifest
  `sha256:7e984cca9b8627dc6760d2b2c892a3d5dbf78d415e143c13837da36bb271c7ea`.
- The entire 491-path source delta and four SQL suffix migrations are pinned in
  `exact_d5_target_policy.py`. All 113 prefix migration checksums remain bound.
  The full observed history retains rolled-back attempts; 114 attempt rows do
  not mean 114 successful migrations.

The profile accepts only the existing authenticated cohort release lane.
Backend-only admission refuses this target because it lacks the three-service
publication rollback fence.

## Qualification and operator installation

The genuine old/target image TEST passed all seven cases and owned cleanup.
Its actual raw receipt is pinned as
`sha256:7569c598e49823d8a0125ec7fa73badb9fda3810ca3b7c07d150840d3aac966b`,
with TEST source `697b86f55a2763362ec7de9653d8e65f960461f6` and daemon
`ae84be50-4949-484e-9f87-106b0129c52e`. The runner and all ten helper hashes match
that source. It covers the genuine old and target archives, exact 113/117 history,
retained old connection, metadata transitions, contention, scoped roles, old API
rollback, paused worker bootstrap/drain and owned cleanup. Contract fixtures,
readiness alone, failed runs and empty `cases` do not qualify.

The final finite-updater five-case fixture and operator installation are still
pending. The target application has not been installed or activated, and the seven
editions have not been published. Native TEST success is not a release receipt.

The native receipt is read from the fixed root-owned private path
`/etc/social-monitor/release/d5-target-697b86f55-image-schema-proof.json`. Its actual raw
digest is part of reviewed R; caller input cannot choose a path, digest or TEST
revision. The raw proof is checked again before preparation/migration.

Review the complete deployed-to-target source delta. The existing review contract
is reused at the separate fixed root-owned path
`/etc/social-monitor/release/d5-target-697b86f55-compatibility-review.json`, with its exact
raw digest `sha256:c1c6469cbe3fe023843490386f7a3df3f2aa3a98a237cdd83d7f35d6480c109b`
pinned in R. Leave the historical `compatibility-review.json` intact.
The new file must represent the completed review, including shared consumers.
Do not manufacture review fields from CI success.

Use the separately reviewed exact-file operator upgrade procedure with before
and after hashes. `install.py` remains bootstrap-only. Preserve all admissions,
journals, backups, receipts and previous review/proof files. Keep main at T until
its terminal activation receipt is recorded and its initial observation is
accepted. Keep main at T while the observation is pending or rejected. Merge
the reviewed R normally only after both conditions hold. No new transport is
introduced.

Existing current-main, full CI, archive, latch, backup, runtime-root, worker pause,
writer/unit, snapshot, role and replay checks still apply. The new migration
journal has its own schema and `rollback_qualification` field; it never labels
native image qualification as a database restore proof. Unknown migration
outcomes retain `start-intent` and require the existing explicit recovery path.

After the migration journal reaches `migrated`, resume interrupted activation
with `cohort-migration-activate T CI_RUN`. This reuses the saved admission and its
original per-service base revisions. Initial admission remains restricted to the
original D5 images; repeating it is not the partial-activation recovery path.

## RSS writers and the non-target boundary

This profile replaces only API, intelligence-worker and frontend. It does not
qualify downgrading ingestion/daily-runner or their RSS cursors. Before the first
T write to shared RSS cursor storage, establish every actual writer's image,
entrypoint and mounted code. Retain continuation-aware consumers during cohort
rollback, or keep downlevel writers stopped through their existing service,
timer or task controls. A release lock or daily-run lock alone is not a writer
fence. See [RSS continuation](rss-continuation.md) for the D5 cursor limitation.

Choose the non-target runtime/configuration and required stopped units before
saving the cohort admission, and preserve that admitted state. The existing
non-target snapshot and Compose fingerprint remain mandatory; they do not attest
future one-shot images behind mutable tags, arbitrary bind-source contents or
containerd tasks. Observe those actual consumers separately before enabling
collection.

A later collector rollout, restart, Compose/env change or fenced-unit state
change can invalidate the saved admission and refuse further cohort operations.
Do not rewrite its hashes or reuse an earlier rollback proof for the changed
state. Establish compatible release and rollback conditions for that separate
change before relying on recovery from it.

## Publication-safe rollback

Initial admission requires publication tables to be absent before the suffix
migrations, then present and empty before activating T. Publishing the seven
editions is a separate authenticated product operation after verified activation.
Keep the ordinary publication write admission closed through migration and
partial activation. Verify the actual gateway/client boundary; a source comment
or an earlier read-only observation is not proof that writes are still closed.

After publication, first use normal authenticated withdraw for every active
edition and resolve unknown results. Withdraw erases its payload and source
references transactionally and preserves its receipt/audit. Keep the T worker
available for its normal cleanup. Do not use direct SQL writes, new grants or
role changes to force erasure.

The finite rollback path, while holding the existing cohort lock:

1. Requires a complete global zero census before an availability effect.
2. Journals the exact T API identity and stop intent before one Docker stop with
   a 60-second timeout. The engine may then send SIGKILL. Replay only re-observes;
   it sends no second signal and does not retry the stop.
3. Requires the same API lifecycle to be terminal, non-OOM and normally exited,
   with no API PostgreSQL sessions or prepared transactions. Exit 137 is
   uncertain: cutover is refused and explicit recovery is required.
4. Uses the existing peer-postgres boundary for a fixed READ ONLY snapshot of
   aggregate counts. Superuser visibility is verified so FORCE RLS cannot hide
   rows. No new database privileges or runtime publication authority are added.
5. Rechecks zero active editions, payloads and source references before worker
   drain and each cohort cutover effect. The API remains stopped until the old
   immutable API, which has no preliminary import endpoint, replaces it.
6. Uses the existing worker drain marker, runtime/source guards and three-service
   rollback journal; verifies the restored cohort before a terminal receipt.

An already terminal exact T API uses a distinct `terminal-recovery` branch,
never a graceful-drain assertion. It journals the terminal lifecycle before
disabling that exact container's restart policy without a signal, then requires
unchanged identity, complete zero census and no API sessions/transactions.
Compose restores the normal policy when it creates the old API.

If an exact old API is still present because initial activation never replaced
it, it needs no stop; publication emptiness still applies. An interrupted API
replacement retains its original container ID, forward up-intent and known
created ID in the rollback journal. These facts allow recovery of an absent API
or the exact target API that was created but never started. Current absence or
the recorded never-started lifecycle must be observed, together with zero API
sessions, prepared transactions and publication payloads. Recovery replaces it
with the old image; it does not start the unfinished target API.

After a complete, receipted T activation, a publication may commit between the
first zero census and API stop. If the fresh post-stop census proves this case
and no worker drain or service replacement has begun, the fence records a separate
restart intent and starts that same exact T API once. It verifies the original
cohort, target sources/runtime, new API process and readiness, while retaining
the rejected census and compensation audit. That call still refuses cutover.
Complete ordinary withdraw/reconciliation after API availability is restored,
then request rollback again; a new bounded fence attempt must recheck emptiness.

An uncertain start result is re-observed through the same recovery path without
another start. Unknown stop/census results, exit 137, changed identity or runtime,
and already-started rollback effects never authorize this compensation. The
complete-activation receipt is required; this is not a way to resume an unknown
partial rollout. Do not restart containers or rewrite journals manually to
bypass a refusal.

The native worker case uses empty work. It does not establish erasure of seven
nonempty real editions. The post-publication withdraw, complete census and API
fence are required separately at the actual rollback boundary. Database restore
would be a different recovery mode requiring its own target-bound qualification.
