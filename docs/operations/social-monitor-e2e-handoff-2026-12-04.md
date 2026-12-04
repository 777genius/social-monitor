# Social Monitor E2E recovery handoff — 4 December 2026

This is a review and implementation handoff, not a release approval or an
operator runbook. Observations have timestamps and must be revalidated. The
repository is public: keep account/tenant identifiers, credentials, provider
payloads, production connection details and raw exception logs out of evidence.
The owner separately supplied selected draft text and public links through #835;
that does not authorize adding unrelated private data.

## Current reliability delivery

PR #834 now carries the implementation, not only this handoff. The current
working plan is [bounded reliability repair](social-monitor-reliability-plan-2026-12-04.md).
It prioritizes the user's requested stable collection and recovery: RSS
continuation, X partial admission, Telegram current identity, transactional
summary requests, and scan-metadata compatibility. Existing implementations
from #819, #820, #821, #830, #833, #817 and #816 are integrated with follow-up
repairs; they must be assessed as one tested change before release.

This document's publication observations below remain historical evidence.
The missing-input observation was superseded by the verified [#835 transfer](https://github.com/777genius/social-monitor/pull/835):
all seven drafts and the unfinished #826 source are now available. The useful
contracts/UI are reused; unimplemented journal guards and synthetic scaffolds
are replaced by two-table native storage and real database fixtures. No
publication is inferred from implementation or synthetic tests. See the working
plan for the current implementation and exact remaining qualifications.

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
failures. These results belong to the earlier collection revision. Later native
outbox/recovery checks passed, but complete CI on the final combined revision
is still required. See the working plan for exact revisions and limits; these
results do not qualify production rollback or publication.

## Outcome and current state

The requested outcome is seven **published and interface-verified daily
summaries** for 26 November–2 December 2026, in the intended interest and
`Europe/Kyiv` local-day windows. The recovered originals contained 59 items after
22 earlier exclusions. A subsequent primary-source editorial check retained
54 points across seven edited drafts and held back five unsupported points;
repeated topics across days remain disclosed. The original archive in #835
contains draft text and public links, but not current production IDs, source
revisions or private review snapshots. The edited drafts are prepared inputs,
not publication receipts. Before publication, match them through authorized
current reads; do not recreate excluded items or infer database identity from a
public URL.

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
5. Verify the scoped collection repairs in #834. Historical coverage
   investigations below remain separate follow-ups, not prerequisites for
   honestly labeled preliminary editions. Do not expand this delivery into a
   general backfill or scheduler rewrite.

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
- Implement the concrete lifecycle for these two tables: owner withdrawal and
  source/scope invalidation erase the payload while preserving minimal receipt
  and audit facts; current access is checked on every read. Reuse the existing
  cleanup cadence and backup/restore qualification. Do not add a generic legal-
  hold/export/retention platform for this task or invent a retention deadline.
- Test authorization changes and revocation during work; source changes between
  validation and commit; duplicate and concurrent writers; scope isolation;
  crash before and after commit; missing/corrupt audit; lost acknowledgement;
  retry and reconciliation. Include actual Prisma, realistic PostgreSQL roles
  and RLS, and failure injection. Synthetic superuser tests are useful but do
  not qualify production authority.

### Recovered work

[#835](https://github.com/777genius/social-monitor/pull/835) supplied the original
worktree delta based on main `3d80474c23d70125cb00d3507c4713b31e5bc6fd`: 12
tracked changes, 86 untracked files and seven daily drafts plus their index.
Archive SHA-256 is `4a8684667e033c3a20691670cc1d749519ab15a0ebb6beaf3447a7adf9a0cebb`;
all 95 payload files matched the manifest, with no duplicate, traversal or
symlink entries. The original input was preserved while the scoped delta was
applied to the integrated collection repair.

The delivered slice keeps the edition seal, exact local-day/DST validation,
preview and presentation concepts. The unfinished four-table journal, callback
guards and temporary-table tests are not production implementations and were
replaced, not wired into a live route. Unrelated GitHub Archive changes remain
out of scope. Current implementation and proof are in the working plan; the
historical synthetic experiments above describe hazards, not completed native
qualification or publication.

The old host-specific paths are no longer needed to recover the supplied code
or text. Production scope/source IDs and current revisions still require
authorized reads and are deliberately not guessed from links.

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

The current #831 sequence separates protected code merge from activation.
Immediately before merge, recheck `manual` mode, absence of an environment
override, the disabled legacy deploy workflow and in-flight release actions.
Merge only the independently reviewed final PR head with every required check;
then obtain its successful exact-main-push CI and immutable candidate. Before
activation:

1. Reconcile the exact failed activation and current cohort using supported,
   read-only evidence, preserving uncertainty where effects are not proven.
2. Bind the exact target source, artifact, schema/migration delta, CI and
   release authority. Review current main, active release runs and all
   non-target components immediately before any authorized transition.
3. Inventory and coordinate database and external writers, queued/in-flight
   jobs, existing sessions, reconnects, timers and recovery paths. A momentary
   process list or idle session census is not a durable fence.
4. Retain the existing backup and release gates. Qualify ordinary application
   rollback with the compatible expanded schema. If the chosen recovery
   procedure restores the database, additionally obtain target-bound backup
   and WAL/cutoff provenance, exercise an isolated restore with roles/RLS, and
   reconcile later database and external effects. A full database restore is
   not an additional requirement for application-only rollback.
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

## Original PR review snapshot

The following source heads were open in the original handoff. Their changes
and follow-up repairs are now integrated into #834. This is provenance, not
an instruction to merge the older branches separately. Recheck their current
heads and ancestry before the combined protected merge:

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

## Remaining delivery checks

1. Finish exact-head native CI, Flutter/Marionette and independent review of the
   combined #834 implementation; fix concrete failures before protected merge.
2. Complete the target-specific #831 writer, release and application-rollback
   qualification. Database restore qualification is conditional as described
   above; old receipts do not qualify the new target.
3. Use the existing authorized owner/admin API path to match the edited drafts
   to current scope, sources and revisions. Preview and publish each exact
   edition, reconcile uncertain acknowledgements and verify persisted and
   displayed content. Do not add a new authentication or publishing platform.
4. Record exact evidence and remaining historical coverage uncertainty. Keep
   #810, #815 and unrelated live backfills outside this delivery.

A package is complete only when its issue's full acceptance criteria are
supported by current evidence. Do not close issues or mark the seven-day task
complete based only on mocks, a draft PR, a green CI badge or this document.
