# Historical recovery qualification, 2026-12-29

This is a sandbox candidate, not authorization to install or execute it on the production writer. The production router rejects `historical-reddit`. The checked host snapshot is pinned by `render-preclaim-candidate.py`; the sandbox entrypoint and Dockerfile explicitly prohibit production use.

The sandbox renderer now combines the Reddit policy with a fail-closed guard
against any `executionState` field in prior current-slot artifacts. A local
test exercises all three current-slot policy entry points and checks that
removing each guard is detected. The old pre-rendered files and image evidence
are stale. This is still only a synthetic policy check; production installation
and validation of all retained receipts remain outstanding.
The rendered prior-history loop now additionally requires the Reddit terminal
proof, including the claimed write counts, before accepting a previous Reddit
recovery. A sandbox test runs the complete captured loop with synthetic state,
artifact, role and container stubs; it rejects a hash-valid but inconsistent
terminal and detects removal of this check. The generated sandbox router now
defines a lazy loader for hash-pinned proof helpers, checked before either a
Reddit artifact or prior Reddit terminal is accepted. Synthetic tests reject
missing, changed, symlinked and incorrectly permissioned helpers, and exercise
the full prior loop with the generated loader. Ownership/mode results are stubs
in the local test; real host custody and role/container closure remain unproved.
The generated router still refuses to start historical Reddit collection.
Its sandbox cleanup now supports a Reddit partial terminal only after validating
the artifact, count deltas and pinned helpers; inconsistent counts or an
unclosed role leave a failed/unresolved state without a completion proof. A
fixture runs the captured cleanup with synthetic role, container, database and
watchdog stubs and checks the missing-guard negative control. Aggregate counts
do not attribute writes, and the real closure, crash path and operator remain
unqualified.

The sandbox overlay previously omitted the atomic projection and other changed
runtime modules. It now includes all 23 changed ingestion/collection runtime
files relative to commit `697b86f55a2763362ec7de9653d8e65f960461f6`; a local
contract test checks those paths. This does not establish the base image's
source identity or prove the resulting image's behavior. Older image evidence
is invalid for this overlay; a clean rebuild and source-to-image proof remain
required before any production qualification.
The synthetic image builder copies only its seven named operator-fixture files,
excluding local evidence and other untracked files. Its Linux runner now checks
the image hashes of all 23 changed collection runtime sources before starting
the fixture. The local build-context probe used a stub Docker command; it did
not build or run an image. Linux container verification remains required.
The branch-scoped `Reddit history synthetic image` workflow builds this
fixture from the selected commit and checks the 23 source hashes in the image.
It does not execute the native operator, use production credentials, establish
a trusted base image or authorize a production release.
The synthetic PostgreSQL operator now runs the same rendered cleanup function
as the candidate rather than independently reconstructing it. Its loader,
watchdog and container checks remain stubs; it is not the production operator.

For Reddit, the candidate limits target dates to closed UTC days 2026-12-19 through 2026-12-26 and reports `BEST_EFFORT_PARTIAL`. Search/listing API bounds do not establish complete historical coverage. It suppresses identities already present in the scoped feed and may reuse an unchanged source to restore a missing feed projection. Reuse requires the same binding, canonical URL and publication timestamp; any mismatch fails closed. New source and feed writes are insert-only. It disables the live cursor, enrichment and comment fetch, and fails on ambiguous scope, duplicate identities, unexpected conversation units or a conflicting feed insert. These are local implementation changes, not an installed release.

Historical missing-only modes now use no-op engagement and conversation
projections. Previously an empty engagement projection could run the ordinary
workspace-wide retention purge, affecting other sources. A disposable
PostgreSQL test verifies that old Reddit and RSS engagement rows survive the
historical path and that its live-mode control actually invokes retention.
The Reddit candidate now commits source items, feed items and baseline changes
in one serializable transaction with a one-second lock timeout. A disposable
PostgreSQL fixture verifies rollback on hidden cross-workspace conflicts, lock
timeouts and later projection failure, as well as successful insertion and
repair while an unrelated RSS write proceeds. It uses fixture persistence
adapters. A separate disposable PostgreSQL test exercises the generated Prisma
client, transaction guard and bounded runtime pool under a synthetic non-bypass
RLS role, confirming workspace-scoped visibility, successful projection and
rollback on its P2002 feed collision. The worker connection wrapper and full
production operator are not exercised; this evidence does not qualify production use.

