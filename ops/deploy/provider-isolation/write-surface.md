# Current collection write surface

This is a source-code inventory for the current `current-slot` collection
composition in `scripts/lib/clean-real-day-provider-acquisition.ts`. It is not
a database privilege audit or proof that these are the only possible effects.
Validate it against the deployed schema, SQL grants, triggers, foreign-key
actions and every enabled adapter before authorizing independent writers.

| Write path | Existing scope and isolation issue |
| --- | --- |
| Scan leases (`prisma-scan-lease.adapter.ts`) | Scoped by tenant, workspace and `scanJobId`; expired leases are deleted. This does not fence the other writes or establish source closure. |
| Scan attempts, failure queue, jobs, policies and cursors | The uninstalled draft applies source-admission RLS to attempts, failure queue, jobs, policies and cursors. Job/policy policies hold the admission lock and bind a job to its own policy; their PostgreSQL race cases include a separate policy-only lock check and passed locally on PostgreSQL 17 with a reconstructed schema; PostgreSQL 18 CI is pending. Final reporting has other paths that remain unaudited. Some restrictions still deny legacy shared API and reader roles, including parts of reader-summary recovery. Scan jobs, policies and the failure queue permit the existing privileged system capability subject to tenant policy; remaining control-plane authorities and read access are not deployable. The in-progress draft additionally keys cursors by database authority generation and preserves unverified legacy cursors with NULL generation. Production migration, refetch/rate-limit consequences and rollback remain unverified. |
| Source items (`prisma-source-item-batch-writer.ts`) | Uniqueness and lookups use tenant, workspace, provider and provider item ID, **not binding**. Different bindings for one provider can target the same row. A binding-only policy can reject a legitimate existing item or permit a cross-binding update, depending on its design. |
| Feed and baseline (`prisma-feed-projection.adapter.ts`) | Feed dedupe is unique by tenant, interest and dedupe key, not by binding. A projection can update an existing row and set its binding. Baseline rows identify a feed item rather than a binding. Cross-binding dedupe and row ownership need an explicit transactional contract. |
| Candidate memory (`prisma-source-candidate-memory.repository.ts`) | Normal upserts carry binding and provider; `remember` attempts a bounded workspace expiry purge. The uninstalled candidate policy limits workers to their own admitted binding. A separately granted, bounded expiry-only function uses `SKIP LOCKED` and is tested under a non-reader maintenance role; no production maintenance role or scheduler exists. Without that missing operation, inactive bindings could retain expired records. Audit all owner memberships and SECURITY DEFINER functions before rollout. |
| Engagement (`prisma-source-engagement-projection.adapter.ts`) | Writes snapshots, observations, daily rollups, source items, feed items and baselines. Retention deletes span a workspace. Some rows carry a source-item reference instead of a binding; the authorization join and maintenance ownership must be established for every operation. |
| Conversation (`prisma-conversation-unit.repository.ts`) | Rows carry a binding, but uniqueness is tenant/provider/unit ID rather than binding. An upsert can therefore encounter an existing unit from another binding. |

The disposable full-schema PostgreSQL experiment in
`test_postgres_fence_prototype.py` reproduces the source-item collision: with
binding-restrictive RLS, a second binding cannot read an existing item, an
`ON CONFLICT DO UPDATE` fails RLS, and `DO NOTHING` returns no usable row. The
test exercises the current Prisma schema with a recreated tenant policy, not
the deployed migration history, and does not prescribe a deduplication fix.
The separate scan-CAS prototype now uses a synthetic cursor table with its
own legacy-style conflict key. It does not exercise the real generation-scoped
Prisma checkpoint; the candidate migration tests cover that table separately.

The retained-metric inventory includes binding and catalog authority epochs in
its configuration digest, matching the current Prisma scalar projection. Those
new fields change digests from before the migration and from the earlier raw
SQL projection. Unfinished refresh manifests can therefore be refused as stale;
reconcile them before cutover. The digest does not include the capability
profile epoch. PostgreSQL read/list parity after the full migration still needs
verification.

The runtime attaches tenant/workspace context using the guarded database pool;
that context by itself is not evidence of source-specific authority. A writer
must not be able to choose a wider scope, use the old shared unrestricted role,
or obtain it through role membership. PostgreSQL superusers and `BYPASSRLS` roles
ignore row security, and table-owner behavior depends on `FORCE ROW LEVEL
SECURITY`; all are part of the live grant audit.

