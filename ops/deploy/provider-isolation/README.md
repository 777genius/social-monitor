# Provider-scoped attempt ledger

This is an uninstalled control-plane building block, not a production source
scheduler or a claim of isolation. It writes only its private SQLite ledger;
it does not run a provider, create a PostgreSQL role, stop a container, or
verify operating-system or database authority. There is no production adapter
for `NativeGuard` yet. A guard that simply returns `True` is a test fake and
must never be used to authorize production work.

Each intent records one tenant/workspace/binding and an exact time window. An
ambiguous intent remains `UNKNOWN` across restart and blocks the same source.
A different source may obtain an intent only when authority labels do not
collide and the native guard independently proves both sides confined. The
ledger records an intent before the effect; it is not itself authority to open
a writer. The native OPEN must revalidate ownership, current role grants,
source scope, process/cgroup identity, deadlines and conflicting live attempts
at the effect boundary. The native terminal verifier must establish exact
attempt linkage, committed/partial outcome and physical writer/watchdog closure.

Before integration, complete the write-surface and privilege inventory in
`docs/plans/2026-12-27-source-failure-isolation.md`. The initial source-code
inventory and cross-binding uniqueness issues are in `write-surface.md`.
Implement and test an
actual native guard, per-source fencing and source-specific process lifecycle,
a safe ledger migration and backup/restore protocol, crash recovery, and a
non-overlapping cutover from the current shared writer. The SQLite file's
private custody is necessary but does not replace those controls.

An existing uninitialized or truncated ledger is rejected, even if an earlier
initialization was interrupted: silently creating a new ledger could discard
an unresolved attempt. A separately fsynced private anchor is bound to the
database identity; a missing or mismatched member of that pair fails closed.
Existing ledgers without an anchor require offline recovery, not automatic
adoption. This detects neither deletion of both files nor restoration of an
older matching pair; independently durable anti-rollback authority remains
necessary before production use.

Run synthetic state-machine and process-race tests with:

```sh
python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_*.py'
```

## Disposable PostgreSQL fencing experiment

The source-isolation E2E runner now uses the Linux lifecycle cgroup keeper for
test commands and requires its drain receipt before cleaning the private
cluster. Unconfirmed test containment or PostgreSQL startup retains the cluster
directory. The integrated cgroup and PostgreSQL runs have not yet been
verified for this change; use disposable workers. Forced supervisor termination
such as SIGKILL can still leave test resources for manual inspection.

`postgres-fence-prototype.sql` and `test_postgres_fence_prototype.py` are an
experiment on a synthetic table, not a migration or a production guard. With
`SOURCE_FENCE_PG_TEST=1`, the test creates its own temporary PostgreSQL cluster,
two unprivileged LOGIN roles and one isolated database, and stops the cluster
afterwards. It requires `psycopg2`, PostgreSQL 17 or later server tools on
`PATH`, and an unprivileged OS account. An explicitly enabled run fails if its
requirements are missing. It does not connect to a configured project database.

The synthetic RLS policy maps the authenticated `session_user` role OID to an
exact scope in an inaccessible authority table. Each accepted write retains a
row-level SHARE lock on its authority until transaction end. Revocation updates
that same row and cannot be acknowledged while a writer still holds the lock.
The experiment verifies that a second role can write while revocation waits,
that late writes and stale repeatable-read snapshots cannot proceed after
revocation, and that setting a session variable or role cannot impersonate the
other scope. It also demonstrates that `NOLOGIN` alone leaves an existing
connection able to write. Run it explicitly with:

```sh
SOURCE_FENCE_PG_TEST=1 python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_postgres_fence_prototype.py' -v
```

A separate synthetic reader principal can call a lock/read function only for
its provisioned workspace; the experiment rejects a forged workspace context,
direct table access and source-role impersonation, and shows that a lock on one
workspace does not block writes to another. The function is deliberately owned
by the disposable cluster superuser and can lock an unbounded number of rows.
It is an experiment, not a production recovery design: principal provisioning,
revocation, query bounds, grants and the real migration chain remain unverified.