The candidate terminal validator now refuses a report with no inserted or
projected rows, an unknown execution state, or a receipt whose aggregate counts
did not increase monotonically by at least the reported insert/projection counts.
Existing posts in the requested window alone
cannot certify a recovery. Aggregate counts do not prove which writer changed
the data; scoped write evidence and a separate safe terminal for empty results
remain required before use on production.

The scoped lookup now skips a Reddit item only when the existing feed links to
the same Reddit identity, binding, canonical URL and publication timestamp.
A feed dedupe key already used by a
different source or provider aborts the recovery before this fetcher writes;
it is no longer silently counted as an existing Reddit item. Such a conflict
still requires an explicit shared-feed resolution before the affected batch
can complete. The check does not prove full historical coverage or eliminate
concurrent-write races; the existing insert-only conflict guard remains needed.
The database unique key spans tenant and interest, while workspace RLS can hide
a conflicting row in another workspace. The preflight therefore cannot prove
that every unique-key conflict is visible to a production writer.

Verified locally: targeted Jest tests; a disposable, networkless PostgreSQL 18 container exercised the unchanged host fence role SQL, including replacement-OID refusal; `synthetic-postgres-e2e.sh` starts an independent disposable PostgreSQL 17 cluster on a private Unix socket and exercises the real Reddit provider against a synthetic client, scoped lookup, preserved-source/missing-feed repair, new source/feed projection and mismatched-source refusal. The PostgreSQL test uses fixture persistence clients and does not exercise the complete production operator, container entrypoint, provider network, role lifecycle or receipt path. The earlier `image-evidence.json` describes an older source snapshot and cannot qualify the current files.

The reproducible Linux fixture commands are `bash ops/reddit-history-candidate/build-synthetic-image.sh` followed by `bash ops/reddit-history-candidate/synthetic-operator-linux.sh`. Synthetic image `sha256:4d554a0f841afc10df7068b3d01980246007307637e62049eaca48637596a420` includes the retained-source repair and passed the pinned native lock and role SQL, conflicting second lock descriptor, termination of a separate PostgreSQL session, fixture collector, modified candidate cleanup, and state/artifact proof validation, including tampering refusal. This paragraph was updated after that image was built; no executable source changed in that update. PostgreSQL 18 and the fixture process ran without network; fixture dependencies were mounted read-only. The report and persistence clients were synthetic, cleanup was adapted in memory from the pinned router, and watchdog/container checks were simulated; native admission and a real production operator were not exercised. The first attempt exposed that jq 1.6 rejects `$end` as a variable; the validator now uses `$window_end`. The production host reports jq 1.7. This evidence is not production qualification.

The operator fixture additionally checks the pinned native lock from a new OS
process with no inherited lock descriptor: it must be blocked while the first
process holds the lock and acquire it after release. This does not exercise the
production admission, scheduler, watchdog, container lifecycle or crash recovery.

Required before any Reddit production run: construct and review a complete host-contract integration preserving existing history, admission, role, watchdog and replay fences; test success, zero-result, failures and ambiguous writes against synthetic PostgreSQL and disposable synthetic provider/runtime; prove source-to-image and all installed pin/custody bindings; establish a safe terminal for empty/failed collection and a non-replayable receipt; verify live database scope and all source/feed/conversation/cursor side effects. No candidate has passed those gates.

An independent, installed production route was invoked once for X 2026-12-20: record `20261229T093737Z-eb2a4a81-9fa8-4944-88ab-8c41a581e46c`, `COMPLETED_PARTIAL`, collector exit 1, zero rows added, proof present, watchdog inactive, container absent. Its report marks the scan failed and provider unavailable. The provider ledger records nine completed zero-result runs and one failed run; bounded service-log evidence includes rate-limit errors and status 403. The precise cause and recoverability are unproven. Do not replay the date or bypass its ledger. Read-only ledger checks permit 2026-12-21 through 2026-12-26, but available historical results and current absence of 403 are not established. Existing qualified HN/RSS/GitHub/Reddit partition manifests contain no 2026-12-19 through 2026-12-26 partitions.