The scan control plane currently shares the same runtime connection across
several distinct authorities:

The uninstalled policy now permits the existing system capability on scan
policies and jobs under the pre-existing tenant/system RLS. A disposable
PostgreSQL fixture checks scheduler reads and job insertion after source
admission ends, workspace isolation, and source-role attempts to forge system
context. This reuses a broadly privileged existing capability; it does not
restore ordinary API/relay readers or prove scheduler and outbox atomicity under
the full schema. Source roles must never inherit that capability.

| Consumer | Required operation to preserve |
| --- | --- |
| Monitoring scheduler and dispatch | Read due policies, including the system-scoped due list; create or update policies; atomically enqueue a job and its outbox command. |
| API and summary readers | Read tenant-scoped historical jobs after their source admission has ended; recovery also locks evidence rows. |
| Event relay | Mark an enqueued job failed if publication exhausts retries, tied to the current outbox claim. This happens before a worker admission. |
| Source worker | Write its own attempt and terminal outcome under its active source admission; it must not acquire any control-plane authority. |

The candidate retry claimant ranks eligible jobs within each binding and
orders bindings by their most recent claim in a separate lane-service table. It gives
other sources a place in a batch even when one source has an older backlog.
A new nullable column records claim time; its migration must precede the new
consumer, and mixed old/new consumers do not provide this ordering. A disposable
PostgreSQL test runs the actual claim SQL and checks its existing claim-pair
constraint. A security-definer trigger preserves the lane's claim time when a
delivery is deleted. A claimant first locks a bounded number of eligible lanes
with SKIP LOCKED; a PostgreSQL 17 fixture verifies rollback and that a held
claim does not block another binding, including a batch with a sibling retry.
The claimant also skips a lane whose queued row is locked independently, and
a three-connection test checks that two held claims do not reserve a third
source. These are disposable-database checks, not scheduler or host proof.
The focused fixture also dumps and restores synthetic queue and lane state,
then confirms that its lane trigger still updates the restored state. The
fixture uses a superuser and is not a production restore drill.
Enqueue creates its lane, and migration backfills existing lanes while holding
a write-conflicting lock; its production lock duration needs qualification. Lane rows
can outlive their binding: retention, grants and RLS, multi-lane lock/deadlock
behavior and production load remain unqualified. The query still scans and
ranks the retry backlog. A disposable PostgreSQL 17 EXPLAIN ANALYZE with 100
synthetic lanes and a 10-item claim took about 197 ms for 20,000 rows and
1,163 ms for 100,000 rows before a lane lookup index; an indexed run took about
42 ms and 406 ms. An additional run using the migration index while another
local test ran took about 47 ms and 640 ms. These are local observations, not
production capacity evidence; index build and migration locking are not
qualified for production. It does not isolate a hung handler or connection pool.
The lane grant targets the existing NOLOGIN system capability, not an assumed
application login. A read-only production role inventory found the dedicated
system runtime inherits that capability while the ordinary app and collection
roles do not. The isolated PostgreSQL fixture checks an inheriting worker and
system-context RLS. This inventory is not a complete transitive grant audit or
proof that the deployed scheduler will use the expected connection.
A separate minimal PostgreSQL fixture applies the candidate source-admission
restriction and real tenant functions, then executes the actual claim and
acknowledgement SQL as a capability-bearing dispatcher, including after the
source admission is revoked. A source login cannot assume that capability or
access another source by forging system context. The system capability remains
a broadly trusted dispatcher, not an independently provisioned least-privilege
retry role. Full schema and production role memberships remain unverified.
Full schema, migration rollout and queue-grant validation remain required.

The PostgreSQL 18 weekly-publication CI failure is one concrete example: its
fixture used to insert a completed scan through the tenant runtime without an
admission or matching policy. The candidate denies that write. The fixture now
uses a separate, bounded test-only connection to seed a matching policy and job;
publication still runs as runtime. This does not restore production behavior: the
weekly publication owner reads historical jobs, and production recovery locks
and joins historical jobs and attempts after their admissions have ended. The
recovery connection principal comes from its configured database URL; it must
not be assumed to be the publication owner. Test both principals and their
cross-tenant boundaries against the ordered migration chain before any cutover.
The full PostgreSQL 18 weekly-publication gate reached the real publication
function and failed with permission denied on `scan_policies`. The uninstalled
candidate now permits the existing publication owner to read historical jobs
only in its explicitly set tenant/workspace, without granting it policy-table
access. A private PostgreSQL test checks cross-workspace denial, no publication
writes, retained worker policy locks, and independent-source progress. The real
weekly publication function, its other recovery principals and their complete
privilege boundaries still require the ordered-migration CI gate. Source roles
also need the new invoker policy-lock function in their eventual grant audit.

