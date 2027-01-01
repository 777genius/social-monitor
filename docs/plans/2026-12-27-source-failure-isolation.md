# Source failure isolation for production collection

Status: design and acceptance criteria; not installed or implemented.

## Observed boundary

The installed `current-slot` command puts GitHub Trending, Hacker News, RSS,
Reddit and X in one collector process, one generation role, one watchdog and one
native attempt. Telegram uses the same native lock and history gate. The
coordination ledger also blocks every source while any attempt is `UNKNOWN`.
The December 18 failure showed that a single provider's failure can therefore
prevent every later source from starting. The December 27 recovery handles the
observed rate-limit outcome, but it does not isolate an unresponsive process,
a missing artifact, or an ambiguous write.

## Required contract

* A logical collection unit is a specific tenant, workspace, source binding,
  provider and scheduled UTC interval. Each has its own durable attempt and
  outcome. A provider error, timeout, cancellation or ambiguous outcome cannot
  change another unit's status or consume its scheduling opportunity.
* Each concurrently executable unit has independently fenced database write
  authority and process lifecycle. A timeout must stop and verify its exact
  cgroup and database sessions before the authority can be considered closed.
  A timer or watchdog for one unit must not revoke another unit's authority.
  Different names or queue keys alone are not isolation when a shared role can
  still write or when a shared watchdog can close it.
* A possibly committed attempt is retained as `UNKNOWN` for its exact scope;
  it is never retried merely because a lease or clock expired. Other scopes may
  proceed only after their authority is independently proven disjoint. Global
  infrastructure faults and ambiguous authority ownership remain fail-closed.
* A failed or empty provider is reported honestly. Its rows are not invented,
  its cursor is not advanced without committed projections, and successful
  providers' results remain available. Deduplication, tenant boundaries, rate
  limits, provider cooldown and evidence provenance remain intact.
* A shared batch artifact must not be the sole evidence of progress. Per-source
  artifacts and immutable terminal records must survive a process crash. A
  separate read model may aggregate them without granting write authority.

## Migration and verification

1. Inventory the current source bindings, schedulers, role grants, watchdogs,
   backup and restore evidence. Preserve the existing running collector until a
   source-specific replacement is proven and fenced; no duplicate writers.
2. Implement durable source-scoped scheduling and native identity/ownership
   checks. Extend persistence fencing to all source and feed writes, not only
   scan acquisition or a subset of article captures. Bind each watchdog to the
   exact credential generation and process identity.
3. Prove on a disposable stack that one source can fail, hang past its deadline,
   lose its process after a possible commit, or have an invalid credential while
   other sources continue. Cover stale watchdogs, late writes, duplicate ticks,
   restart after crashes between every durable transition, and same-source
   retry refusal. Verify tenant isolation and database contention separately.
4. Verify scoped credentials, rollback and restoration before an incremental
   production cutover. Observe a natural scheduled cycle and public readback per
   source. Preserve and explain any historical interval that cannot be recovered
   from an authorized source; do not fabricate missing posts.

The existing queue and in-memory scan lease are not sufficient by themselves:
the current queue globally gates `UNKNOWN`, and a scan-job lease does not fence
all writes made through the shared database role. Replacing those checks with a
source-name filter or a `Promise.race` timeout would leave late writes and stale
watchdogs able to affect other sources.
