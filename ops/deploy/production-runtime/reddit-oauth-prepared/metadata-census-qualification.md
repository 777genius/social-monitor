# OAuth receipt catalog evidence — TEST only

`metadata-census.sql` observes role attributes, memberships, SECURITY DEFINER
ACLs and effective callers, trigger attachments and receipt schema inventory in
one read-only repeatable-read transaction. `compose_coherent_query` inserts it
into the exact pinned native Q query so that both snapshots share that same
transaction. `verify_receipt_census` checks a trusted baseline digest and cluster
identity, preserves existing role, graph, definer and trigger evidence, and
admits only the fixed receipt owner, two definers and three triggers with the
qualified receipt inventory. `project_q_metadata` derives the source and owner
Q expectations from that validated delta. None of these functions opens a role,
installs SQL or provides authority on its own.

The PG17 inventory pin is derived from `receipt-candidate.sql` on a disposable
local cluster. Run `python3 ops/deploy/production-runtime/reddit-oauth-prepared/metadata_census_test.py`
with `TEST_PG17_BIN` if PostgreSQL is not in the default Homebrew location. The
integration test applies the real migration, verifies the result, and rejects
actual role, membership, existing function, trigger and receipt mutations. The
Q expression test additionally requires the private pinned Q query in the TEST
worktree; it does not prove the native peer transport.

This is **not qualified for production**. The PostgreSQL 18 inventory pin is
intentionally absent and the verifier refuses that version. The baseline digest
and identity must come from an independently authenticated native custody
boundary; the caller cannot derive them from the incoming observation. The
merged query must be pinned and executed through the existing authenticated
`q_peer` under its lock, with terminal/host provenance checked. The native Q
admission must retain the original identity, effective, settings and guard
checks and compare the derived source and owner expectations exactly. The
existing pre-open CAS must also bind the qualified metadata against concurrent
catalog change. None of that integration, the installer, physical-loss recovery,
or a PG18 end-to-end run is provided by this evidence-only component.

A separate `catalog_preopen_cas` emits catalog locks and an exact census check
for insertion into the native transaction before LOGIN. On disposable PG17, the
check accepts an unchanged catalog, rejects changed role attributes and holds
locks that make a concurrent role change time out. This demonstrates only those
local SQL behaviors. Its caller must supply the verified `q_owned` result; the
helper does not authenticate its argument. Native dispatch, lock ordering,
production lock latency and concurrency with regular collection remain untested.
The Linux-only native `q_peer` has not been run in this macOS fixture.
