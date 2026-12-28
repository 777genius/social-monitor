# Current-slot rate-limited coverage regression

The retained 2026-12-18 current-slot attempt shows an X scan with `status=failed`,
`failureKind=rate_limited`, no rows from that scan, and 79 previously visible
items in the same day. Window-proof recomputation reports `coverageState=degraded`.
The deployed outage classifier accepts `partial` and `unavailable`, but rejects
this valid `degraded` state. That prevents partial closure and leaves the shared
prior-history gate blocking all sources.

`provider-degraded-coverage.patch` is a **candidate**, not an installer or a
complete source-isolation solution. It accepts `degraded` only for a typed rate
limit with a positive integral event count, existing exact retained-window/SLO
count equality, and explicit partial coverage. The existing failed-scan zero counts remain in force. Three to five failed scans
can close only when each has an explicit typed provider failure; the old policy
for one or two failures, including its `unknown` handling, remains unchanged. This is a
partial outcome, not a successful X scan or proof of coverage. The patch also
updates the directly observed router, physical guard and authority-stage hash
pins; other runtime lineage/coordination requirements must be checked before any
installation. It does not reconcile existing attempts, change schedules, or
make separate providers independently durable.

The verifier requires four exact preimages in one directory, named
`policy-before.sh`, `router-before.sh`, `physical-before.py`, and `stage-before`:

```sh
python3 docs/operations/collection-20261218/test-provider-degraded-coverage.py /path/to/policy-before.sh
```

It applies and reverses the full exact-hash patch in a temporary directory,
checks syntax and runs synthetic positive and negative cases across all five
providers. On the captured 2026-12-27 preimages the verifier passed. A separate
read-only check against the retained incident report returned failure with the
old policy and success with the candidate. Those checks alone do not establish a production rollout, recovery, provider
isolation, or end-to-end health.

The cross-boundary synthetic lifecycle regression additionally invokes the
patched generic outage classifier, binds its artifact digest into a main terminal proof,
records the partial result in the real SQLite coordinator and checks that a
subsequent Telegram ticket can be claimed. It also checks that altered evidence
leaves the ticket `UNKNOWN`. Its native closure observations are test fakes;
it does not exercise actual provider processes, database writes or watchdogs.
By default it applies the actual patch to a checked-in synthetic wrapper around
the exact generic outage-class preimage, so these cases run in CI. To exercise
the complete captured policy instead and check that the wrapper's relevant
preimage matches it, set `COLLECTION_POLICY_PREIMAGE`:

```sh
COLLECTION_POLICY_PREIMAGE=/path/to/policy-before.sh npm run check:collector-coordination-native
```

The default wrapper does not exercise other native policy branches. Only the
separate full-preimage run covers their interactions.

`npm run check:collection-outage-lifecycle` also runs an ingestion-worker E2E
case with isolated in-memory stores. An additional opt-in case exercises the
same failure and healthy-source workflow against Prisma and a disposable local
PostgreSQL cluster. Set `SOURCE_ISOLATION_TEST_DATABASE_URL` to a loopback URL
for a `test_source_isolation_*` database and `SOURCE_ISOLATION_TEST_PG_ROOT` to
its private `/tmp/TEST-source-isolation-pg.*` cluster root. The test validates
the database name, port, directory custody and server data directory before it
inserts uniquely scoped synthetic rows. Without both variables this case is
explicitly skipped. It passed locally on PostgreSQL 17 using an empty database
initialized from the Prisma schema. It also injects a projection failure after
source-item writes and checks that the next source writes and advances while
the partial source's cursor remains unchanged. That setup does not install production
RLS or prove production migration history, role fencing or hung-process isolation.

The separate `provider-reconciliation-cascade.patch` includes the native policy
and coordinator proof changes together with their observed hash cascade. It is
verified forward and backward with `verify-reconciliation-cascade.py` against
nine explicit captured preimages. `install-cascade.py` is a guarded candidate:
it stages exact bytes under the native lock, records preimages, verifies native
admission, rolls back caught errors, and supports an operator-initiated rollback
from a durable marker after interruption. The tests use synthetic files; two
additional tests use the exact captured source bytes in synthetic paths.

On 2026-12-27 the exact cascade was installed under the native lock after a
verified offsite differential backup and separate disposable logical restore.
Native admission passed after installation. The 2026-12-18 attempt was reconciled
as partial, its bound coordinator ticket became `PARTIAL`, and a single current
slot completed `COMPLETED_PARTIAL` with the next timer active. The public reader
returned 305 posts for 2026-12-27 from Hacker News, Reddit, RSS and X during the
observed run. These observations prove current collection and public readback,
not independent fault containment for every failure mode.

The candidate does not separate a hung or uncertain source from the shared
collection role, lock, and global UNKNOWN gate. Full provider isolation remains
open. The PR CI gates remain required;
installation evidence is not CI or a completed release claim.

The source circuit breaker keys failure state by an encoded tuple of tenant,
workspace, binding and provider. Its prior colon-joined key could collide for
arbitrary identifiers, and it retained a prior provider's open circuit when
the same binding was used with a different provider. Unit tests reproduce both
cases against the old key; worker E2E covers a provider change and delimiter
characters in binding/provider names. The normal queue handler requires UUID
tenant and workspace IDs, so the arbitrary tenant/workspace collision test is
not evidence that production encountered that case. This change has not been
deployed and does not isolate hung or ambiguous writers.