The additional `SOURCE_FENCE_FULL_SCHEMA=1` case initializes the same disposable
cluster from the current Prisma schema and tests the actual
`source_candidate_memory` table. It loads the tenant policy functions from
`20260723153000_tenant_row_level_security` and installs the same generic
tenant/workspace policy expression that migration uses for that table. A
synthetic permissive source policy demonstrably permits a cross-binding insert
because permissive policies combine with OR. Replacing it with a restrictive
policy for the two source roles denies that insert, cross-binding updates,
cross-source reads and attempts to change role or spoof system access. An
unrelated legacy role retains its existing tenant-scoped behavior. While a
real candidate-memory transaction holds source A's authority, revocation of A
waits, source B updates its own row, and A's later update is denied after the
revocation commits. Run with a Node binary compatible with the repository and
installed dependencies:

```sh
SOURCE_FENCE_FULL_SCHEMA=1 SOURCE_FENCE_PRISMA_NODE="$(command -v node)" \
  python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_postgres_fence_prototype.py' -v
```

The full-schema experiment also applies the candidate migration to a separate
synthetic database and checks policy-only and job admission locks, independent
progress and denial after revocation. It reconstructs a subset of tenant
policies after Prisma `db push`; it is not the full ordered migration chain or
a production privilege test. PostgreSQL 17 passed this scenario locally before
the Prisma subprocess was moved behind the Linux cgroup keeper; the contained
version still needs Linux CI verification. Full-schema runs require Linux,
cgroup v2 and the keeper's noninteractive privilege setup.

The same test applies a restrictive policy to the real `source_items` schema.
Two bindings then attempt the same provider/item identity, whose unique key
does not include the binding. The second binding cannot read the first row;
`ON CONFLICT DO UPDATE` is rejected by RLS and `DO NOTHING` returns no item.
This confirms that binding-scoped policies alone break legitimate cross-binding
deduplication. A shared canonical-item ownership and per-binding reference or
another explicitly authorized transactional contract is still required.

`postgres-canonical-item-prototype.sql` tests two possible shapes in the same
disposable schema. A security-definer experiment creates one canonical item and
per-binding observations, denying cross-binding writes and preserving newer
observations. Rollback and concurrent duplicate tests expose a key limitation:
the second writer waits for an uncommitted first writer on the shared unique
key. The test confirms an unrelated item can still be recorded, but the waiting
duplicate means this shape does **not** meet the no-source-blocking contract.

