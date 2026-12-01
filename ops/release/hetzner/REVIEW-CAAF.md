# Reviewed d5 to caaf cohort transition

This compatibility proof is limited to the exact Git delta from
`d5e94b4264112583235b42fe2fd9fa1450b2af50` to
`caaf5570abd8755f2d6d3b0ed134f5091838b6e9`. The host independently observes
the complete path, mode and blob delta and requires its immutable digest. The
ordinary current-main, successful push CI, cohort snapshot, database, backup,
runtime, health and rollback checks still apply. Later changes are admitted
only through the existing CI/control-only continuation policy.

The product delta adds X historical missing-only collection. Its new writer
mode is opt-in, requires an X source and Serializable writes, and leaves the
default update mode unchanged. Its optional saved-item flag suppresses an
engagement refresh only for retained items in that mode. The Dockerfile adds
the missing-only helper to the image; there is no Prisma schema or migration
change in this delta. The other changes include tests, collection tooling and
the release controller's exact-migration implementation; production continues
to use its installed controller until a separate guarded controller update.
The retained X collector and agent runtime are not replaced by this cohort.

This review does not authorize a different runtime delta, modify the live
controller, prove complete upstream X coverage, or replace deployment and
rollback evidence. A changed reviewed blob or an added runtime continuation
must fail admission.
