# Social Monitor: bounded reliability repair

Status: implementation and independent review, 4 December 2026. Delivery PR: #834.
The code is not a claim of completed CI, deployment or publication.

## Goal

Preserve collected data, expose partial results honestly, respect cooldowns,
and recover without duplicate effects. Reuse existing provider, cursor, job,
outbox and release boundaries. Integrate useful parts of #819, #820, #821,
#830, #833, #817 and #816 into one reviewed PR.

Seven-day publication #826 remains a separate outcome within this delivery.
The owner supplied the original WIP and all seven drafts in [#835](https://github.com/777genius/social-monitor/pull/835).
Its transfer archive and all payload hashes were verified before recovery.
The useful edition/preview/UI contracts are reused; the unfinished journal and
callback scaffolding is replaced by the bounded implementation below. Existing
generation requests do not import reviewed text. Real publication still needs
current authorized source identities/revisions, exact release qualification and
readback; synthetic content never establishes that outcome.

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
| Publication #826 | Reuse #835 edition/preview/UI contracts. Two tables, fixed SQL capabilities, existing audit and cleanup cadence; owner/admin publish/withdraw and scoped read by id/day. Test source/ACL races, replay, lost ACK, erasure, local day and honest labels. | Recovered slice plus focused repairs; no independent publisher platform |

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
acceptance reviews before implementation. The originating host paths were absent
here; that missing-input observation was superseded by the verified #835 transfer.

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

An additional native PostgreSQL 18.7 standalone SQL check executed the current
Prisma DDL and both exact metadata migrations. It reproduced the pre-repair
legacy UPDATE failure and verified repaired transitions plus CHECK preservation.
The server could not create its owned Unix socket in this executor, so the
limited standalone run supplies no actual repository/Prisma, client concurrency,
authenticated role/RLS, RabbitMQ or deployment-image proof. The
[compatibility evidence](scan-attempt-metadata-compatibility.md#local-sql-supplement--4-december-2026)
records exact source/schema/migration identities and the remaining boundary.

## Publication implementation after critical review

The generated publisher still requires its own model/job/publication evidence.
Editorial imports use separate preliminary storage and never manufacture that
evidence or replace certified slots. The concrete scope is:

- Two tables: an edition/receipt row and bounded citation references. Existing
  `public_api_audit_events` records accepted publication/withdrawal in the same
  transaction. The server records the accepting actor and time separately from
  the edition's declared review time; that declaration is not independent review.
- Fixed database functions perform bounded locking followed by a fresh admission
  statement under Read Committed. Scope, durable ACL, enabled interest/bindings,
  source identity/content revision and all relevant sibling visibility are
  rechecked. Runtime roles receive only the fixed capabilities. PostgreSQL role,
  RLS, old-writer ordering and concurrent source-change tests remain release gates.
- JWT owner/admin actions publish or withdraw; reading remains available to
  authorized workspace readers. A bounded read-only source-reference operation supplies the exact current
  citation identities and composite revisions through the same SQL helper; no
  privileged SQL or guessed provider hash is needed. It requires a full set of
  1–100 unique feed rows and never supplies editorial approval. Preview, publish,
  reconciliation and by-id/day reads use explicit contracts. No receipt after a lost acknowledgement means
  unknown, never permission to retry blindly. A withdrawn key cannot resurrect
  content. Different input under an existing key conflicts.
- Withdrawal physically clears the payload and retains a minimal receipt.
  Source/scope invalidation is checked on read/replay and in a bounded cleanup
  pass on the existing worker's minute cadence, including import-only scopes.
  Its failure is isolated from assessment cleanup. No second scheduler, generic
  retention service or one-minute completion promise is introduced.
  After real publication, application rollback must also account for this
  cleanup responsibility: the older worker does not invoke it. Before retiring
  the last cleanup-capable runtime, resolve pending publication attempts and
  retain matching withdrawal receipts for all recorded editions, including
  hidden ones, or retain a qualified cleanup caller and verify erasure. A
  missing read is not evidence that stored content was cleared. The
  [runbook](preliminary-summary-publication.md#before-retiring-the-cleanup-capable-worker)
  describes the finite checks. This adds no merge condition before publication
  and does not require schema rollback or full-database restore.
- `/summaries/preliminary` accepts an explicit interest, local day, timezone and
  optional publication id; tenant/workspace come from the current session. The
  page labels preliminary, incomplete and not-Jev-assessed content, shows link
  hosts and discards stale content on refresh, access denial or workspace change.
  OpenAPI security uses the existing bearer transport without an explicit
  authorization argument that could shadow the session interceptor.

Transferred source: `6da90a9e48af044c61fde32d4e2babd8208f6508`; archive SHA-256
`4a8684667e033c3a20691670cc1d749519ab15a0ebb6beaf3447a7adf9a0cebb`. All 95
payload entries matched their manifest hashes and sizes, including seven daily
drafts and the index. No production IDs, source revisions, private review
snapshots or credentials were supplied by that archive. Unrelated GitHub Archive
changes were excluded from the recovered delivery.

### Current execution evidence

- The six focused HTTP/policy suites passed 54 tests; three additional HTTP
  authorization and cleanup/composition suites passed 20 tests. Token verification
  and storage ports in the HTTP fixture are synthetic; this proves transport and
  policy wiring, not production token issuance or database admission.
- Flutter 3.41.9 / Dart 3.11.5 match the repository pin, and locked frontend
  dependencies resolved. The initial Flutter invocation was stopped by automatic
  review because SDK environment detection attempted a link-local metadata
  request. Inspection of the exact SDK source established its supported `CI=true`
  short circuit and `FLUTTER_SUPPRESS_ANALYTICS=true` no-op analytics path. The
  version/dependency commands and pinned client generation then passed with both
  settings, without accessing metadata. OpenAPI and the 99-operation mobile
  contract match the generated clients. Full frontend analysis passed with no
  issues; 18 feature tests, one loopback HTTP test and 27 app/routing/architecture
  tests passed. The HTTP fixture uses synthetic responses, not production data.
  Both app regressions for a changed actor in the same workspace and replaced
  API runtime passed; the final architecture/routing/session set passed 29 tests.
  Shared-kernel and generated-client package suites passed 18 and 25 tests.
  Marionette debug visual qualification remains pending.
- An earlier integrated TypeScript 7 run passed with bounded compiler memory
  and parallelism (`GOMEMLIMIT=512MiB`, `GOMAXPROCS=2`). The later complete
  attempts after final additions were terminated without TypeScript diagnostics;
  the measured run received SIGKILL after 35.32 seconds at 1,707,832 KiB peak
  child RSS despite a smaller Go heap target. Moving the task's Flutter SDK out
  of tmpfs freed space but did not resolve this. There is no final local
  typecheck PASS; the unchanged full CI compiler remains mandatory. Earlier
  typed ESLint passed 75 changed code paths. The final delta lint attempt was
  also terminated (exit 137) without diagnostics and is not counted as PASS;
  the unchanged complete CI lint remains mandatory.
  Backend preliminary suites passed 42 tests and the exact pool/factory
  inventory passed 78 without raising connection budgets. The mixed
  durable-summary/in-memory-relevance cleanup defect uses one existing process
  lease; its 17 worker tests passed. Quality, migration, runtime-profile,
  tenant-guard and architecture checker scripts passed. Native PostgreSQL
  execution remains a CI gate.
- On collection head `1373b868`, auxiliary image, TypeScript 7 and subscription
  reproducibility workflows passed. The native outbox gate exposed a PostgreSQL
  P2002 shape with a hidden key under RLS. The repair recognizes only the exact
  redacted Prisma/driver shape, then requires a visible matching key in a fresh
  transaction before replay. It never treats the redacted constraint as proof
  of an idempotency collision. All 25 focused tests passed and independent review
  approved the repair; a fresh exact-head native run is still required.
- Candidate diagnostics: 216 release tests passed in a physical `/tmp` checkout;
  one existing root-only ownership test was skipped. The initial shared-workspace
  path failed its existing trust check because `/workspace` is writable by other
  users. Neither trust validation nor permissions were changed to make it pass.

### Bounded PostgreSQL supplement for publication

PostgreSQL 18.7 standalone execution applied both exact preliminary migrations
to a copy of current Prisma DDL with the actual historical canonical and RLS
functions. Ten stages completed, including a 25-hour DST edition, canonical
digest agreement, malformed disclosure and duplicate-citation rejection, and
catalog checks for protected ownership, forced RLS, fixed EXECUTE capabilities
and absence of raw runtime DML. Tested migration SHA-256 values:

- Storage: `e47d8bc2dabd2edf5f1150efb85a076588314d1b19b17e6b18fe415ca2c316ab`.
- Commands: `9fc71c0d1704749d418d80e30fc8736d61220f14a07823415924f2aaddfdef77`.

This is syntax/scalar/catalog evidence, not the full ordered migration history,
authenticated runtime/Prisma execution, concurrency, erasure through the worker
or application-image qualification. The actual-schema fixture remains in the
mandatory tenant-isolation CI job. Independent secondary review approved SQL,
native CI wiring, mixed cleanup, pool inventory and the narrow outbox repair;
root independently approved the outbox and worker/factory changes.

### Operator path and recovered editions

The [publication runbook](preliminary-summary-publication.md) covers current
feed selection, bounded citation capture, review, exact-body preview, stable-key
publication, unknown-result reconciliation, addressed read and withdrawal. The
seven restored Markdown files originally contained 59 claims and 67 link
occurrences (63 distinct HTTPS URLs), within the new payload bounds. A subsequent
primary-source editorial check retained 54 points in seven edited drafts, held
back five unsupported points and corrected six overstatements. Unverified
historical snapshot counts were removed from the publication text; repeated
topics and incomplete coverage remain disclosed. The separately delivered edited
package is still an input: current feed/source/binding IDs, revisions, actual
production review metadata and receipts are absent. Current source matching and
publication cannot be inferred from public-link checks or the prepared archive.

Source-reference HTTP and DTO tests plus the affected worker/use-case/provider
suites passed 48 tests. Generated contracts contain 99 operations; the complete
auth matrix passed for 89 protected operations. Seven exact preliminary policies
require durable JWT membership without API-key or dev-role alternatives. Four
additional matrix regression tests passed, and independent review approved the
new source-capture and auth-matrix integration. All existing policy checks stay
in force.

### Final integration findings before the next PR revision

The collection-head CI completed backend E2E, tenant isolation, feed promotion,
Reader Value V3, weekly manifest, backend build and Flutter jobs successfully.
Those results belong to `1373b868` and do not qualify the later preliminary
publication implementation. Unit shards exposed a real RSS compatibility
regression: the new 32-feed cap rejected the previously supported 12-query plus
24-feed request. The bound is now 36, with the 37th feed still rejected before
network activity. Cursor bytes and consumed-revision bounds are unchanged.
Existing full-fanout pruning, authentic-input/export and diagnostic regressions,
plus the current pool inventory, passed all 288 tests across five suites.

Read-only release preflight now optionally observes one explicit known cohort
transaction's terminal receipts and the current backend image identities through
existing allowed verbs. It does not infer a transaction, mutate host state,
reconcile the current cohort or authorize activation. Unknown/denied responses
remain unknown. Independent review approved this addition; strict release
typecheck passed and the release suite passed 223 tests, with one unchanged
root-only ownership skip and no failures. Three synthetic host tests prove these
read paths do not initialize state or trigger repair effects.

The local Marionette fixture compiled, but the local browser target crashed
before its extension became available; a separate Chrome startup then failed
with a socket permission error. This is not visual evidence. The existing
Flutter CI job now owns a bounded synthetic Marionette run using normal Chrome
sandboxing, semantic observations, source interaction and viewport/state
screenshots. Its exact-head runtime result is still required. No sandbox
disablement or visual-test skip is introduced.

### Integrated publication CI findings

On `970c0c40`, the five native outbox/recovery/scan-compatibility suites passed
all ten tests. Security/public contracts and all three auxiliary workflows
(TypeScript 7, subscription reproducibility and the PR-only Nomad image build)
passed. The complete backend lint and TypeScript commands passed, but their
static-quality job failed two independent contracts: the backup inventory lacked
the two preliminary tables, and the bootstrap ownership helper's three pinned
hashes still described its previous bytes. The immutable candidate reached
archive qualification and then failed runtime preparation; its original log
does not establish the exact failed command.

The repair adds both tables to the existing complete backup/restore inventory,
refreshes only the explicitly marked fixture evidence, and synchronizes the
three exact bootstrap pins after reviewing the six ownership exclusions. It
does not weaken hash checks, table ownership or runtime privileges. Existing
backup checks passed 17 tests, affected evidence/negative-smoke checks passed
53 tests, and the database-plan suite passed ten tests with two unchanged
root-only ownership skips. The candidate runner now reports finite stage and
exit/signal/timeout metadata without command arguments or process content;
real subprocess regressions and independent review passed. These local repairs
still need a fresh complete CI run and native candidate qualification.

The same head's [tenant-isolation job](https://github.com/777genius/social-monitor/actions/runs/47319726074/job/145009096327)
then passed all eight preliminary native-check groups after all 117 migrations
and bootstrap. Runtime and system logins exercised authority,
publication/replay/withdrawal, stale inputs, erasure, fanout bounds, Kyiv DST,
bounded cleanup and races. The successful marker is emitted only after every
group and fixture shutdown. Lost ACK is modeled after a real committed Prisma
transaction, not by interrupting the network. This establishes native database
behavior for PR merge `cce2ae148f41765993aca4ff428051d92262beba`; it does not
establish actual old/new image compatibility or the seven real publications.

Flutter analysis, tests and contracts passed on that head. Marionette stopped
at its Chrome preflight before starting the fixture because the runner's
root-owned executable has write mode bits that the new check had forbidden.
The repair checks the exact binary against its installed-package integrity
record and retains the normal browser sandbox; its seven local contract tests
passed. There is no visual PASS or screenshot evidence from that run.

Unit shard 6 exposed two stale expectations: the rejected RSS feed now correctly
retains `coverageUnknown`, and preview reads use the scoped SQL capability.
The latter test now also rejects a helper query after membership revocation,
instead of searching for an obsolete SQL shape. No product behavior changed
for these expectation repairs. The RSS suites passed 73 tests; preview/guard
suites passed eight. Local typed lint of the changed preview test was killed
with exit 137 and no diagnostics, so the unchanged full CI lint remains required.