The alternative staged inbox keys observations by binding and has no canonical
foreign key or cross-binding uniqueness. With source A's same-item transaction
still open, source B commits its own observation and retains it when A rolls
back. This only proves isolated durable staging; no production materializer,
cursor protocol, feed projection, retention, migration, complete write authorization
or recovery is implemented. Staging success must not be reported as published
coverage or authorize cursor advancement before the missing durable protocol is
proven. The experimental Prisma adapter also records a batch count and digest in
the same transaction as its rows, including for empty batches, and rejects a
replay with added or missing observations. Database triggers prevent inserts after
the batch is sealed, serialize sealing with concurrent inserts for that batch,
and check the declared count. Sealing requires READ COMMITTED so that a stale
repeatable-read snapshot cannot hide a concurrent committed insert. The seal does not prove that the provider returned complete data or that a direct
writer supplied an accurate digest before sealing. An experimental reader now
loads a repeatable-read snapshot and checks the seal, count, digest, row identity,
timestamp and sanitized payload before returning observations. A current source
role can read its own staged batch after the original admission is released;
source, catalog and profile epochs captured by the database prevent reading it
under a changed configuration. Writes still require the exact job admission.
This is tested only with disposable source roles; a separately authorized
materializer, historical-data reconciliation after configuration changes and its
production privileges are not implemented. The scan coordinator has a disabled
experimental injection point that stages sanitized posts after fetch and before
projection; production composition supplies no inbox. E2E injects it into real
Nest workers and exercises two bindings observing the same item and a separate
staging failure. This shadow capture does not replace shared projection or
establish isolation there. The batch now records only allowlisted fetch counts,
provider completeness flags, partial/rate-limit signals, conversation-unit
count and cursor-presence flags; warning text and provider payloads are excluded.
An optional AES-GCM cursor envelope stores base and next cursors encrypted and
binds them to the source, attempt, observation digest, context and evidence.
The test-only worker injects a synthetic key; absent keys fail closed, and a
reader can recover the cursor without advancing it. No production key custody,
rotation procedure, retention/offboarding or restore protocol exists, and the
source process remains trusted not to bypass the adapter. Missing, contradictory
or malformed telemetry stays marked absent or invalid; a provider's completeness flag is still only a report, not
proof that the entire scan can be committed. Conversation bodies, stable retry identity and live article credentials are not captured. An unwired experimental projector now
reuses the actual source-item and feed adapters within one database transaction
for one verified staged post. A local lock timeout lets a conflicting item fail
without blocking a different item; a disposable PostgreSQL E2E checks rollback
on a feed lock, retry, idempotent feed identity and no cursor advance. It records
an immutable, source-scoped per-item receipt in the same transaction as both
writes. The scan coordinator binds a versioned digest of the original projection
scope and query to the immutable batch, without storing the raw query in the
batch; a detected credential makes the context ineligible for replay. The
projector checks the digest even on the first projection and rejects a different
context. For a matching published Prisma outbox command, the experimental
projector recovers only the query fields through a source-scoped database function;
it cannot read the full payload or provider parameters. An absent, altered or
unpublished command fails closed. The authorized projector can see the query
itself, which may be sensitive; the outbox retention and dispatch-authority
contract still requires review. Direct or otherwise unrecorded commands cannot
yet be recovered. The test also injects a receipt insertion failure and checks
all three effects roll back. The receipt
is not independently authoritative: scan and projection now use distinct
source-scoped roles, and a scan role cannot create receipts even if accidentally
granted table access. An authorized projector can still fabricate a receipt for
otherwise valid identities, and later data changes are not reconciled. It has no
completion protocol, complete replay context recovery, conversation/enrichment
workflow, production authority or scheduler;
a caller must not treat its return as proof of a completed scan. A read-only
progress check compares the exact staged IDs and receipt contexts with currently
visible source and feed identities in one snapshot. It reports a missing or
inconsistent reference, never treats an empty response as provider-complete, and
separately marks an explicitly incomplete or backfill-pending provider report.
Even when every item is referenced, it does not certify coverage, enrichment,
conversations, retry identity or a cursor update; those remain separate gates. Both SQL functions use a test-cluster superuser owner and are unsuitable
for production deployment.

`postgres-materializer-prototype.sql` adds a **test-only** materialization
transaction using the actual Prisma `source_items` and `feed_items` schema. It
locks one staged row, creates or reuses synthetic canonical and feed identities,
and records that stage's projected revision in the same transaction. A
conflicting canonical row produces bounded `deferred`, leaving that source's
stage pending while a separate staged item is processed. The tests roll back a
transaction after projection, inject a feed insert failure, retry, and verify
idempotency and that a later source can still be projected. The result named
`projected_in_transaction` is not evidence of commit; only a successful caller
commit makes those changes durable.

This remains an experiment, not an implemented end-to-end solution. A
permanently locked shared identity can still defer that particular item. The
stage overwrites older versions, uses synthetic identity, metadata and dedupe
rules, cannot process newer revisions after a prior projection, and does not
handle a complete scan, cursor, outbox, read-model provenance, observation
retention, service isolation or production credentials. The single synthetic
materializer role and superuser-owned function are not an acceptable rollout
authorization model. No installed runtime uses this SQL.

`postgres-scan-cursor-prototype.sql` explores a separate immutable scan batch
against the actual Prisma source-item, feed and cursor tables. It requires a
fixed item count, seals only a complete batch, records each projection, and
compares the previous cursor before atomically updating it and marking the batch
applied. The disposable test verifies that a failed projection leaves A's
cursor unchanged while B completes; that a transaction rolled back after the
finish call leaves no committed B cursor; and that a stale A cursor cannot
overwrite a newer value or prevent B from advancing. Duplicate item replays
must match exactly, a sealed batch cannot be changed, and an unresolved batch
prevents another batch for that same binding. A newer synthetic observation can
update an existing canonical item and feed, while an older observation remains
in its immutable batch without rolling the read model back. Equal-time content
disagreements stay pending. A held canonical-row lock defers that item while an
unrelated item and another binding project and finish; the blocked batch cursor
remains unchanged until the entire batch is projected. Function results describe the current transaction and must not be
treated as committed until commit succeeds.