Read-only month inventory at 2026-12-29 10:42 UTC found no X source items by
published UTC day on December 4–16 and 19–26, and no GitHub Trending source
items on December 8–10 and 19–26. Reddit has at least one source item on
December 1–18 and 27–29, and none on December 19–26; this does not establish
that any nonempty day is complete. Telegram has no source item on December 19.
For the fixed X recovery scope, the installed read-only ledger check allowed
December 4–15, 19 and 21–26, but refused December 16 and 20; UTC-scoped source
and overlapping-scan checks were empty for those candidate days. These checks
do not authorize a run or prove upstream availability. Four-hour X collector
logs still contained lines matching 403/authentication and rate-limit indicators, so
consuming another dated ledger slot without proof of recovery risks losing it.
In the 09:00 UTC hour, the account-event aggregate recorded nine successful
passes with zero fetched items and one failed authentication pass; this is not
proof that any other historical date is unavailable.
The installed GitHub archive manifest has no December 8–10 or 19–26 partition.

A separate sandbox-only receipt experiment records source/feed row IDs and a
transaction ID in a protected table from insert triggers keyed by the synthetic
writer's session-role OID. Its verifier requires one transaction, exact claimed
counts, matching persisted Reddit scope and a nonempty receipt. On an isolated
PostgreSQL 17 cluster, tests reject unrelated writes (including same-scope
Reddit writes), rolled-back transactions, out-of-scope writes, writer access to
the receipt table, modified source rows and multiple transactions. Removing the
source trigger causes the negative-control test to fail. This is only a fixture:
it has no production table or RLS, real collector, host admission or terminal
integration. Installing triggers would require a reviewed migration, privileges,
role-membership and OID-reuse analysis, performance/locking evaluation,
protected attempt registration, artifact binding, crash recovery and rollback.
An empty receipt remains ambiguous and is not accepted. The native route still
refuses historical Reddit. A PostgreSQL 18 container check is configured in the
branch fixture workflow; it is not evidence until its exact-head job passes.

The existing atomic projection test now installs the same synthetic receipt
functions into its disposable Prisma PostgreSQL schema. The generated Prisma
client connects as a distinct LOGIN/NOBYPASSRLS role; the receipt owner is also
NOBYPASSRLS, and its verifier must have the matching workspace context. The
fixture checks source and feed attribution after commit, rejects a different
workspace and a same-scope unrelated writer, denies the writer access to events,
and confirms a later failed projection rolls back its receipt event. This also
passed locally using SCRAM authentication and a randomly generated fixture
password. The implementation still has no production receipt installation,
attempt binding, host verification or release qualification.

The sandbox operator now selects only the fixture collector test that produces
its report. Running the entire suite as the fixture collector also attempted
role-management tests, even though that collector role has no CREATEROLE
privilege. The selected test passed with a separate non-superuser,
non-CREATEROLE login and SCRAM on disposable PostgreSQL 17. This narrows the
operator fixture to its intended test and does not substitute for the separate
full PostgreSQL suite or for running the actual production operator.

The rendered sandbox cleanup and prior-terminal validation now require both
aggregate consistency and an attempt-scoped receipt verifier. Without that
verifier they fail closed; the production route remains disabled. A disposable
PostgreSQL integration connects the shell guard to the actual synthetic receipt
created by the generated Prisma transaction. It rejects a different attempt,
workspace or claimed count and accepts the same receipt after a separate
same-scope writer and a rolled-back projection. The query bridge is fixture-only;
the pinned native operator fixture still stubs that interface, as well as its
watchdog/container checks. This does not provide a production receipt schema,
production verifier, trusted registration, installation, or crash recovery.