The restrictive source policy applies to all roles, so adding a permissive
scheduler or reader policy alone cannot restore these operations. Separate
credentials and scoped policy branches or narrowly bounded definer operations
must be designed and tested with the real adapters. Do not grant the shared
runtime or a source worker a scheduler/owner role merely to restore access.

The in-progress cursor change binds checkpoints to the binding, catalog and
profile epochs returned by the database for an authenticated scan role and
its exact admission. Existing checkpoints without verified epochs remain
unassigned; the next authorized scan starts without them. A disposable minimal
PostgreSQL test covers this rule, but the existing full-schema E2E still uses a
shared administrator connection for several scans and must be rewritten to use
separate source logins. Shared-runtime collection and maintenance callers also
need independently scoped authorities. The old worker's conflict key and
untagged cursor operations are incompatible with this schema, so a rolling
cutover cannot be assumed safe. Do not install the migration before those
callers, the full ordered migration chain and a fenced cutover are verified.
The cursor RLS now locks the currently visible source admission even for raw
SQL, so admission revocation waits for accepted cursor statements. It does
not identify an attempt: if an old process retains the same source login and
a new admission is issued, that process can use the new admission through raw
SQL. Process closure or a database-enforced attempt-specific credential is
therefore required before admitting a successor; this policy alone is not a
late-writer fence.
The candidate attempt and failure-queue policies also take the existing
invoker admission lock for their exact binding and job, including raw writes;
the failure queue additionally checks the provider. Source roles need the
minimum admission privileges required by PostgreSQL row locking, which remain
subject to a real grant audit. The candidate lease policy now also locks the
visible admission by its exact job. A disposable minimal PostgreSQL test covers
lease insert/update/delete races in READ COMMITTED and REPEATABLE READ and the
admission-plus-lease create/release sequence. The full Prisma-schema race and
ordered migration chain remain unverified. The candidate-memory policy now
also locks the source admission while preserving the dedicated owner maintenance
branch; its PostgreSQL tests and production grants remain separate gates.
Staged-observation inserts and batch seals now retain the source admission until transaction
end. The inbox BEFORE trigger locks the admission before locking its batch,
matching the insert policy's lock order. A private minimal PostgreSQL 17 test
checks raw batch and inbox inserts against revocation in both orders in READ
COMMITTED and REPEATABLE READ while another source progresses. The full-schema
E2E now also checks that an in-flight staged insert blocks revocation before a
second source stages; it has not yet run on this revision. A minimal PostgreSQL
17 test checks seal and revocation in both orders while another source seals;
the full-schema E2E also exercises a sealer, a waiting insert and a waiting
revocation together, and remains pending. The batch trigger allows sealing only
in READ COMMITTED. Full-schema CI and
broader lock-order review remain necessary. Reusing a source login across
attempts also remains unsafe. A separate disposable SQL API experiment takes the admission
lock before batch operations and denies direct source DML; its tests cover
revocation and seal races. The experiment also binds each synthetic LOGIN to
one immutable admission and job; an old live session cannot borrow its
successor's known ID. A transaction whose REPEATABLE READ snapshot predates
retirement receives a serialization failure when it attempts to write after
the successor is admitted. This is a cursor-only synthetic PostgreSQL test;
it is not evidence that the candidate production policies fence stale sessions.
The experiment uses a broad synthetic owner and does not implement
production provisioning, credential delivery or fencing of other write paths.
The separate uninstalled `attempt-bound-admission-candidate.sql` applies an
attempt-specific admission/job mapping and one-use claim to the candidate
admission policy. A disposable PostgreSQL 17 test applies the actual role,
admission and cursor-policy fragments with a minimal synthetic schema. It
checks a mismatched row, one-use admission, stale snapshot, revocation locking,
a same-job retry with a new login and progress by another source. The newer
uninstalled extension additionally checks the job's tenant, workspace and
binding at registration and every admission access, using a database-generated
job epoch to prevent a deleted/recreated or changed-and-restored job from
reviving an old credential. Its PostgreSQL 17 and isolated PostgreSQL 18 Prisma
fixtures pass; the full schema and lock-order audit remain outstanding.
The minimal PostgreSQL 17 fixture also holds an authorized cursor transaction
while a separate owner connection changes that job's binding. The job change
waits, a different source continues, and the original credential remains
invalid after the binding is restored. This does not exercise the actual
scheduler role, its row policies, or the full production lock order.
An opt-in Prisma lease resolver requests the
identity within the admission transaction; it is not wired into production. A
local isolated-container run invoked that resolver and the real Prisma lease
adapter against PostgreSQL 18 with the relevant candidate SQL fragments and a
minimal synthetic schema. It checked acquisition, release and refusal to reuse
the same credential on source commit `87b21aaf3`. The disposable containers used
local image IDs `sha256:dae47219c5f0b6e73547db1bb45414cb7bf012464e28073cf81fbbe2261ad115`
(Node 24) and `sha256:d4e55489302f9c75af116f3b3147f613e712f07e5eb8dabec82d9147dd0a00e5`
(PostgreSQL 18), a private Docker bridge and
loopback port; its host driver remains an untracked temporary fixture. The
separate Linux CI cgroup run remains pending. Neither run establishes the full
ordered schema or production grants.
This does not cover the full ordered schema, real grants, process closure,
credential delivery, the other write surfaces or safe recovery/cutover. Job
binding alone does not prove that the controller owns a live queue claim.
Existing role registrations and the old adapter are incompatible with this
extension. Do not install or enable it on a shared runtime.
The experiment also does not implement the Prisma stage adapter's complete
replay contract: payload and digest comparisons, encrypted cursor envelope,
fetch evidence and atomic batch construction remain to be preserved. Its
individual calls can commit an unsealed batch, so it cannot replace the
existing adapter or be installed as production authority.
This change is not a complete workflow fence. Admission rows cannot be updated in place, so a
column-level UPDATE grant needed for row locking cannot rewrite their identity;
the candidate also rejects table truncation;
deletion and recreation still require per-attempt authority to be safe.
Raw insert, update and delete races for both workflow tables passed on a
disposable minimal PostgreSQL schema. The corresponding full Prisma-schema
race is included in the contained Linux CI test and has not yet been verified.