This test intentionally rejects empty batches because it has no independent
proof of a successful empty provider response. It is not an actual ingestion
pipeline or migration: the caller supplies the count, observation timestamps
are synthetic and untrusted as production ordering evidence, and the example
does not maintain real content hashes, metadata or provenance. Fetch completeness,
provider evidence, scan-attempt linkage, source process and watchdog fencing,
lossless production content revisions, real deduplication, retry classification,
cursor recovery, role provisioning, privileges and retention remain unresolved.
The synthetic materializer role and superuser-owned functions are not deployable.

## Scan cursor admission

A worker scan supplies its durable source admission when saving its cursor. The
Prisma writer locks that exact admission in the same statement as the cursor
upsert, and fails if the source, job, provider or admission does not match. In a
disposable PostgreSQL test, revoking A's admission makes its waiting cursor write
fail while B writes independently. A second test pauses a real scoped worker
at cursor persistence, removes its synthetic admission, and verifies that the
worker cannot advance its cursor while another source succeeds. The admission intentionally does not expire and requires
separate verified recovery. Untagged legacy/maintenance writes still bypass this
application-level guard, and source-item, feed and other writes are not fenced
by it. Old writers, process authority, grants and production cutover therefore
remain unresolved; do not treat this as a complete writer fence.

## Scan source-item admission

The worker now passes its source admission to native post persistence. Prisma
locks the exact admission in the same transaction as the source-item batch and
rejects items whose tenant, workspace or binding differs. Legacy article
initialization and article reservation/completion also check the admission for
worker scans. Tests on a private PostgreSQL cluster hold A's admission lock
while B writes, then verify A cannot write after revocation; a separate scoped
worker test pauses A after fetch and confirms B completes while A is rejected.
Legacy calls without scan context remain unguarded. Shared canonical source
identities and the feed can still be updated across bindings or block one
another; this guard does not isolate those writes, fence old processes, supply
recovery, or make the candidate migration deployable.

## Scan feed admission

A worker scan passes its source admission to feed projection. The Prisma
adapter locks that admission in the same transaction as feed and baseline
writes, and fails closed if it is missing or mismatched. In a disposable
PostgreSQL test, a blocked A admission does not prevent B's independent feed
write; after revocation A cannot write. A separate scoped worker is paused
between source persistence and feed projection, then rejected after its
admission is removed while B completes. Tagged engagement projection also locks
the admission in each metrics chunk and its separate retention transaction. A
disposable PostgreSQL test checks that B updates its metrics while A's admission
is blocked, and A cannot update after revocation. The test also compares A's
existing engagement snapshot, observations and daily rollups before and after
revocation while confirming new B records are persisted. Tagged conversation
projection also checks admission in each transaction that writes a unit and
its baseline; unit tests exercise rejection and repeated checks. A disposable
PostgreSQL race case is included but has not yet been run for this change.
The draft workflow schedules the disposable PostgreSQL isolation runner on
backend unit shard 1 for full, non-draft checks; workflow-contract tests reject
omitting it. This workflow change has not yet run in CI.
Untagged writers and other metadata paths
remain outside this guard. Shared feed, conversation and canonical source
identities can still block or modify each other; retention
can affect the whole workspace even under a valid source admission. Physical
fencing, reconciliation, production roles and rollout remain open.

The uninstalled migration additionally restricts scan jobs and policies to a
source's admitted scope, with job-to-policy binding and admission row locks.
An explicit owner exception supports controlled recovery; ordinary scheduler,
API and retry authorities are not yet designed. A disposable PostgreSQL test
for cross-source access and revocation is included but has not yet run. The
policies must not be deployed until that test and production grants, owner
membership, scheduling and recovery have been independently verified.

The PostgreSQL 18 weekly-publication contract on candidate `eeb42da` failed
when its tenant-scoped runtime role inserted a `scan_jobs` fixture: that role
has neither the new helper privilege nor a source admission. The fixture also
uses a policy ID without a corresponding policy row. Granting the helper alone
would not make that write valid. Seed historical evidence under a narrowly
controlled fixture authority, and separately design and verify scheduler and
reader authority before any rollout; do not grant the shared runtime an owner
exception to make this test pass.

## Retry claim acquisition and renewal