The receipt fixture now retains a writer registry separately from immutable
attempt records. A known writer with no active admission is rejected, while a
later attempt can use the same role without replacing the earlier receipt. The
trigger takes a transaction-duration row lock on the writer registry. In a
real PostgreSQL race, admission closure waits for the active writer, rejects a
later write, and a REPEATABLE READ transaction with a stale snapshot cannot
write after closure. A negative control with the row lock removed fails the
race test. This is not a production role-closure proof: the native watchdog,
backend termination, role OID reuse, installation and trusted admission remain
unimplemented and unqualified.

Read-only production inspection on 2026-12-29 found one enabled Reddit binding
in the scheduled tenant/workspace. PostgreSQL 18 has FORCE RLS on source and
feed tables and already installs two `ENABLE ALWAYS` triggers on each. Their
`social_monitor_current_source_guard` accepts only the session login
`social_monitor_collection_v2` with pinned role OID; it rejects other logins,
including an administrator writing directly. That role has SELECT/INSERT/UPDATE
but not DELETE/TRUNCATE/TRIGGER on those tables, cannot create in `public` or
set `session_replication_role`, and was closed with no active backend when
inspected. The role's source/feed guard means per-source login roles cannot be
introduced without a separately coordinated change to that existing guard.

A disposable PostgreSQL fixture now composes an adapted copy of the observed
row and truncate guards with the receipt trigger. It verifies the admitted
synthetic login still records a receipt, other logins are rejected, and the
native ALWAYS row and truncate guards are not bypassed in replica mode. A
negative control removing ALWAYS makes the fixture fail. The synthetic role
name differs from production and this test does not change or fully verify the
production guard, role custody, permissions, concurrency with the live timer,
or any future installation.

To avoid requiring a new production receipt schema, the sandbox candidate can
instead use the existing native exclusive-writer fence: after the attempt's
role is closed and its container removed, `native-writer-guard.sh` checks the
PostgreSQL system/database identity, exact guard function, both ALWAYS
triggers on each source/feed table, role OID and closure, absence of sessions
and memberships, relevant ACLs, and the unique enabled Reddit binding. The
existing count-delta check remains mandatory. This relies on the native lock,
pre-open catalog/role checks, the exact Reddit-only image and entrypoint, and
the root-only credential boundary; it does not protect against a privileged
operator deliberately changing and restoring the database fence while running.
The read-only guard returned `verified` on production on 2026-12-29. On a
disposable PostgreSQL 17 cluster, the same SQL with only fixture identities
substituted refused changed trigger state, role login, grants, RLS, binding and
extra triggers. PostgreSQL 18 CI is configured but not yet observed. The
synthetic native operator still stubs this check; no production mode, installer,
image provenance or crash recovery has been qualified. Existing route remains
closed and an empty result still needs a safe terminal before any backfill.

A separate sandbox-only no-write terminal validator now accepts a successful
best-effort Reddit report with zero source/feed writes only when the before and
closed-after counts are equal, the artifact and state hashes match, and the
native exclusive-writer verifier succeeds. It also accepts an existing historical
feed window, while rejecting a failed or unknown scan, rate limits, another
provider, changed counts and missing native verification. This is partial
attempt evidence, not proof of complete historical coverage. It is not wired
into the native router or installer, and failed/unknown attempts still require
separate safe terminal handling before production admission.

The sandbox-rendered prior-history check now recognizes the no-write terminal
only for historical Reddit, calls that validator, and forbids an automatic
same-day retry even when no data was found. A full prior-history shell fixture
covers the successful partial and no-write paths, changed counts, missing
native verification, role closure and the same-day fence. A negative control
that removes the no-write validator is detected. The production route still
refuses this mode: the real cleanup does not yet publish this state, and its
installation, lifecycle and failed-attempt recovery remain unqualified.

The sandbox cleanup renderer now also publishes `COMPLETED_NO_WRITES` after a
successful partial report only if the collector is quiescent, the native role
and container are closed, counts are unchanged, artifact hashes are stable and
the exclusive-writer verifier succeeds. Its proof retains the artifact hash and
the watchdog remains armed until publication. The cleanup fixture checks zero
writes, changed counts, an unknown result, unavailable fence and role closure;
a mutation removing the count check is detected. This exercises rendered shell
with simulated host lifecycle callbacks only. The production router remains
closed, and failed/unknown attempt reconciliation and actual installation still
need qualification.