The acquisition plan has an explicitly opt-in experimental initial concurrency
of two, with per-binding and per-provider lanes. A synthetic acquisition test
proves that a healthy source can persist while another fetch is held; the default
production path remains sequential. In that experimental mode the actual feed
transaction sets a one-second PostgreSQL lock timeout; a conflict rolls back
the feed transaction and must not advance the cursor. A prior source-item
write can remain committed, and failed admission recovery remains necessary.
The real Prisma/PostgreSQL conflict path still requires verification. This does not isolate a blocked event loop,
shared feed/canonical rows, a saturated pool, the native lock or a hung final
report. Do not enable it until the real concurrent write paths and process and
credential fencing have been verified on a disposable stack.
The main-branch integration also preserves the initialization and unknown-outcome
checks. A recorded failure with a retained admission is marked internally as
not eligible for immediate or readiness retry: a second attempt cannot acquire
that source until separately verified recovery. The local gRPC deadline test
checks that a healthy source persists after one X attempt. This does not prove
recovery of the retained admission or isolate a stuck process.
The private PostgreSQL E2E now includes a real Prisma acquisition with a held
shared feed row: it requires a database lock timeout, no feed or cursor for
the failed source, retained admission, and successful persistence by a third
source. Cursor calls use scoped logins; the other Prisma writes use the shared
test administrator. The test is pending its contained PostgreSQL CI run and
does not prove full worker isolation.
The feed dedupe key is shared by tenant and interest, including across
providers. A disposable PostgreSQL test holds one matching feed insert open,
then verifies that another provider's raw SQL upsert on the same key times out while an
unrelated key commits. The harness passed against a minimal schema; the same
check against the Prisma-generated full schema is included in Linux CI and
remains pending. It does not test the Prisma feed adapter or its retry and
ownership behavior. This is a concrete reason not to enable parallel collection.

The candidate role's authorization must cover inserts, updates, deletes,
upserts and all indirect effects. In particular, prove how an already-committed
source item shared by two bindings remains readable and correctly deduplicated
without allowing either writer to mutate another binding's state. Test both
concurrent and crash/late-write cases. A policy that merely filters `sourceBindingId`
on obvious tables is insufficient for this schema.
