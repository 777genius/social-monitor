# Social Monitor E2E recovery handoff — 4 December 2026

This is a review and implementation handoff, not a release approval or an
operator runbook. Observations have timestamps and must be revalidated. The
repository is public: do not add draft text, source URLs, account or tenant
identifiers, credentials, provider payloads, production connection details, or
raw exception logs here or in linked evidence.

## Current reliability delivery

PR #834 now carries the implementation, not only this handoff. The current
working plan is [bounded reliability repair](social-monitor-reliability-plan-2026-12-04.md).
It prioritizes the user's requested stable collection and recovery: RSS
continuation, X partial admission, Telegram current identity, transactional
summary requests, and scan-metadata compatibility. Existing implementations
from #819, #820, #821, #830, #833, #817 and #816 are integrated with follow-up
repairs; they must be assessed as one tested change before release.

This document's publication observations below remain historical evidence.
The seven private drafts and original uncommitted #826 worktree are unavailable
in the current workspace; no publication is inferred from implementation or
synthetic tests. Do not make the collection fixes depend on rebuilding a general
publication platform. Complete the narrow addressed import only with its native
contracts, real source-revision invariant, generated clients and isolated tests.

Release mode was changed from `auto` to the existing `manual` mode on
4 December 2026 and read back successfully; no environment override was present.
Automatic main events now select read-only preflight, while explicit owner
activation and recovery retain their existing gates. The legacy deployment
workflow remains disabled. Main protection requires CI and resolved
conversations and disallows bypass. The supported
manual `preflight` workflow was requested for existing main CI run 46986426531;
[run 47285772874](https://github.com/777genius/social-monitor/actions/runs/47285772874)
is read-only with respect to production activation. Its request alone is not a
successful preflight. The forward compatibility migration does not by itself
close #831 or qualify a production cohort.

Focused local execution resumed after the initial executor outage: full
typecheck, 271 focused unit tests, both Nest RSS restart scenarios, 447 Node
CI/release contract tests, typed lint of 97 changed code files and the PR
workflow contract check passed. The Telegram test fixtures and the in-memory
feed repository's same-source update behavior were corrected after actual test
failures. Required GitHub CI and native PostgreSQL/RabbitMQ checks remain
pending; these local results do not qualify production rollback or publication.
See the working plan for limits.

## Outcome and current state

The requested outcome is seven **published and interface-verified daily
summaries** for 26 November–2 December 2026, in the intended interest and
`Europe/Kyiv` local-day windows. The prepared material contains 59 retained
items; 22 unsupported items were excluded. The drafts and their source evidence
are private task artifacts and are not included in this repository or PR.
Before publication, check the current owner-provided artifacts and current
source state; do not recreate the excluded items or assume a saved snapshot is
current.

**The seven summaries have not been published.** They are editorially prepared,
preliminary, and based on incomplete coverage. Preserve those labels and make
clear that Jev did not assess them. A generation request or queued job is not a
published artifact. The existing request API starts generation and does not
import reviewed text; see [#826](https://github.com/777genius/social-monitor/issues/826).

At the read-only observation on 4 December at 05:52 UTC, the API and Jev worker
were running and the worker's `INTELLIGENCE_SUMMARY_EXECUTION_PAUSED` was
`true`. This is a point-in-time observation, not a diagnosis of the pause or a
release decision. Do not drain unrelated jobs, lift the pause globally, insert
directly into production tables, change grants, or repurpose generated-summary
proofs to make this task appear complete.

## Original publication critical path

1. Finish the supported addressed publication path in #826, including a real
   source-freshness invariant, authorization, durable review, idempotency,
   audit, privacy lifecycle and separately represented preliminary content.
2. Qualify the exact production release, forward recovery and rollback in
   [#831](https://github.com/777genius/social-monitor/issues/831). A merge to
   `main` can trigger deployment; passing PR CI is not rollout qualification.
3. Connect explicit interest, local day and timezone to the application; verify
   the labeled preliminary state in the actual interface, including negative
   access and stale-result cases.
4. With current source review and the qualified native path, publish each of the
   seven days, reconcile any uncertain outcome without blind retry, and verify
   the persisted artifact and its displayed content. Record redacted evidence
   and the coverage limits. Only then claim publication.
5. Complete the provider and historical follow-ups below. Keep observed
   coverage separate from upstream completeness and keep unknown effects
   unknown until reconciled.

These steps have dependencies, but source/release/UI design and synthetic tests
can proceed independently. Do not deploy or execute historical recovery merely
because one component is complete.

## Publication: required implementation and proof

### Boundary and provenance

- The publisher must authenticate the caller and authorize the exact
  tenant/workspace/interest, local day and timezone. Read access is not
  publication access. Recheck durable authorization at the write boundary.
- Bind a reviewed edition to its exact content digest, reviewer evidence,
  claim-to-citation relationships, source identity and revision, coverage
  disclosure, and editorial provenance. Enforce content bounds and safe URL
  rendering. Do not infer independent review from a caller-supplied timestamp.
- Keep preliminary artifacts distinct from generated/certified summaries and
  their publication slots. Preserve certified-summary and weekly-evidence
  invariants; do not mark manual content as `EXACT`, invent a model result, or
  allow it to replace a certified artifact silently.
- Expose an explicit completed publication receipt. A request, pending job,
  preview, or unknown commit acknowledgement must not look like success.

### Source freshness and transaction design

Reproduce and close the race in #826 with the real write paths and roles. A
local synthetic PostgreSQL investigation exercised the candidate source-read
query with an FK-shaped schema; it found the following:

- A `SERIALIZABLE` transaction can establish its snapshot, then miss a competing
  committed tombstone even if it subsequently locks the source row. In that
  synthetic schedule a publication committed after the tombstone.
- A parent `FOR NO KEY UPDATE` lock did not prevent a new FK-linked tombstone.
- A parent lock plus the cited feed row did not prevent an existing sibling row
  from being changed into a tombstone. In the limited fixture, locking the
  parent and all existing siblings blocked the tested mutations.
- A fresh `READ COMMITTED` statement after a suitable parent lock observed the
  already committed tombstone in the limited control. This does **not** prove a
  complete production locking protocol.

A read-only production catalog observation found a validated composite
feed-to-source foreign key and a unique index on tenant, interest and dedupe
key; it did not establish actual writer behavior, effective privileges, RLS,
a live race or permission to take locks. Do not treat these observations or a
successful lock query as authority. The solution must account for all relevant
source/feed writers, insertions, existing and moved siblings, transaction
snapshot timing, scope and ACL changes, review revocation, certified slots,
pause state, deadlocks, retries and restart. Prove the invariant under the
actual roles and policies in an isolated environment and obtain the review
required by the release process.

### Durable state and recovery

- Atomically persist the edition, a scoped idempotency receipt and audit record.
  If an event or projection is required, give it the same provenance and
  authorization guarantees. Same-key replay must bind the same digest;
  different keys must not create duplicate active editions for one scope/day.
- Distinguish a proven rollback or proven absence from an outcome that might
  have committed. A lost acknowledgement or crash requires scoped, authorized
  reconciliation; a missing row alone does not prove no prior writer can
  commit or that RLS did not hide it. Never blind-retry an uncertain action.
- Define and implement actual retention, legal hold, export, deletion,
  offboarding, backup/restore and graph-cleanup behavior for editorial content,
  review evidence, receipt and audit. The existing retention contract and
  planner describe policies; their existence does not prove an executable
  lifecycle for new tables. Do not copy a generated-summary retention period
  without a reviewed policy and implementation.
- Test authorization changes and revocation during work; source changes between
  validation and commit; duplicate and concurrent writers; scope isolation;
  crash before and after commit; missing/corrupt audit; lost acknowledgement;
  retry and reconciliation. Include actual Prisma, realistic PostgreSQL roles
  and RLS, and failure injection. Synthetic superuser tests are useful but do
  not qualify production authority.

### Existing local work

The originating task has an **uncommitted, local-only** worktree based on main
`3d80474c23d70125cb00d3507c4713b31e5bc6fd`. It contains draft domain sealing,
preview, publication/reconciliation orchestration, journal and reader adapters,
unregistered HTTP controllers, Flutter presentation pieces, and synthetic
unit/HTTP/PostgreSQL tests. It is not included in this PR or on `main`; another
agent must obtain the current files from the owner on the shared host or
implement the contract independently. Verify the exact worktree and contents
before reusing it. Do not treat a local fake guard, superuser test or
unregistered controller as a production path.

On the originating host, use `$CODEX_HOME`, or `~/.codex` when it is unset:

- WIP checkout: `$CODEX_HOME/worktrees/preliminary-publication-826/social-monitor`.
- Private handoff: `$CODEX_HOME/state/social-monitor-recovery-20261122-7f4e8d13/HANDOFF-20261130.md`.
- Private draft index: `$CODEX_HOME/state/social-monitor-recovery-20261122-7f4e8d13/week-drafts-20261202/publication-review/INDEX.md`.

These locations are not portable and are not supplied by this PR. They can
contain sensitive material: inspect only what the authorized task requires and
do not copy the drafts, source payloads or credentials into the public repo.
The WIP includes candidate `preliminary-*` files in `libs/summary` and the
`prisma-preliminary-source-fence.postgres.spec.ts` synthetic regression. Its
scripts and environment are host-specific; inspect their guards before use.

A synthetic native Prisma/HTTP flow exercised lost acknowledgement → unknown →
reconciliation → replay and read, with one artifact/receipt/audit. The source
fence experiments above are also synthetic. They provide targeted evidence,
not a complete E2E result or proof of real access, isolation or release.

## Application integration

The existing summary calendar/presets construct UTC windows. The requested
summaries use `Europe/Kyiv` days. Do not silently reinterpret a UTC window as a
Kyiv day or guess an interest. Carry an explicit, authorized interest and
publication timezone through app composition; handle local-day boundaries and
DST correctly. Preserve the user's selected date and scope, guard asynchronous
results against stale workspace/interest/date/route changes, and avoid
persisting feature cache or provider payloads without an approved design.

The app currently has distinct summary routes/workflows for admin and signed-in
non-admin sessions. Establish the intended user context and cover each
applicable route. Render published preliminary content distinctly from a
preview and from certified output, with visible incomplete-coverage and
not-Jev-assessed disclosure. Verify source links and error/absence states.
Follow the frontend rules and the required analyzer, architecture, affected
package tests and Marionette debug-app checks; screenshots alone are not the
frontend E2E gate.

## Release and rollback: #831

The observed deployed backend revision was `d5e94b4`; main was
`3d80474c23d70125cb00d3507c4713b31e5bc6fd`. The automatic activation
[47008737413](https://github.com/777genius/social-monitor/actions/runs/47008737413)
failed at cohort admission after candidate staging. Retained evidence reports a
generic host-adapter failure; the exact refusing check and cause remain
**unknown**. Staging effects existed, and the lack of a named receipt in one
snapshot does not prove there were no other effects. Do not replay the release
or delete retained evidence without a qualified reconciliation.

An isolated PostgreSQL test with older application writer code and the newer
scan-attempt migration reproduced a compatibility failure: after failure
metadata is present, an old writer can be rejected when transitioning the row
to running or succeeded. This is a warning about that transition, not proof
about every writer or the complete target image. An old pinned coordinator or
old restore receipt is not authority for a different transition.

Before activation or merging a PR that can auto-deploy:

1. Reconcile the exact failed activation and current cohort using supported,
   read-only evidence, preserving uncertainty where effects are not proven.
2. Bind the exact target source, artifact, schema/migration delta, CI and
   release authority. Review current main, active release runs and all
   non-target components immediately before any authorized transition.
3. Inventory and coordinate database and external writers, queued/in-flight
   jobs, existing sessions, reconnects, timers and recovery paths. A momentary
   process list or idle session census is not a durable fence.
4. Obtain a target-bound backup and WAL/cutoff provenance; independently
   exercise an isolated restore with migration history, roles and RLS. Account
   for database and external effects after the cutoff and verify cleanup.
5. Prove forward repair or a separately qualified rollback path, including
   actual old/new clients, metadata-bearing rows, concurrency and interruption.
   Preserve uncertain outcomes; do not reuse stale pins or weaken checks.
6. Record independent review, exact evidence and remaining limitations, then use
   only the existing authorized release gates.

## Provider follow-ups

| Work | Next responsible outcome |
| --- | --- |
| [HN #823](https://github.com/777genius/social-monitor/issues/823) | Classify the observed missing-candidate cohort using actual scope and projection, then design a bounded, audited, idempotent recovery. PR #821 is not itself a historical backfill or proof of upstream completeness. |
| [Jev/Telegram #824](https://github.com/777genius/social-monitor/issues/824) | Qualify full assessment identity and the dispatch/configuration race with synthetic models and realistic isolation; report bounded aggregates. PR #817 remains draft. Do not bypass the prior automatic access-related rejection. |
| [Telegram scheduling #827](https://github.com/777genius/social-monitor/issues/827) | Coordinate actual collectors with durable ownership, bounded fairness and crash-safe reconciliation of blocked or unknown ticks. A later success does not settle an earlier refusal. |
| [X #828](https://github.com/777genius/social-monitor/issues/828) | Separate scheduler success, provider partial/rate-limited outcome, retained effects and unknown coverage; design bounded continuation respecting cooldown. |
| [Telegram gap #829](https://github.com/777genius/social-monitor/issues/829) | Investigate the observed `tldrtech` visibility gap on 28–29 November against accessible upstream and projection. The snapshot does not prove posts existed upstream or establish a cause. |
| [RSS tail #832](https://github.com/777genius/social-monitor/issues/832) | Fix bounded continuation and checkpointing for truncation followed by 304, mutation/reordering, old cursors, multiple feeds, privacy and retries. Diagnostics alone are not a tail fix. |

On 3 December the 16:00 UTC main cycle passed its native coverage policy. The
17:17 hia cycle reached a complete terminal observation with one item. The
preceding extra cycle added 50 `tldrtech` items and left a pending cursor. The
following 17:47 extra cycle's observed attempt continued that cursor and reported
18 fetched/inserted/projected with
`backfillPending=false`; invocation-to-attempt association was temporal. These
facts do not establish historical upstream completeness or resolve earlier
unknown fence refusals. See #827 and #829 before any retry.

## PR review queue

At the latest checked snapshot, these PRs were open; recheck heads, required
checks, reviews and release state before action:

- [#821](https://github.com/777genius/social-monitor/pull/821): HN bounded
  historical search, head `d615cbba7dcf6e706594eb40bbb1c4009edc3b65`;
  [CI 47110529900](https://github.com/777genius/social-monitor/actions/runs/47110529900)
  completed successfully. #822 was merged into this feature branch, not main.
- [#820](https://github.com/777genius/social-monitor/pull/820): bounded RSS
  diagnostics, head `70221c31d0279608047e325fa3044aa09d7f4169`; applicable
  checks passed. It does not fix #832.
- [#819](https://github.com/777genius/social-monitor/pull/819): bounded X
  failure diagnostics, head `9b451663a19137c9d8467a3ef3c98d185145a872`;
  applicable checks passed. Diagnostic events can be absent and are not proof
  of a successful pass.
- [#817](https://github.com/777genius/social-monitor/pull/817) and
  [#816](https://github.com/777genius/social-monitor/pull/816) remain drafts
  with unresolved authorization/dispatch and rollout concerns respectively.
- [#833](https://github.com/777genius/social-monitor/pull/833) is a draft RSS
  diagnostic, not a continuation fix; strict warning consumers need review.
  [#830](https://github.com/777genius/social-monitor/pull/830) is a draft X
  partial-state change whose admission/retry consequences need qualification.

Successful CI and a clean merge state are not approval to deploy. The previous
automatic review rejected an access-related action; the available handoff does
not record its exact stated reason. Do not retry or bypass that rejected action,
and do not reinterpret the rejection as evidence that the entire application
or OpenAI API is unavailable.

## Suggested independent work packages

1. **Publication core:** deliver an end-to-end implementation of #826 with
   independently reviewed authority, race protection, durable state and privacy
   lifecycle; provide tests and concrete failure/reconciliation evidence.
2. **Release:** complete the target-specific #831 writer, backup, restore and
   rollback evidence; identify any unresolved activation effect or refusal.
3. **Application:** integrate the distinct preliminary read model with explicit
   interest/timezone and both applicable routes, preserving generated/certified
   precedence and stale-result guards; run required Flutter and Marionette gates.
4. **Collection:** separately address #823–#829 and #832 with bounded synthetic
   regressions, documented unknowns and no blind historical replay.
5. **Integration review:** verify exact revisions, fresh checks and the combined
   rollout contract; independently review authorization, privacy, idempotency,
   pause handling, recovery and user-visible labels before any production step.

A package is complete only when its issue's full acceptance criteria are
supported by current evidence. Do not close issues or mark the seven-day task
complete based only on mocks, a draft PR, a green CI badge or this document.