Retry acquisition uses one atomic `FOR UPDATE SKIP LOCKED` statement, with a
fresh database-generated token per row. A locked row no longer blocks another
available retry in the tested PostgreSQL scenario. An invalid source query is
counted without logging its payload and remains claimed until expiry while
healthy rows are returned. Concurrent acquisition and stale-token behavior are
also checked on disposable databases. PostgreSQL time governs acquisition and
expiry; renewal, acknowledgement and rejection check expiry after obtaining
the row lock. E2E holds a row lock until the claim expires and verifies all
three stale operations leave it recoverable. A caller clock ahead of PostgreSQL
can conservatively reject renewal. This does not isolate table-level locks,
exhausted connections or permanently malformed entries. It does not fence
writes already performed by a worker after its retry claim expires; deployment
and production grants are not verified.

Before starting a claimed retry, the worker revalidates ownership; a failed
check skips the handler and leaves the entry recoverable. Retry claims are
renewed with a bounded pool of two operations and at most one in-flight
renewal per source binding. In a disposable PostgreSQL test, a row
lock blocks source A's renewal while source B renews and releases its claim,
and a stale claim token cannot alter B after it is reclaimed. This reduces coupling but is
not a general isolation guarantee: the queue tick still waits for stuck work,
two distinct blocked renewals can occupy both slots, and a shared database pool
can itself be exhausted. The production
rollout and pool sizing for this change are not verified.

## Experimental queue concurrency

The queue drain can experimentally run up to four different source bindings in
one batch with `INGESTION_SCAN_QUEUE_DRAIN_CONCURRENCY`; the default remains one.
Two commands for the same tenant, workspace and binding are serialized within
that worker. An E2E stalls one synthetic provider in the real queue loop and
checks that a second binding is persisted, projected and acknowledged first.
This is not full source isolation: a stalled command keeps the batch and its
retry claims open, preventing the next tick from draining further work, and a
finite set of occupied lanes can prevent other sources from starting. Source
ordering across workers, shared canonical writes, resource budgets, process
fencing, shutdown and production pool sizing are not solved by this setting.
Do not enable it in production until these are addressed and the actual broker,
retry queue and production-equivalent database gates have been verified.

A stalled startup batch also delays installation of the poll timer, so a healthy
source arriving after that batch was acquired cannot start even if a concurrency
slot appears free. Simply allowing overlapping polls is unsafe with the current
RabbitMQ reader: failed delivery cleanup can close the shared origin channel and
cause the broker to redeliver other, still-running handlers. Any replacement must
coordinate custody for all deliveries on that origin, including acquisition and
shutdown, and fence database writes after broker-initiated disconnects. A local
channel guard cannot prevent an external broker disconnect.

## Provider initialization failures

The collection composition constructs each provider when first requested. A
constructor failure is recorded as an unclassified, non-retryable failure for
that source without exposing constructor details. Nest composition also defers
Reddit token client creation until that client is used. Synthetic tests cover a
rejected Reddit OAuth URL, worker startup, the resulting failure metadata and a
later successful source. This does not isolate a hanging provider or establish
per-source process and database authority. These changes are not deployed.

## Unresolved worker cursor race

The worker regression at `test/e2e/source-cursor-race.e2e-spec.ts` pauses one
synthetic fetch, attempts a second scan for the same binding, and requires a
different binding to complete. In-memory execution now passes: its adapter holds
a process-local source admission until the exact handle is released, without
assuming that lease expiry means the operation stopped. It rejects the
overlapping scan; the test retries after the first actually completes. This is
not a distributed fence. The Prisma adapter has the separate experimental
admission described below. The in-memory worker regression is included in the
mandatory `check:collection-outage-lifecycle` command; the PostgreSQL case
remains opt-in and does not run without its disposable-database configuration.

