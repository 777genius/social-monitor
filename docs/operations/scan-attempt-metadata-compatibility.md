# Scan-attempt metadata compatibility

Issue [#831](https://github.com/777genius/social-monitor/issues/831) records an old-writer incompatibility in `20261130130000_scan_attempt_failure_metadata`. A failed attempt can carry diagnostics that the older application does not know to clear when moving it to RUNNING or SUCCEEDED. The existing CHECK correctly rejects that inconsistent row.

The additive `20261204110000_scan_attempt_legacy_metadata_compatibility` migration installs a small invoker trigger. When leaving FAILED it clears inherited, unchanged failure metadata. The CHECK and published migration history stay intact; newly supplied invalid metadata is still rejected. The trigger does not update other rows, grant runtime privileges or execute external work.

## Release and application rollback

1. Reconcile the failed activation and current cohort using the existing supported release mechanism. Bind the exact target image, source, migration history, current CI and actual writer roles, including finite containers and mounted implementations.
2. At a verified 113-migration starting history and matching catalog with no `scan_attempts.failure_metadata` column, the new nullable column starts as SQL NULL. Actual D5 (`d5e94b4264112583235b42fe2fd9fa1450b2af50`) writers that omit `failure_metadata` preserve that invariant between the two metadata migrations. This is reasoning from the checked SQL and writer implementations, not a concurrent-DDL result or a blanket claim about every process carrying a D5 image label. Keep metadata-capable target writers and unknown writers off until both migrations have committed and the validated CHECK and enabled trigger are verified. For mixed, unknown or partially applied state, reconcile first and coordinate the affected writers as needed.
3. Assess current transactions, lock holders and acceptable DDL latency before applying the migrations. The existing release lock excludes competing release commands; it does not drain application writers. Verify metadata-bearing old/new transitions under the actual target roles before resuming coordinated writers. Do not automatically retry a failed migration or reuse the historic exact-transition pins or restore receipt for this target.
4. For an authorized application rollback retain the compatible schema and its trigger. Do not restore an old whole-database backup to undo this additive column: later writes must be preserved.

The first metadata migration sets no `lock_timeout`; the compatibility migration
sets five seconds for its own transaction. That is not a five-second bound for
the full migration sequence. PostgreSQL 18 takes `ACCESS EXCLUSIVE` for this
column/CHECK addition, `SHARE UPDATE EXCLUSIVE` for the separate validation,
and `SHARE ROW EXCLUSIVE` for trigger creation; their conflicts explain why
transaction duration and writer activity still matter. See
[ALTER TABLE](https://www.postgresql.org/docs/18/sql-altertable.html) and
[explicit locking](https://www.postgresql.org/docs/18/explicit-locking.html).
The historical migration SQL and its hashes remain unchanged.

This repair does not itself close #831, authorize activation, prove backup restoration or qualify other application changes. Disaster recovery remains a separate obligation with current backup/cutoff evidence.

### Writer and cohort coverage

The existing release cohort replaces `api`, `jev-intelligence-worker` and
`frontend`. Scan writers can also run in ingestion-worker and finite
daily/rolling/Telegram collection containers. Inventory the actually enabled
processes and timers; their presence in source is not evidence they are running.
The summary execution pause does not stop the intelligence worker's cleanup
loop. Before removing the last cleanup-capable worker after publications exist,
apply the withdrawal/physical-erasure condition in the
[publication runbook](preliminary-summary-publication.md).

Reuse the native outbox SIGKILL/redelivery and controller/journal tests. The
image TEST below covers paused old/new/rollback worker bootstrap and drain;
active-job recovery and a combined interrupted-cohort rollback on the expanded
schema remain separate qualification. Keep generation paused when the release
keeps it paused; do not make live model calls or a new general restart framework
prerequisites.

## Regression boundary

The mandatory isolated PostgreSQL gate applies both committed migrations and reproduces the old writer failure before applying the correction. It checks old/new RUNNING and SUCCEEDED transitions, competing writers, CHECK preservation and cross-workspace isolation.

The legacy repository fixture retains the actual `d5e94b4264112583235b42fe2fd9fa1450b2af50` implementation (blob `1d7b8e8fd4f7887ac3fb9a05a00f211c38fc05be`), with imports relocated. Both writers use the current generated Prisma transport in this fixture. It proves compatibility of the old repository's update shape, not the complete old generated client or deployment image. The test uses a role without superuser, BYPASSRLS or system capability.

Tests and rollout checks must be recorded after execution; this document is not a PASS receipt.

## Local SQL supplement — 4 December 2026

An owned disposable cluster used official PostgreSQL 18.7 Debian packages,
verified against signed PGDG/Debian package indexes. The current Prisma schema
was converted to SQL without a database connection. PostgreSQL's documented
standalone mode executed that DDL and the two committed migration files without
changes. It reproduced the omitted-metadata UPDATE failure before repair, then
checked legacy RUNNING/SUCCEEDED transitions, explicit SQL NULL from the current
write shape, retention of diagnostics while FAILED, rejection of arrays/JSON
null/new nonfailed diagnostics, and the validated CHECK/enabled trigger. All
seven SQL execution stages completed without PostgreSQL ERROR, FATAL or PANIC;
the final assertion marker was observed.

The inspected source was `decfb971bb5348160845b584d48d9a2489293513`. The schema
SHA-256 was `b3f9cedd8c9eb9d122c96f16259ccd75364eb9da3f3bb456b49ec6772db3d7f2`;
the original migration hash was
`31867142162d18db52af155c34d10e813d078aa20ad7f7742c3d1376d048756f`, and the
compatibility migration hash was
`1ea6c70ba09389da74a7fdf4bd43bcad3e99b2229743c55422e602b1e04a86f5`.

This is a SQL supplement only. The executor rejected creation of the server's
owned Unix socket with `Operation not permitted`; the server exited, and no
alternate network path was used. Standalone PostgreSQL has implicit superuser
powers and no realistic client concurrency. Consequently this run does not
qualify the archived repository/current Prisma fixture, authenticated roles or
RLS, concurrent writers, RabbitMQ, the full native CI gate, or either deployment
image. Those existing qualification requirements remain open.

## Actual image compatibility TEST

`scripts/ci/image-schema-compatibility.mts` exercises the four-migration delivery
delta on disposable PostgreSQL 18. Use two separate clean checkouts: **R** holds
the reviewed TEST runner and its Python helpers; **T** is the exact target source
bound to the qualified candidate directory. Supply genuine old image bytes bound
to current read-only runtime evidence. An old source SHA or rebuild is
insufficient. A new export of the same immutable image is allowed; record that
export's actual hash.

Prepare an absolute-path JSON input outside both checkouts with exactly three
top-level fields:

- `test_source_sha`: the full 40-character commit SHA of clean R.
- `old`: `sha`, `ci_run_id`, `image_id`, `archive_sha256` and `archive`.
- `target`: `sha`, `ci_run_id`, `image_id`, `archive_sha256`, `manifest_sha256`
  and `directory`; `sha` must equal clean T's HEAD.

Archive and directory paths are absolute; digests include `sha256:`. Use the
existing candidate manifest/phase identities, not example values. Preload those
exact images and the PostgreSQL/Redis digest pins from
`candidate-runtime-contract.mts` on an ordinary dedicated TEST Docker daemon.
This runner never builds or pulls.

```sh
node /absolute/clean-test-code-R/scripts/ci/image-schema-compatibility.mts \
  --source /absolute/clean-target-T --inputs /absolute/inputs.json \
  --test-directory /absolute/TEST-image-schema-run \
  --docker-host unix:///run/docker.sock
```

Create the empty output directory with mode `0700` outside both R and T. Supply
the daemon's real canonical Unix socket explicitly; no default context, remote
endpoint or socket alias is used. The runner verifies archives and full history,
retains an actual old Prisma connection across migration, observes old/new row
lock contention, checks metadata/CHECK/RLS, and restarts the old API on the
expanded schema. Each process uses its own image's compiled code and Prisma.
The first-ten-migration bootstrap mount contains matching historical SQL only.
No current application implementation is mounted into the old image. The
retained connection and post-migration row contention do not test writes
concurrent with DDL or establish a production migration latency bound.

The v2 proof also covers three separate packaged intelligence-worker processes:
old, new and old-image rollback, all with summary execution paused and globally
empty work tables. It requires bootstrap observations, the exact process's
SIGTERM module-drain marker, bounded observed pool sessions and
`sessions_absent_after_exit`. Session absence is observed after the process has
exited; it does not establish that the worker called `pool.end()` during drain.
The new worker must also complete an empty preliminary-publication cleanup. The proof
binds R's commit and runner/helper hashes separately from T and both images.

Only `proof.json` with schema `social-monitor-image-schema-TEST-v2`, after all
cases and verified cleanup, records success.
`progress.json`, absent inputs and contract-test PASS do not establish native
image qualification. This TEST does not qualify active-job recovery, interrupted
cohort rollback, nonempty publication erasure, provider readiness, production
roles/authority or backup restoration. Native execution needs the actual bytes;
the existing CI automatically runs its offline contracts and strict TypeScript
check without making missing old bytes a merge condition.
