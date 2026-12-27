# Collector coordination (#827) — implementation in progress

This branch is independent of M697/R release and the seven publications. It is
not installed, merged or rollout qualification. No provider collection, timer
change, database write or role/grant change has been performed by this work.

## Actual entrypoints and authority

Fresh stable-FD read-only inventory captured the actual six main/hia/extra
service/timer files and native router, generation fence, contained helper,
profile/physical/lineage/history/slot-policy modules, Telegram mode and extra
wrapper. Private capture manifests and unchanged source bytes are retained in
the external review evidence bundle, not committed as product fixtures or
deployable authority. Owner/stage, artifact-policy and history helpers were
captured separately under the same readonly stable-FD protocol.

The four-hour main is `social-monitor-posts-auto-current.service`, whose exact
ExecStart is `social-monitor-posts-once current-slot`. Hia calls the same router
with `telegram-channel`; extra's `tg-extra/run-channels.sh` calls that router for
machinelearningresearchnews and tldrtech. These are distinct from the unrelated
`/var/data/social-monitor` daily/rolling scripts.

The actual router delegates lock acquisition to **the unchanged native fence**:
`fence lock-router` acquires the existing inode and execs `router --locked …` with
inherited fd9. `fence check-lock` verifies that open description. The active main
owner proof additionally requires its real service InvocationID/cgroup/PID birth,
unchanged ExecStart, executing router fd255, the exact current-slot argv and the
same fd9 through the whole caller chain. A new Python worker inserted between
router and `fence admit` would break that proof. No such wrapper is proposed.

## Queue and dispatch contract

The new private SQLite ledger belongs beside existing collection attempt state;
it stores scheduler metadata, never provider payload or credentials. Stdlib
SQLite uses DELETE journaling and synchronous=FULL, atomic BEGIN IMMEDIATE
transitions, root-private custody, same-inode checks and directory fsync. No new
Prisma migration or database privilege is appropriate for this host scheduler
metadata. Explicit backup uses SQLite's snapshot API; no live DB/WAL file copy.
Backup restore is unsupported and fail-closed. No restore CLI is supplied;
restoring an older snapshot cannot authorize missing-event replay and requires
explicit reconciliation against immutable native bindings and journal high-water.

Each actual timer invocation durably enqueues its source before attempting the
native lock. Extra enqueues BOTH channels before its existing time-window skip,
so a skipped tick is recorded. Duplicate invocation+source with identical bytes
is idempotent. Contradictory bytes become UNKNOWN without replacing prior facts.
The trigger InvocationID and the later **actual executor** InvocationID/process
identity remain separate; old INVOCATION_ID is never exported into a new owner.

Original timer units, native caller mode/argv and lock/owner commands remain
unchanged. MAIN is reserved to its actual main executor; hia stays hia and extra's
fixed calls stay machinelearningresearchnews/tldrtech. Under fd9 a TG caller may
claim its oldest queued tick that still fits the native phase. The two extra
channels share a round-robin cursor because their invocations use the same
executor. Hia uses its own cursor and cannot be delayed by an extra-channel
backlog whose executor is not running; conversely hia's backlog cannot consume
an extra-channel turn. Existing `last-telegram-source` metadata initializes a
new service cursor only when its value belongs to that service's channels.
Fairness is conditional on unchanged
native admission/capacity and live natural timer opportunities; overload can
expire an unlaunched tick honestly, never turn it into a later historical run.

Selection occurs AFTER the existing full prior-history and mode-specific prewrite
preparation, before native attempt mutation/OPEN. All original source/image/role/
watchdog checks remain. Claim eligibility includes the observed executor service's
remaining budget for the remaining finite native phase, not just the tick's due
date. Extra also retains its real per-router 35-minute timeout within the
75-minute unit; the exact timeout ancestor and process birth bound its remaining
phase. The executor PID identifies the actual outer router, not a longer-lived
extra wrapper or command-substitution subshell. The corresponding pre-OPEN
binding checks the actual credential deadline again. A partly consumed extra invocation may defer its second channel. No longer
main request can be dispatched under a shorter hia executor. Main deadlines end
in the original four-hour UTC slot; later ticks do not force that old slot.
Claim, intent and binding also carry an ephemeral suspend-inclusive elapsed-time
bound, so a backward wall-clock step cannot restore executor time while waiting
for the SQLite writer. The persisted owner identity format stays unchanged.

## Durable transitions and exact linkage

QUEUED → CLAIMED → LAUNCH_INTENT → RUNNING → COMPLETED/PARTIAL/DEFERRED.
`SAFELY_DEFERRED` is an audit event for an unlaunched request that remains
`QUEUED`; it is distinct from the native terminal outcome `DEFERRED`.
Queued cancellation/expiry is NO_EFFECTS. Before LAUNCH_INTENT, CLAIMED may
return to QUEUED when its live executor lacks the full remaining phase budget,
or after exact dead-owner proof. The protocol forbids native effects before
LAUNCH_INTENT. Once intent exists, crash/cancel/timeout/missing or contradictory
proof becomes UNKNOWN, regardless of elapsed lease or closed role. UNKNOWN
blocks new claims. The finite reconciliation adapter runs after unchanged native
prior-history qualification with readonly native closure and exact retained proof
checks. It never requeues intent, retries effects or resets legacy UNKNOWN.
Legacy unknown refusals remain UNKNOWN; a later green tick
never erases them or creates permission to retry them.