The draft adds a separate, non-expiring `source_scan_admissions` table with
unique source and job scopes. Admission and ordinary job lease are created and
released in one transaction; an unverified failure retains the admission. On a
disposable PostgreSQL 17 schema, after applying the new migration, the worker
cursor-race E2E passes: the overlapping job is refused, another source proceeds,
and another worker instance cannot reclaim a failed source merely by waiting
for the ordinary lease to expire. A failed job-lease insert rolls back admission,
and a missing job lease makes release fail while retaining admission. The test
uses a privileged synthetic database user for the worker run. A separate
process with a non-superuser synthetic role tests the migration's restrictive
role-bound policies on the admission and job-lease tables: another source's
rows within the same workspace cannot be seen or deleted, spoofing a source
setting has no effect, and role revocation waits for a transaction holding its
authority row. The role map is private and uses both role OID and name, plus
the exact provider. Each admission validates that provider against the active,
non-deleted binding and live source catalog, and retains SHARE locks on those
authority rows until transaction end. Security-relevant binding, catalog and capability-profile
changes generate new database-controlled UUID epochs: restoring an old value
cannot revive a stale role or activate a previously provisioned stale role.
A source cannot stage an observation or candidate-memory row under another
provider. The disposable E2E checks config changes and reversions, stale
repeatable-read snapshots, paused bindings, a blocked concurrent harmless
catalog edit, and B progressing while A holds compatible authority locks. No
automatic role rotation or admission recovery exists, and other authority
surfaces, including credential updates, are not yet covered. Its
candidate lifecycle requires an initially inactive role, permits only one
active role per source and purpose (scan or projection), and irreversibly retires an old role on deactivation;
identity rows cannot be updated, deleted or truncated through ordinary DML.
The synthetic test holds an old session open during rotation, rejects role
reactivation and confirms that activating a new role does not restore the old
session's access. A further disposable PostgreSQL E2E runs actual Nest ingestion
workers in distinct OS processes and login roles. While A is paused in fetch,
a second A job is refused and B writes its feed item and cursor. It then kills
A after a feed projection committed but before its cursor advances: A's durable
admission remains, a repeat A is refused, and B completes another scan. The test
uses broad table grants but adds restrictive policies to cursor checkpoints,
scan attempts, failure-queue rows and candidate memory in addition to admission
and job leases. A's role cannot read or alter B's cursor, attempt or candidate
memory, nor forge B's attempt or failure row. Revoking A's role also denies its previously opened connection
access to A's guarded workflow rows. These checks do not fence source, feed or
other tables, establish cgroup/watchdog closure, or reconcile A's admission.
The restrictive policies still deny unscoped API and most control-plane roles.
For the failure queue only, the system capability may claim and acknowledge
under the existing tenant policy; a minimal PostgreSQL test runs the real claim
and acknowledgement SQL after source admission closes, and checks source-role
impersonation and cross-source denial. This capability is broadly privileged; a
separate least-privilege retry authority and production provisioning remain
unimplemented. The candidate-memory policy
prevents a worker from clearing other bindings' expired records; a separate
SECURITY DEFINER function can delete bounded expired rows without reading their
payloads, skipping locks. The test verifies that a separately granted synthetic
maintenance role cannot read the table, that worker roles cannot invoke the
function or assume the schema owner, and that in-flight renewals and unexpired
records survive cleanup. The maintenance principal, scheduling, production
owner-membership and SECURITY DEFINER privilege audit are not implemented; the
policy must not be deployed without them. The tests apply the new
migration and selected existing tenant policy functions, not the complete
migration history or production grants. Run the opt-in worker E2E with Node 24,
PostgreSQL 17 tools on `PATH`, and repository dependencies installed:

```sh
python3 -B ops/deploy/provider-isolation/run-source-isolation-e2e.py
```

An uninstalled `source_observation_inbox` and Prisma adapter also stage
sanitized per-binding observations with append-only worker policies. In the
same disposable E2E, B stages an item while A holds an uncommitted insert of
the same provider item; B commits independently and survives A's rollback.
An identical retry is accepted and a conflicting replay rolls back the whole
batch; retries must retain the same observation time. The staging entrypoint
strips fetch-only fields and sanitizes stored URLs, text and metadata, but the
adapter itself trusts callers to provide sanitized observations. The worker's
experimental inbox injection is disabled in normal composition. The inbox has no
provider-completeness or cursor-commit protocol, production materializer,
authorization/retention worker, offboarding or tested restore; staging does not
mean the item is published. The draft also keys cursors by binding and provider.
Because the historical provider for an existing cursor cannot be established
from current configuration, migration preserves it with a NULL provider and
new scans do not consume it. This can cause provider refetch and requires a
reviewed production migration, replay/rate-limit plan and rollback. An E2E
checks A/B/A scans and retains a synthetic legacy cursor without assigning it. Its stored content is
user data and must not be deployed without those controls.

