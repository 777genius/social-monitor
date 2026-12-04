# Social Monitor: bounded reliability repair

Status: implementation plan, 4 December 2026. Delivery PR: #834.
This is not evidence of completed tests, deployment or publication.

## Goal

Preserve collected data, expose partial results honestly, respect cooldowns,
and recover without duplicate effects. Reuse existing provider, cursor, job,
outbox and release boundaries. Integrate useful parts of #819, #820, #821,
#830, #833, #817 and #816 into one reviewed PR.

Seven-day publication #826 is a separate outcome within the handoff. Previous
WIP and private drafts are absent here. Complete implementation with synthetic
fixtures, request the original artifacts, and never mark real days published
from tests or invented content.

## Baseline assessment

Engineering judgments about main `3d80474c` and current PR heads:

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
   architecture/contracts and CI on integrated head.
4. Independent final diff review, fixes and affected reruns. Queued/skipped is not PASS.
5. Reconcile current failed release and exact target through supported release
   mechanisms. Preserve branch protection and release authority. Local tests
   alone do not qualify production activation.
6. Merge after actual required gates; verify main/deploy. Close superseded
   PRs/issues only for proven outcomes. Name unavailable inputs/access precisely.

## Evidence log

Audits confirmed RSS suffix loss, X partial mismatch, Telegram identity gap
and old-writer metadata incompatibility. #834 WIP/private index paths were
checked for existence only and are absent. Tests/reviews will be recorded after
execution; the original seven publications remain unverified.
