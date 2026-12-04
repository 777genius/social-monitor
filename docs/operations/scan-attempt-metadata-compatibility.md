# Scan-attempt metadata compatibility

Issue [#831](https://github.com/777genius/social-monitor/issues/831) records an old-writer incompatibility in `20261130130000_scan_attempt_failure_metadata`. A failed attempt can carry diagnostics that the older application does not know to clear when moving it to RUNNING or SUCCEEDED. The existing CHECK correctly rejects that inconsistent row.

The additive `20261204110000_scan_attempt_legacy_metadata_compatibility` migration installs a small invoker trigger. When leaving FAILED it clears inherited, unchanged failure metadata. The CHECK and published migration history stay intact; newly supplied invalid metadata is still rejected. The trigger does not update other rows, grant runtime privileges or execute external work.

## Release and application rollback

1. Reconcile the failed activation and current cohort using the existing supported release mechanism. Bind the exact target image, source, migration delta, current CI and actual writer roles.
2. Hold the existing writer coordination across applying the original metadata migration and this compatibility migration. The intermediate schema is not backward compatible. A five-second lock timeout fails before installing a trigger if the DDL cannot acquire its lock; reconcile any migration failure before retry.
3. Verify metadata-bearing old/new writer transitions under the actual target roles, then resume the coordinated writers. Do not reuse the historic exact-transition pins or restore receipt for this target.
4. For an authorized application rollback retain the compatible schema and its trigger. Do not restore an old whole-database backup to undo this additive column: later writes must be preserved.

This repair does not itself close #831, authorize activation, prove backup restoration or qualify other application changes. Disaster recovery remains a separate obligation with current backup/cutoff evidence.

## Regression boundary

The mandatory isolated PostgreSQL gate applies both committed migrations and reproduces the old writer failure before applying the correction. It checks old/new RUNNING and SUCCEEDED transitions, competing writers, CHECK preservation and cross-workspace isolation.

The legacy repository fixture retains the actual `d5e94b4264112583235b42fe2fd9fa1450b2af50` implementation (blob `1d7b8e8fd4f7887ac3fb9a05a00f211c38fc05be`), with imports relocated. Both writers use the current generated Prisma transport in this fixture. It proves compatibility of the old repository's update shape, not the complete old generated client or deployment image. The test uses a role without superuser, BYPASSRLS or system capability.

Tests and rollout checks must be recorded after execution; this document is not a PASS receipt.