The runner creates and verifies its own private local cluster and does not use
an existing application database. PostgreSQL cases are otherwise skipped when
their explicit test configuration is absent. The prior in-memory and Prisma
reproductions do not establish that this race caused the December incident.

Merely comparing the cursor at the end is insufficient: source, feed and other
writes can already have committed before that comparison. This admission is
not a complete writer fence: role provisioning and one source identity per
process do not exist; legacy workers cannot operate under the new restrictive
policies; shared role and cross-binding write paths remain on source, feed and
other tables; and source-scoped
physical closure and recovery are not implemented. It deliberately retains
**every** source admission after an error, including a transient provider error,
so that source cannot resume without verified reconciliation. There is no
reconciliation implementation here. Existing workers must be drained and
physically fenced before a cutover. After backup restoration, independently
fence every pre-restore writer and rebuild role-to-OID mappings before trusting
restored admission state. The append-only role lifecycle also prevents a normal
logical restore from directly inserting active or retired mapping rows. Binding,
catalog and profile insert triggers also assign fresh epochs during a logical restore.
A separately authorized, fully fenced restore mechanism and evidence review are
not implemented.
The migration is intentionally incompatible with
unmapped runtime roles and could halt current workers. Production role grants,
safe provisioning and rotation, retention operation, rollback and restore must
be verified. Do not deploy or merge the draft as a complete repair.

This uses `prisma db push`, not the migration history or deployed grants; it
recreates the relevant tenant policy on one table, not every production policy.
The unscoped legacy role remains able to write across bindings by design in
this experiment. A production cutover would need to prove scoped roles cannot
assume that authority, and ensure old shared writers cannot overlap the new
writers. This test passed on a disposable PostgreSQL 17 cluster.

These checks cover only a subset of the actual schema. Production currently
has tenant RLS, shared deduplication keys, triggers and multiple related write
tables. Adding permissive policies beside existing policies can silently widen
access, and mapping rows by source alone cannot solve cross-binding deduplication.
Before any real use, design and audit all policies, row ownership and grants;
prove session identity and role lifecycle, transaction and watchdog closure,
RLS behavior under the existing policies, concurrent writes, failure recovery,
and migration/rollback on the actual schema. A blocked revocation is not closure.

## Candidate capture-role preparation

`source-capture-role-provisioner.ts` prepares an already-created login for one
published scan command and a distinct preassigned admission UUID. It rejects unexpected existing table, column,
sequence, schema or security-definer privileges, role settings and live
sessions; grants only capture staging, lease and cursor-read permissions; and
records an inactive job-bound role scope in one transaction. A lost commit
acknowledgement is reported as an unknown outcome rather than retried blindly.
The caller must exclusively own the database connection. The preflight is a
snapshot, not a fence against concurrent administrative changes or logins.

The disposable PostgreSQL 17 process fixture tests denial of pre-existing
privileges, settings, unsafe functions, live sessions and a missing command,
then runs two separately authenticated capture processes using the prepared
roles. Each worker resolves its admission UUID from its authenticated database
role, and a duplicate admission assignment fails atomically. It does not
create or protect real credentials, claim a queue delivery,
activate a production role, isolate a cgroup, close PostgreSQL sessions, or
qualify the production schema/grant inventory. No production path calls this
candidate; the native controller must prove those properties and revalidate
scope before activation.

An admitted source scan scopes engagement retention to its source binding.
The disposable database test ages both sources' observations and rollups beyond
the retention windows, verifies the active source is cleaned and confirms the
other source survives. Records with no active source still need an independent
maintenance authority before production enablement.
The admitted engagement path also checks the source binding before changing an
item and restricts feed refresh to that binding. The PostgreSQL fixture rejects
a foreign-source sample and verifies a shared item's other feed stays unchanged.
GitHub repository history now locks the same admission and source item in its
transaction. A shared snapshot is immutable to admitted scans: an exact match
may be reused, while conflicting observations roll back. The disposable test
checks both cases, revocation and independent progress; it does not qualify
the production permissions, process lifecycle, or migration/cutover.

Bound roles also capture a database-controlled job generation. Changing the
job status or authority, or recreating its identifier, invalidates that role;
the disposable fixture exercises cancellation, re-enqueue and identifier reuse.
Terminal status changes therefore require a privileged controller to reconcile
the admission after the worker has closed; that controller is not implemented.
