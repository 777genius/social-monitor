# Social Monitor: bounded reliability repair

Status: implementation and independent review, 4 December 2026. Delivery PR: #834.
The code is not a claim of completed CI, deployment or publication.

## Goal

Preserve collected data, expose partial results honestly, respect cooldowns,
and recover without duplicate effects. Reuse existing provider, cursor, job,
outbox and release boundaries. Integrate useful parts of #819, #820, #821,
#830, #833, #817 and #816 into one reviewed PR.

Seven-day publication #826 is a separate outcome within the handoff. Previous
WIP and private drafts are absent here and have been requested. Recover that
work before adding an independently qualified addressed-import path. Existing
generation requests cannot import the reviewed text. Do not turn this collection
repair into a speculative publisher, and never mark real days published from
tests or invented content.

## Baseline assessment

Engineering judgments about main `3d80474c` and the original PR heads.
Overall collection/recovery baseline: **5/10**; these are engineering assessments,
not measured availability or performance:

| Area | /10 | Reason |
| --- | ---: | --- |
| Boundaries and focused tests | 8 | Existing contracts support small repairs. |
| Collection correctness | 5 | RSS suffix loss; X admission/artifact mismatch. |
| HN search #821 | 8 | Bounded and validated; not historical coverage proof. |
| Summary recovery | 5 | Same-key races, terminal outbox, unknown model outcomes. |
| Release/rollback readiness | 4 | New CHECK rejects old writers; incomplete release evidence. |
| Seven-day publication | 2 | No delivered import path or accessible reviewed inputs. |
| Handoff as practical plan | 5 | Good traceability, broad lifecycle expansion. |

## Implementation and acceptance

| Slice | Minimal repair and required proof | Estimated changed LOC including tests |
| --- | --- | ---: |
| RSS #832 | Existing bounded cursor, consumed stable identities, deferred validators, multi-feed global limit and full-document age cutoff. Test truncation/304, replay, reorder, mutation, legacy cursor and no duplicate projection. | 300–600 |
| X #828/#830 | Preserve partial through artifact/window proof; existing cooldown for non-resumable partial success. Test high counts cannot erase incomplete and repeated ticks cannot hammer provider. | 100–250 |
| HN/diagnostics | Reuse bounded search/redacted telemetry; provider suites and source certification. | 0–100 beyond existing PRs |
| Telegram #817/#824 | Current source/binding/interest identity at durable admission; explicit linearization, no DB locks across HTTP. Test retarget/edit/revoke and stale result with exact model-call counts. | 150–350 |
| Outbox #816 | Existing same-key reconciliation, terminal dispatch and execution fences. Test concurrent same key, broker outage/restart, crash/lost ACK, no duplicate model call. No global-capacity subsystem. | 150–350 |
| Migration #831 | Forward compatibility migration preserving CHECK/history. Test old/new clients, metadata-bearing concurrent transitions; app rollback retains compatible schema. | 100–250 |
| Publication #826 | Scoped preliminary edition, atomic receipt/audit, addressed read, existing lifecycle integration, interest/local-day UI. Test scope/revision, concurrency, lost ACK/readback, timezone/DST and preliminary/incomplete/not-Jev labels. Inspect transferred WIP first if available. | 1200–2100 if reconstructed |

Target complexity 4/10 (lower is better); changed-code reliability at least
8/10 after checks. Initial confidence: collection 7/10, durable summary/release
6/10, real publication 3/10. Targets are not results.

## Exclusions

- No new queue, scheduler, generic retry engine, provider framework or service.
- No #810 source policy, #815 model rollout, dependency refresh or UI redesign.
- No live historical replay merely to improve coverage numbers.
- No general legal-hold/authority/retention platform for seven editions; only
  actual lifecycle gaps in the delivered storage path.
- No full-DB restore for routine app rollback. Disaster recovery stays separately
  qualified; old restore receipts are not current evidence.
- Keep Telegram binding contract: public channels, not message URLs.

## Review and delivery

1. Independent plan review, then minimality/acceptance review. Fix plan first.
2. Integrate source branches into #834; implement parallel slices in worktrees.
3. Focused regressions and isolated PostgreSQL/broker checks, then required
   architecture/contracts and CI on the integrated head. Local execution
   supplements, and does not waive, the required native CI checks.
4. Independent final diff review, fixes and affected reruns. Queued/skipped is not PASS.
5. Separate code merge from production activation. The release workflow accepts
   a successful exact **main push** CI run, so target-bound release proof cannot
   be obtained before that target reaches main. Use the existing `manual`
   release mode for this transition: automatic main events perform preflight;
   explicit owner activation and recovery keep their existing gates. Read the
   setting back, exclude an environment override, inspect already queued/running
   release actions, and keep the legacy deployment workflow disabled. Preserve
   all branch protections, release pins and host authority.
