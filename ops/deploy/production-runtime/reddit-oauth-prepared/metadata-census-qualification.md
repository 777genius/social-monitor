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

The PG17 and PG18 inventory pins are derived from `receipt-candidate.sql` on
separate disposable local clusters. The PG18 pin was measured on PostgreSQL
18.7 for macOS; a successful Linux CI run on the exact commit is still needed. Run `python3 ops/deploy/production-runtime/reddit-oauth-prepared/metadata_census_test.py`
with `TEST_POSTGRES_BIN` and `TEST_POSTGRES_MAJOR` to select and require a
particular PostgreSQL installation. A full-tier Linux CI shard runs PG18. The
integration test applies the real migration, verifies the result, and rejects
actual role, membership, existing function, trigger and receipt mutations. The
Q expression test additionally requires the private pinned Q query in the TEST
worktree; it does not prove the native peer transport.

This is **not qualified for production**. The baseline digest
and identity must come from an independently authenticated native custody
boundary; the caller cannot derive them from the incoming observation. The
merged query must be pinned and executed through the existing authenticated
`q_peer` under its lock, with terminal/host provenance checked. The native Q
admission must retain the original identity, effective, settings and guard
checks and compare the derived source and owner expectations exactly. The
existing pre-open CAS must also bind the qualified metadata against concurrent
catalog change. None of that integration, the installer, physical-loss recovery,
or a native operator end-to-end run is provided by this evidence-only component.

A separate `catalog_preopen_cas` emits catalog locks and an exact census check
for insertion into the native transaction before LOGIN. On disposable PG17 and PG18, the
check accepts an unchanged catalog, rejects changed role attributes and holds
locks that make a concurrent role change time out. This demonstrates only those
local SQL behaviors. Its caller must supply the verified `q_owned` result; the
helper does not authenticate its argument. Native dispatch, lock ordering,
production lock latency and concurrency with regular collection remain untested.
The Linux-only native `q_peer` has not been run in this macOS fixture.

The ordinary collector changes its expiration when a slot closes. An optional
collector closure binding therefore permits only that role's expiration to
change from the retained baseline; name, OID and all other role attributes
remain exact. Its expiration must equal the bound value and be no later than
the bound observation time. The caller must obtain those values from the
existing authenticated closed-window proof and retain the existing pre-LOGIN
expiry CAS. Omitting that binding continues to reject any such change. The
binding is not authenticated by this standalone evidence module.

An independent local Linux PG18 inventory observation used the disposable
`postgres:18-alpine` image `sha256:d4e55489302f9c75af116f3b3147f613e712f07e5eb8dabec82d9147dd0a00e5`
without network. After the exact candidate migration, the receipt inventory
hash was `9a470c93e6c10636cbc9ccc6dc9e64a56b8a3e36415033ed5da0d84ca6da563d`,
matching the macOS PG18 pin. Docker Desktop stopped after the readback; this is
one inventory observation, not a Linux CI run or a native admission, q_peer,
writer-lifecycle or recovery proof. The test container remains pending cleanup.