The FD9-protected actual router creates an immutable attempt binding before the
first native OPEN: trigger identity, executor identity, source/release fingerprint,
queue ticket+claim, exact native attempt ID, started-state SHA and artifact name.
Main freezes pre-OPEN record/state bytes with unopened_sha into immutable
`coordination/attempts/<attempt>/coordination-started-state`, beside its binding.
Native attempt directories stay unchanged, preserving the fence's exact
`{state,generation-role}` unopened cleanup. Main does not invent TG terminal-proof.
An additive native pre-OPEN hook checks this exact sidecar against the ledger
at both existing open-claim checks, while keeping all prior guards unchanged.
The same binding digest enters a separate coordination terminal receipt binding
native state/artifact/proof hashes. Main uses its completion-proof plus slot seal;
TG uses its existing terminal-proof. Those contracts are not conflated. Existing native schema/history
receipts are retained byte-for-byte, not reclassified or rewritten.

The original shell retains its full mode-specific artifact qualification. The
coordinator repeats retained proof/state/artifact readback with readonly native
role/container/watchdog closure observations. Telegram also re-runs its existing
full validate-terminal contract. Main preserves its original artifact validator
and slot-sealed completion proof; no second main artifact schema is invented.
Main completion time comes from the stable native slot-seal file timestamp and
must fit the original claim deadline. Exit75 or temporal matching is not proof.
Operational PARTIAL/DEFERRED remain honest terminal outcomes with their original
native incomplete/backfill/provider-fetch semantics, not invented completeness.

## Source implementation and verification

- `policy.py`: closed sources, tick/owner identities, UTC deadline and fairness.
- `ledger.py`: crash-safe private queue, transitions/audit, consistent backup.
- `binding.py`: exact trigger/claim/attempt/artifact/terminal contract.
- `native_guard.py`, `coordinator.py`, `coordinator-hook.sh`: use inherited fd9, actual executor
  observation, native file validators and mode cleanup without an extra owner
  ancestor between router and native admission.
- `planner.py`, offline exact-preimage patch closure: router/TG-mode/extra
  hooks plus only necessary dependent profile/physical/stage/lineage pins.
  No live installer, timer enablement, changed generation-fence implementation,
  generic deployment or application release changes.
- isolated tests: real SQLite/multiprocess races, crash before/after intent and
  writes, restart/dedupe/cancel/deadline/backlog/fairness, forged/stale/missing
  bindings, actual captured-shell parse/placement and exact preimage refusal/pin cascade.

`budget.py` and `executor.py` derive actual remaining service time and close
InvocationID, process birth/cgroup/ancestry and manager observations.
`records.py` freezes STARTED evidence; `terminal_evidence.py` separates native
mode proof contracts. The planner refuses exact source preimage drift, adds
both native OPEN checks, updates the full import/source-pin closure and retains
the precise prior router/fence lineage. Shell/AST and pin tests use actual
captured public-source bytes, not reconstructed snippets.

Separately reviewed installation must initialize `coordination/` and
`coordination/attempts/` root-private 0700. Runtime has no fallback location or
database replacement. No installer, timer or native fence implementation
change is supplied. Run focused scratch checks with:

```sh
python3 -B -m unittest discover -s ops/deploy/collector-coordination -p 'test_*.py'
```

Set `COLLECTOR_NATIVE_CAPTURE_ROOTS` to the private inventory roots separated
by the platform path separator for seven actual-source checks; otherwise they
skip. The planner accepts either the complete original source profile or the
complete M697 forward-installed collector profile. Mixed profiles and unknown
bytes refuse before creating output. M697 profile hashes are tied to the
five-file transition from #831, not inferred from an image tag. Existing native
file modes are retained in the proposed manifest: private profile/lineage 0600,
executable router/extra/authority-stage 0755, other source modules 0644. New
coordination modules remain 0644 as required by their runtime guards.
Captures and generated plans are private evidence, not product files. This
source-profile support does not install coordination or prove a natural canary.

No installation or natural timer canary occurred. Reconciliation is wired after
full unchanged native prior-history admission, under fd9 and exact dead-owner
proof, for retained bound terminal evidence only. Legacy/contradictory UNKNOWN,
missing bindings and incomplete native evidence remain blocked. These
scratch/source checks do not establish production qualification or restored
collection.
Rollout requires fresh exact source inventory, a reviewed reversible complete pin
closure under the existing maintenance/native lock, legacy UNKNOWN inventory,
consistent queue backup, natural scheduled canary and exact invocation-linked
receipts. No replay, timer/provider activation or SQL grant is part of this branch.