6. Merge only after actual required checks and independent diff review; verify
   main CI and the supported read-only preflight. Activate or restore automatic
   activation only after #831 qualifies the current cohort and target. Code
   merge is not deployment. Close PRs/issues only for proven outcomes and
   identify missing inputs precisely.

## Evidence log

Audits confirmed RSS suffix loss, X partial mismatch, Telegram identity gap
and old-writer metadata incompatibility. The plan passed independent scope and
acceptance reviews before implementation. #834 WIP/private index paths were
checked for existence only and are absent.

Implementation branches were independently cross-reviewed. Review found and
repaired loss of RSS incomplete evidence after 304, edited-GUID continuation,
obsolete feed checkpoints after configuration changes, period changes during
summary transaction retry, and same-key replay being blocked after strategy
rollback. Telegram admission has an explicit snapshot linearization; already
admitted HTTP cannot be revoked, and stale completion is rejected. Native Nest
worker regressions restart provider and worker instances while retaining test
repositories and exercise normal RSS content updates as well as tail recovery.
Article enrichment is replaced by its existing no-op adapter in these offline
fixtures. They do not claim PostgreSQL durability or production restart.

The repository release mode was changed from `auto` to `manual` and read back;
no environment override was present. The legacy deploy workflow remained
`disabled_manually`; the only queued release was our explicit read-only preflight
run 47285772874. No activation/recovery operation was requested.

That [preflight](https://github.com/777genius/social-monitor/actions/runs/47285772874)
used main, `ci_run_id=46986426531` and `action=preflight`. At 08:22 UTC on
4 December its candidate-data step failed; all host jobs were skipped and no
receipt artifact was retained. The log exposed only a generic failed phase.
The current-main CI had all 20 jobs successful, but its required API candidate
was absent from the complete artifact listing. The
[producer log](https://github.com/777genius/social-monitor/actions/runs/46986426531/job/143841309338)
records artifact `15665344963` uploaded at 23:17:58 UTC on 2 December with
one-day retention; only the seven-day frontend and X artifacts remained.
Missing API artifact authority independently prevents admission. The timing
is consistent with expiry, but neither the deletion event nor the historical
internal failure code was retained. Do not infer either from the generic log.
Do not rerun old main solely to recreate that artifact: the target main-push
CI after a protected merge must produce fresh authority. No release replay or
activation was performed by this investigation.

Local execution resumed on 4 December after the executor outage. Locked
dependencies and Prisma Client were generated with Node 24.22.3. Full project
typecheck passed in a temporary source copy with its own physical dependencies;
the initial symlink-based run encountered disk/path errors and is not a PASS.
Focused Jest results: RSS/X/HN 176 tests, summary/outbox 55, Telegram 21, and
in-memory feed repository 19. Both native Nest RSS restart scenarios passed.
Node CI/release contract tests passed 447 cases, and the PR workflow contract
check passed. Typed ESLint passed for all 97 changed code paths with no errors
or warnings. The architecture, code-quality, source-line-cap, dependency and
agent-quality checker scripts passed. These are local results, not substitutes
for full native CI; compound lifecycle gates were not claimed from pure checks.

Execution found and repaired two test-support defects: Telegram assessment
fixtures now use valid scoped UUIDs, and the in-memory feed repository accepts
updated content for the same source/canonical row while preserving its identity
and original timestamps. Different-source canonical dedupe is retained. The
RSS E2E content-update assertion was kept; production Prisma projection already
supports that update and was not changed.

Execution evidence for merge still belongs to the exact current #834 head's
required CI. Native PostgreSQL/RabbitMQ gates and full old/new deployment-image
qualification remain pending. No queued, cancelled, skipped or scope-exempt
check is a runtime PASS. The seven real publications remain unverified.

## Publication boundary after critical review

The current generated publisher requires model/job/publication evidence; it is
not a safe shortcut for editorial imports. A future minimal import needs a
separate preliminary edition, exact scope/day/timezone, citation revisions,
atomic receipt, current ACL on write/read/replay, and bounded withdrawal/erasure.
A short lock-and-fresh-read SQL operation needs its own reviewed capability and
real PostgreSQL race tests; existing historical pins cannot supply that authority.
Use existing period/auth/URL/error infrastructure. Avoid a second scheduler,
generation job, model call or generic review/retention platform. API client
generation and a real isolated UI path remain required before calling it ready.
