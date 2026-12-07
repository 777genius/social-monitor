"""Fail-closed policies for independently gathered release, SQL and backup evidence."""
import re
import time
from prisma_history import summarize, timestamp
from contract import DIGEST, digest, fresh, require

REVIEW_CAAF_BASE = 'd5e94b4264112583235b42fe2fd9fa1450b2af50'
REVIEW_CAAF_HEAD = 'caaf5570abd8755f2d6d3b0ed134f5091838b6e9'
REVIEW_CAAF_DIGEST = 'sha256:677ead07ee1f51c7a586b3fe9e1d921a48cd269ca5d1e9d84582ad0d451bdefd'
REVIEW_CAAF_PATHS = frozenset((
    '.github/workflows/pull-request.yml',
    'Dockerfile',
    'docs/operations/collection-20261106/20261129-current-slot-x-rate-limit.patch',
    'docs/operations/collection-20261106/README.md',
    'docs/operations/collection-20261106/verify-20261129-patch.py',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item.insert-only.spec.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.ts',
    'libs/ingestion/features/execute-scan/source-engagement-sample-coordinator.spec.ts',
    'libs/ingestion/features/execute-scan/source-engagement-sample-coordinator.ts',
    'libs/ingestion/ports/source-item-repository.port.ts',
    'ops/ci/jest-inventory-exclusions.txt',
    'ops/release/hetzner/cohort_controller.py',
    'ops/release/hetzner/cohort_exact_relay_test.py',
    'ops/release/hetzner/cohort_wire.py',
    'ops/release/hetzner/contract.py',
    'ops/release/hetzner/controller.py',
    'ops/release/hetzner/evidence.py',
    'ops/release/hetzner/exact_migration_coordinator.py',
    'ops/release/hetzner/exact_migration_coordinator_test.py',
    'ops/release/hetzner/exact_migration_fence.py',
    'ops/release/hetzner/exact_migration_fence_test.py',
    'ops/release/hetzner/exact_migration_identity.py',
    'ops/release/hetzner/exact_migration_identity_test.py',
    'ops/release/hetzner/exact_migration_journal.py',
    'ops/release/hetzner/exact_migration_journal_test.py',
    'ops/release/hetzner/exact_migration_policy.py',
    'ops/release/hetzner/exact_migration_policy_test.py',
    'ops/release/hetzner/exact_migration_runner.py',
    'ops/release/hetzner/exact_migration_runner_test.py',
    'ops/release/hetzner/exact_migration_wire.py',
    'ops/release/hetzner/exact_migration_wire_test.py',
    'ops/release/hetzner/host_denial_codes.json',
    'ops/release/hetzner/install.py',
    'ops/release/hetzner/operator-adapter',
    'ops/release/hetzner/operator_adapter.py',
    'ops/release/hetzner/operator_adapter_test.py',
    'ops/release/hetzner/operator_exact_migration_test.py',
    'ops/release/hetzner/operator_github.py',
    'ops/release/hetzner/operator_restore.py',
    'ops/release/hetzner/operator_restore_test.py',
    'ops/release/hetzner/review_exact_migration_test.py',
    'scripts/lib/clean-real-day-provider-acquisition.spec.ts',
    'scripts/lib/clean-real-day-provider-acquisition.ts',
    'scripts/lib/x-historical-missing-only.postgres.spec.ts',
    'scripts/lib/x-historical-missing-only.spec.ts',
    'scripts/lib/x-historical-missing-only.ts',
    'scripts/migration-build-source-surface.spec.ts',
    'scripts/run-reader-summary-clean-real-day-collection.ts',
))


WORKER_README = 'apps/agent-runtime/README.md'
PACKAGE_CHECK = 'check:source-live-certification-evidence'

REVIEW_BASE = '81eca6a156ca890545a3c7219a7d9e6788476731'
REVIEW_HEAD = '231421b6b2ffe06a5cce9fa4af079e33ad8a7cdf'
REVIEW_DIGEST = 'sha256:4328f7712a0303c69f937e7f29a82949a7535be92c9b3d2ff1b56f7d69203be3'
REVIEW_PATHS = frozenset((
    'apps/x-collector/src/x_collector/grpc_service.py',
    'apps/x-collector/src/x_collector/rpc_drain.py',
    'apps/x-collector/src/x_collector/server.py',
    'apps/x-collector/tests/test_grpc_failure_diagnostic.py',
    'apps/x-collector/tests/test_health_monitor.py',
    'apps/x-collector/tests/test_rpc_drain_grpc.py',
    'apps/x-collector/tests/test_rpc_drain_shutdown.py',
    'apps/x-collector/tests/test_rpc_drain_synthetic.py',
    'libs/ingestion/adapters/source/hacker-news/hacker-news-client.port.ts',
    'libs/ingestion/adapters/source/hacker-news/hacker-news-multi-pass-collector.ts',
    'libs/ingestion/adapters/source/hacker-news/hacker-news-open-window-completeness.spec.ts',
    'libs/ingestion/adapters/source/hacker-news/hacker-news-source.provider.spec.ts',
    'libs/ingestion/adapters/source/hacker-news/http-hacker-news-client.ts',
    'libs/ingestion/adapters/source/reddit/reddit-historical-partial-scan.spec.ts',
    'libs/ingestion/adapters/source/reddit/reddit-multi-pass-collector.ts',
    'scripts/lib/clean-real-day-provider-acquisition.ts',
    'scripts/lib/clean-real-day-source-config-reader.spec.ts',
    'scripts/lib/clean-real-day-source-config-reader.ts',
))

# Narrow compatibility review of the merged GitHub Trending identity change.
REVIEW_746_BASE = 'c2ea8b7b8b33786b1ce5580c59a3bd5d29fac54b'
REVIEW_746_HEAD = 'b1a87f64fd414317a0f2cb5ceae6932133206c00'
REVIEW_746_DIGEST = 'sha256:c05fb6e0822fbfa509b5b56a63ee6f18f8d281585021224f2c29ee77e58c5b15'
REVIEW_746_PATHS = frozenset((
    'docs/iterations/2026-11-11-github-trending-runtime-smoke.md',
    'docs/iterations/2026-11-11-source-live-provider-evidence-validation.md',
    'libs/ingestion/adapters/persistence/github-trending-source-identities.ts',
    'libs/ingestion/adapters/persistence/in-memory-source-item.repository.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-ingestion-client.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item-batch-writer.ts',
    'libs/ingestion/adapters/persistence/prisma/prisma-source-item.repository.spec.ts',
    'libs/ingestion/adapters/source/github-trending-page/github-trending-page-snapshot-integrity.spec.ts',
    'libs/ingestion/domain/value-objects/github-trending-page.ts',
    'package.json',
    'scripts/check-source-line-cap.mjs',
    'scripts/check-source-live-certification-evidence.mjs',
    'scripts/check-source-provider-runtime-contract.ts',
    'scripts/ci/source-provider-github-trending-runtime-gate.test.mjs',
    'scripts/lib/source-live-certification-evidence-shape.test.mjs',
    'scripts/lib/source-live-provider-evidence-validation.mjs',
    'scripts/lib/source-live-provider-evidence-validation.test.mjs',
    'scripts/lib/source-provider-github-trending-runtime-smoke.ts',
))

# These are the only .mjs sources copied by the pinned Dockerfile below.
PACKAGE_COPIED_MJS = {'scripts/rewrite-build-aliases.mjs', 'scripts/run-with-timeout.mjs'}
# These CI sources are absent from the pinned Dockerfile's COPY closure.
PACKAGE_CI_TS = {'scripts/check-source-provider-runtime-contract.ts',
                 'scripts/capture-durable-backend-e2e-loop.ts',
                 'scripts/lib/durable-backend-e2e-scan-targets.ts',
                 'scripts/lib/durable-backend-e2e-citation-coverage.ts',
                 'scripts/lib/durable-backend-e2e-frontend-env.ts',
                 'scripts/lib/durable-backend-e2e-summary-memory-evidence.ts',
                 'scripts/check-yesterday-reader-summary-artifact-quality.ts',
                 'scripts/lib/reader-summary-artifact-technical-leak-policy.ts',
                 'scripts/lib/source-provider-github-issues-runtime-smoke.ts',
                 'scripts/lib/source-provider-github-trending-runtime-smoke.ts'}

# Narrow reviewed full delta; continuation remains limited to CI-only paths.
REVIEW_767_BASE = '5370589edec58f00826d7e0f532d27783143c8d2'
REVIEW_767_HEAD = 'a9d5ab1115f10a93f4b6e56030e4fed5dc2f02a8'
REVIEW_767_DIGEST = 'sha256:72be6e61b147b72c6bfd338992fa0811a32795b5a913afb8113a48a37a899cc1'
REVIEW_767_PATHS = frozenset((
    'Dockerfile',
    'apps/x-collector/src/x_collector/canonical_graph_compiler.py',
    'apps/x-collector/src/x_collector/scweet_adapter.py',
    'apps/x-collector/tests/support/canonical_graph_support.py',
    'apps/x-collector/tests/test_scweet_bounded_window.py',
    'docs/iterations/2026-11-14-durable-backend-e2e-pg-evidence.md',
    'libs/platform/persistence/src/postgres-runtime-pool-budget.spec.ts',
    'ops/deploy/x-late-window/README.md',
    'ops/deploy/x-late-window/ledger_admission.py',
    'ops/deploy/x-late-window/mode.sh',
    'ops/deploy/x-late-window/test_ledger_admission.py',
    'ops/deploy/x-late-window/test_mode.py',
    'package.json',
    'scripts/capture-durable-backend-e2e-loop.ts',
    'scripts/check-source-line-cap.mjs',
    'scripts/lib/clean-real-day-collection-report.ts',
    'scripts/lib/durable-backend-e2e-pg-evidence.test.mjs',
    'scripts/lib/durable-backend-e2e-pg-evidence.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-artifact.spec.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-artifact.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-cli.spec.ts',
    'scripts/lib/reader-summary-clean-real-day-collection-cli.ts',
    'scripts/lib/x-late-window.ts',
    'scripts/migration-build-source-surface.spec.ts',
    'scripts/run-reader-summary-clean-real-day-collection.ts',
))
REVIEW_767_DOCKERFILE = 'cba26666aced8bc63f5f69a1a60cb5bb4990742c'

# Exact reviewed November archive delta; this grants no collection authority.
REVIEW_764_BASE = 'e80a3870a5e87d8cbadb6dc0f9b69722c2cbc06e'
REVIEW_764_HEAD = '5a5e05f743f5ed447b7c9f15876a9d207d41b54a'
REVIEW_764_DIGEST = 'sha256:ff91dd1ec96f131927b47975c634525e8d95116134b242173b1e0dd0d5bbe788'
REVIEW_764_PATHS = frozenset((
    'Dockerfile', 'scripts/import-reddit-archive-missing.spec.ts',
    'scripts/import-reddit-archive-missing.ts', 'scripts/lib/rss-archive-missing-import.test.mjs',
    'scripts/lib/rss-archive-missing-normalizer.ts', 'scripts/lib/rss-archive-missing-policy.ts',
    'scripts/migration-build-source-surface.spec.ts', 'scripts/plan-rss-archive-missing-packets.ts',
))
REVIEW_764_DOCKERFILE = 'c236a80a697737692f21ccfb87721579e210cb18'



# Exact runtime anchor from the accepted #845/#846/#847/#848 reviews and 041
# main CI. Descendants may change CI-only paths only; this is no new live
# collection, shared-consumer activation or schema/migration authority.
REVIEW_041_BASE = '697b86f55a2763362ec7de9653d8e65f960461f6'
REVIEW_041_HEAD = '041c367926e2d6138d09048979c6b46a56c3077f'
REVIEW_041_DIGEST = 'sha256:bef1e94279e741d28fe92e0b80a6c3c5cc0225d597fa267f552e12d8b995b18e'
REVIEW_041_PATHS = frozenset((
    '.github/workflows/pull-request.yml',
    'apps/frontend/app/lib/src/composition/app_feature_route_builders.dart',
    'apps/frontend/app/test/preliminary_summary_main_discovery_http_test.dart',
    'apps/frontend/app/test/support/preliminary_summary_discovery_http_fixture.dart',
    'apps/frontend/app/test_driver/preliminary_discovery_fixture_server.dart',
    'apps/frontend/app/test_driver/preliminary_discovery_marionette.dart',
    'apps/frontend/features/summaries/lib/src/application/contracts/preliminary_summary_day_catalog.dart',
    'apps/frontend/features/summaries/lib/src/application/use_cases/load_preliminary_summary_day_use_case.dart',
    'apps/frontend/features/summaries/lib/src/domain/entities/preliminary_summary_day_edition.dart',
    'apps/frontend/features/summaries/lib/src/domain/value_objects/summary_period.dart',
    'apps/frontend/features/summaries/lib/src/infrastructure/api_clients/generated_preliminary_summary_day_catalog.dart',
    'apps/frontend/features/summaries/lib/src/presentation/components/preliminary_summary_day_section.dart',
    'apps/frontend/features/summaries/lib/src/presentation/components/published_unpublished_day_view.dart',
    'apps/frontend/features/summaries/lib/src/presentation/components/workspace_summary_period_shell.dart',
    'apps/frontend/features/summaries/lib/src/presentation/components/workspace_summary_period_toolbar.dart',
    'apps/frontend/features/summaries/lib/src/presentation/composition/published_summaries_feature_module.dart',
    'apps/frontend/features/summaries/lib/src/presentation/composition/published_summaries_feature_module_host.dart',
    'apps/frontend/features/summaries/lib/src/presentation/composition/summaries_feature_module.dart',
    'apps/frontend/features/summaries/lib/src/presentation/composition/summaries_feature_module_host.dart',
    'apps/frontend/features/summaries/lib/src/presentation/pages/published_summary_page.dart',
    'apps/frontend/features/summaries/lib/src/presentation/pages/summaries_feature_page.dart',
    'apps/frontend/features/summaries/lib/src/presentation/routes/published_summaries_feature_route.dart',
    'apps/frontend/features/summaries/lib/src/presentation/routes/summaries_feature_route.dart',
    'apps/frontend/features/summaries/lib/src/presentation/stores/preliminary_summary_day_store.dart',
    'apps/frontend/features/summaries/lib/src/presentation/stores/published_summary_store.dart',
    'apps/frontend/features/summaries/lib/src/presentation/workflows/published_summary_navigation_workflow.dart',
    'apps/frontend/features/summaries/lib/src/presentation/workflows/published_summary_refresh_workflow.dart',
    'apps/frontend/features/summaries/test/domain/value_objects/summary_period_test.dart',
    'apps/frontend/features/summaries/test/presentation/components/workspace_summary_unpublished_calendar_test.dart',
    'apps/frontend/features/summaries/test/presentation/stores/preliminary_summary_day_store_test.dart',
    'apps/frontend/features/summaries/test/presentation/stores/published_summary_current_day_navigation_test.dart',
    'apps/frontend/features/summaries/test/support/preliminary_summary_day_fixture.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/clients/reader_summaries_client.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/clients/reader_summaries_client.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/export.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/list_reader_summaries_response_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/list_reader_summaries_response_dto.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/preliminary_publication_address_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/preliminary_publication_address_dto.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_configuration_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_configuration_dto.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_counts_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_counts_dto.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_dto.g.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_provider_dto.dart',
    'apps/frontend/packages/generated_api/lib/src/generated/models/reader_post_assessment_audit_provider_dto.g.dart',
    'apps/frontend/packages/generated_api/test/reader_post_assessment_audit_transport_test.dart',
    'apps/x-collector/README.md',
    'apps/x-collector/pyproject.toml',
    'apps/x-collector/src/x_collector/adaptive_account_limits.py',
    'apps/x-collector/src/x_collector/canonical_graph_compiler.py',
    'apps/x-collector/src/x_collector/scweet_adapter.py',
    'apps/x-collector/src/x_collector/session_identity_verifier.py',
    'apps/x-collector/src/x_collector/session_refresh.py',
    'apps/x-collector/src/x_collector/sqlite_verified_session_repository.py',
    'apps/x-collector/src/x_collector/verified_session_provisioning.py',
    'apps/x-collector/tests/test_session_refresh_review_regressions.py',
    'apps/x-collector/tests/test_sqlite_verified_session_repository.py',
    'apps/x-collector/tests/test_verified_session_provisioning.py',
    'apps/x-collector/tests/test_verified_session_source_closure.py',
    'docs/operations/d5-target-application-rollback.md',
    'docs/operations/rss-continuation.md',
    'libs/contracts/rest/generated/flutter/social_monitor_api_client.dart',
    'libs/contracts/rest/generated/mobile-api-client.ts',
    'libs/contracts/rest/generated/mobile-client.contract.json',
    'libs/contracts/rest/openapi.snapshot.json',
    'libs/relevance/infrastructure/reader-value/reader-post-current-assessment-identity.adapter.ts',
    'libs/summary/adapters/persistence/prisma/preliminary-discovery-pglite.spec-support.ts',
    'libs/summary/adapters/persistence/prisma/prisma-preliminary-publication-discovery-candidates.spec.ts',
    'libs/summary/adapters/persistence/prisma/prisma-preliminary-publication-discovery-candidates.ts',
    'libs/summary/adapters/persistence/prisma/prisma-reader-post-assessment-audit.spec.ts',
    'libs/summary/adapters/persistence/prisma/prisma-reader-post-catalog.ts',
    'libs/summary/adapters/persistence/prisma/reader-post-assessment-audit-query.ts',
    'libs/summary/application/contracts/preliminary-publication-discovery.ts',
    'libs/summary/application/contracts/reader-post-assessment-audit.ts',
    'libs/summary/application/contracts/reader-post-assessment-identity.ts',
    'libs/summary/domain/reader-post-assessment-audit-outcome.spec.ts',
    'libs/summary/domain/reader-post-assessment-audit-outcome.ts',
    'libs/summary/domain/reader-post-assessment-audit.ts',
    'libs/summary/features/audit-reader-post-assessments/audit-reader-post-assessments.use-case.spec.ts',
    'libs/summary/features/audit-reader-post-assessments/audit-reader-post-assessments.use-case.ts',
    'libs/summary/features/discover-preliminary-publications/discover-preliminary-publications.spec-support.ts',
    'libs/summary/features/discover-preliminary-publications/discover-preliminary-publications.use-case.spec.ts',
    'libs/summary/features/discover-preliminary-publications/discover-preliminary-publications.use-case.ts',
    'libs/summary/interfaces/rest/preliminary-publication-address.dto.ts',
    'libs/summary/interfaces/rest/preliminary-publication.providers.ts',
    'libs/summary/interfaces/rest/reader-post-assessment-audit.controller.spec.ts',
    'libs/summary/interfaces/rest/reader-post-assessment-audit.dto.ts',
    'libs/summary/interfaces/rest/reader-posts.controller.ts',
    'libs/summary/interfaces/rest/reader-posts.providers.ts',
    'libs/summary/interfaces/rest/reader-summary-preliminary-discovery.controller.spec.ts',
    'libs/summary/interfaces/rest/reader-summary-response.dto.ts',
    'libs/summary/interfaces/rest/reader-summary.controller.ts',
    'ops/ci/release-e2e-fixture/Dockerfile',
    'ops/ci/release-e2e-fixture/operator.py',
    'ops/deploy/collector-coordination/README.md',
    'ops/deploy/collector-coordination/binding.py',
    'ops/deploy/collector-coordination/budget.py',
    'ops/deploy/collector-coordination/closure.py',
    'ops/deploy/collector-coordination/coordinator-hook.sh',
    'ops/deploy/collector-coordination/coordinator.py',
    'ops/deploy/collector-coordination/executor.py',
    'ops/deploy/collector-coordination/ledger.py',
    'ops/deploy/collector-coordination/ledger_test_support.py',
    'ops/deploy/collector-coordination/native_guard.py',
    'ops/deploy/collector-coordination/planner.py',
    'ops/deploy/collector-coordination/policy.py',
    'ops/deploy/collector-coordination/records.py',
    'ops/deploy/collector-coordination/terminal_evidence.py',
    'ops/deploy/collector-coordination/test_admission_round2_regressions.py',
    'ops/deploy/collector-coordination/test_budget.py',
    'ops/deploy/collector-coordination/test_closure.py',
    'ops/deploy/collector-coordination/test_coordinator_cli.py',
    'ops/deploy/collector-coordination/test_coordinator_review_regressions.py',
    'ops/deploy/collector-coordination/test_executor.py',
    'ops/deploy/collector-coordination/test_executor_review_regressions.py',
    'ops/deploy/collector-coordination/test_executor_round2_regressions.py',
    'ops/deploy/collector-coordination/test_hook_review_regressions.py',
    'ops/deploy/collector-coordination/test_ledger.py',
    'ops/deploy/collector-coordination/test_ledger_review_regressions.py',
    'ops/deploy/collector-coordination/test_ledger_round2_regressions.py',
    'ops/deploy/collector-coordination/test_native_guard.py',
    'ops/deploy/collector-coordination/test_planner.py',
    'ops/deploy/collector-coordination/test_process_crash.py',
    'ops/deploy/collector-coordination/test_reconcile.py',
    'ops/deploy/collector-coordination/test_records.py',
    'ops/deploy/collector-coordination/test_scheduling.py',
    'ops/deploy/collector-coordination/test_terminal_evidence.py',
    'ops/deploy/collector-coordination/test_terminal_io.py',
    'ops/ingestion/source-provider-certification.json',
    'ops/release/hetzner/adapter_denial.py',
    'ops/release/hetzner/adapter_denial_test.py',
    'ops/release/hetzner/backend_controller.py',
    'ops/release/hetzner/backend_probe_test.py',
    'ops/release/hetzner/cohort_controller.py',
    'ops/release/hetzner/controller.py',
    'ops/release/hetzner/evidence.py',
    'ops/release/hetzner/exact_d5_target_compensation_test.py',
    'ops/release/hetzner/exact_d5_target_journal_test.py',
    'ops/release/hetzner/exact_d5_target_partial_rollback_test.py',
    'ops/release/hetzner/exact_d5_target_policy.py',
    'ops/release/hetzner/exact_d5_target_policy_test.py',
    'ops/release/hetzner/exact_d5_target_publications.py',
    'ops/release/hetzner/exact_d5_target_publications_test.py',
    'ops/release/hetzner/exact_d5_target_rollback.py',
    'ops/release/hetzner/exact_d5_target_runtime.py',
    'ops/release/hetzner/exact_d5_target_runtime_test.py',
    'ops/release/hetzner/exact_d5_target_test_support.py',
    'ops/release/hetzner/exact_migration_coordinator.py',
    'ops/release/hetzner/exact_migration_identity.py',
    'ops/release/hetzner/exact_migration_identity_test.py',
    'ops/release/hetzner/exact_migration_journal.py',
    'ops/release/hetzner/exact_transition_profiles.py',
    'ops/release/hetzner/host.py',
    'ops/release/hetzner/host_denial_codes.json',
    'ops/release/hetzner/image_worker_qualification_test.py',
    'ops/release/hetzner/install.py',
    'ops/release/hetzner/install_test.py',
    'ops/release/hetzner/operator_adapter.py',
    'ops/release/hetzner/operator_adapter_test.py',
    'ops/release/hetzner/operator_database_catalog_test.py',
    'ops/release/hetzner/operator_github.py',
    'ops/release/hetzner/operator_probe.py',
    'ops/release/hetzner/worker_credentials_test.py',
    'ops/security/production-auth-matrix.json',
    'package.json',
    'scripts/check-mobile-client-contract.mjs',
    'scripts/check-openapi.ts',
    'scripts/check-production-auth-matrix.mjs',
    'scripts/check-review-ci.mjs',
    'scripts/check-review-ci.spec.ts',
    'scripts/ci/check-release-gate-ci.test.mjs',
    'scripts/ci/hetzner-release-host-denials.mts',
    'scripts/ci/hetzner-release-host-denials.test.mts',
    'scripts/ci/hetzner-release-observe.mts',
    'scripts/lib/reader-post-assessment-audit-auth.ts',
    'scripts/lib/source-binding-health-rest-smoke-support.ts',
    'scripts/reader-post-assessment-audit-auth.spec.ts',
    'scripts/reader-summary-date-lock.spec.ts',
    'test/support/reader-post-assessment-audit.ts',
    'test/support/reader-post-catalog.ts',
))


def package_check_key(key):
    return isinstance(key, str) and re.fullmatch(r'check:[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}', key) is not None


def frontend_source_path(path):
    """Flutter sources: tsc builds only *.ts (tsconfig.build.json) and the image runs node dist/, so these never
    change backend behaviour; the frontend ships as its own artifact. Any TypeScript stays a backend path."""
    return path.startswith('apps/frontend/') and re.search(r'\.[cm]?tsx?$', path) is None


def package_ci_path(path):
    return (path in ('package.json', 'ops/deploy/preliminary-web-admission/HN-AUDIT.md') or
            path in PACKAGE_CI_TS or path.startswith(('docs/', 'ops/release/')) or
            frontend_source_path(path) or
            re.fullmatch(r'scripts/lib/durable-backend-e2e-[a-z0-9-]+\.ts', path) is not None or
            path.startswith('scripts/') and path.endswith('.mjs') and path not in PACKAGE_COPIED_MJS or
            path.startswith(('scripts/ci/', 'ops/ci/')) and path.endswith('.mts'))


# Reviewed direct build closure: npm ci; npm run prisma:generate; npm run build;
# runtime CMD executes node directly. A new build contract needs a separate review.
PACKAGE_BUILD = {
    'files': {'Dockerfile': 'ec1487f1442ddd7a965f924bc3a3f889eb857239',
        'scripts/rewrite-build-aliases.mjs': '1155417025d95054290792f498b168051ff08d3e',
        'prisma.config.ts': '188ca3530882cbfaf2c6447ca9db04b1433e68c2',
        'tsconfig.build.json': '9ef33781c0953cd4485e380de32dec7e47dae5c8',
        'tsconfig.json': 'de2385308366a040932befc7bc30a37876609212'},
    'scripts': {'build': 'tsc -p tsconfig.build.json && node scripts/rewrite-build-aliases.mjs -p tsconfig.build.json',
                'prisma:generate': 'prisma generate --schema prisma/schema.prisma'},
    'absent_hooks': ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare',
                     'dependencies', 'prebuild', 'postbuild', 'preprisma:generate', 'postprisma:generate'],
}

# Reviewed stable closure present at both 697b86f and 041c367. This permits no
# transition to it: both trees must already use these exact files and scripts.
# npm ci's lock binds TypeScript 7.0.2 native platform packages and the 6.0.2
# rewrite API; package_fields_sha256 binds every manifest field except check:*.
PACKAGE_BUILD_CURRENT = {
    **PACKAGE_BUILD,
    'files': {**PACKAGE_BUILD['files'],
        'Dockerfile': 'b3cce4f1cb7f131ad5bcaca06a348a206ed9e8a1',
        'tsconfig.json': '36872c4b6db19c55780a4433d4c42afc3cb29ff0',
        'package-lock.json': '7723e634fba3ece688502f729a21443f1fb8c0a9',
        '.dockerignore': '67d67ec4bd9efc7bc72fde60fc11a32361b591b7'},
    'scripts': {**PACKAGE_BUILD['scripts'],
        'build': 'node node_modules/@typescript/native/bin/tsc -p tsconfig.build.json && node scripts/rewrite-build-aliases.mjs -p tsconfig.build.json'},
    'package_fields_sha256': 'sha256:31a685619fb783fdc07065cb406eeed7b5af2f5154791ddab7487a35b99ebc81',
    'absent_files': ['Dockerfile.dockerignore'],
}


def package_build_contract(reviewed_767=False, stable_767=False, reviewed_764=False, stable_764=False,
                           stable_current=False):
    if reviewed_764:
        return {**PACKAGE_BUILD, 'files': {**PACKAGE_BUILD['files'], 'Dockerfile': REVIEW_767_DOCKERFILE},
                'reviewed_dockerfile_after': REVIEW_764_DOCKERFILE}
    if stable_764:
        return {**PACKAGE_BUILD, 'files': {**PACKAGE_BUILD['files'], 'Dockerfile': REVIEW_764_DOCKERFILE}}
    if reviewed_767:
        return {**PACKAGE_BUILD, 'reviewed_dockerfile_after': REVIEW_767_DOCKERFILE}
    if stable_767:
        return {**PACKAGE_BUILD, 'files': {**PACKAGE_BUILD['files'], 'Dockerfile': REVIEW_767_DOCKERFILE}}
    if stable_current:
        return PACKAGE_BUILD_CURRENT
    return PACKAGE_BUILD


def package_script_proof(proof, base, head, delta, reviewed_767=False, reviewed_764=False,
                         reviewed_041=False):
    require(isinstance(proof, dict) and set(proof) == {'base', 'head', 'delta_sha256', 'changed_scripts',
            'before_blob', 'after_blob', 'before_sha256', 'after_sha256', 'build_contract_sha256'}
            and proof['base'] == base and proof['head'] == head and proof['delta_sha256'] == delta
            and isinstance(proof['changed_scripts'], list) and proof['changed_scripts']
            and all(package_check_key(key) for key in proof['changed_scripts'])
            and proof['changed_scripts'] == sorted(set(proof['changed_scripts']))
            and proof['build_contract_sha256'] in (
                {digest(package_build_contract(stable_current=True))} if reviewed_041 else
                {digest(package_build_contract(reviewed_764=True))} if reviewed_764 else
                {digest(package_build_contract(True))} if reviewed_767 else
                {digest(package_build_contract()), digest(package_build_contract(stable_767=True)),
                 digest(package_build_contract(stable_764=True)),
                 digest(package_build_contract(stable_current=True))}), 'backend-sensitive-files')
    require(all(isinstance(proof[k], str) and re.fullmatch(r'[0-9a-f]{40}', proof[k])
                for k in ('before_blob', 'after_blob')) and
            all(isinstance(proof[k], str) and re.fullmatch(DIGEST, proof[k])
                for k in ('before_sha256', 'after_sha256')), 'backend-sensitive-files')


# Hash of the sorted 1,018 observed paths at the immutable reviewed head.
EXACT_REVIEW_PATHS_SHA256 = 'sha256:e876340a9fcb84e454661aa7c924d243e82414af90b9ddf511a8e238a40bea8a'


def exact_transition_proof(proof, delta, evidence, base, candidate, snapshot, paths):
    # Import lazily: the observer imports this module for database validation.
    import exact_migration_policy as exact
    fields = {'schema', 'base', 'target', 'ci_run_id', 'ci_run_attempt', 'delta_sha256',
              'changed_path_count', 'reviewed_head', 'reviewed_delta_sha256',
              'continuation_sha256', 'jobs_sha256', 'non_target_snapshot_sha256'}
    jobs = evidence.get('job_observations')
    require(isinstance(proof, dict) and set(proof) == fields
            and base == exact.BASE and proof['schema'] == 'social-monitor-exact-transition-delta-v1'
            and proof['base'] == base and proof['target'] == candidate
            and proof['reviewed_head'] == exact.TARGET and proof['reviewed_delta_sha256'] == exact.DELTA
            and proof['delta_sha256'] == delta['delta_sha256']
            and type(proof['changed_path_count']) is int and proof['changed_path_count'] == len(paths)
            and paths == sorted(set(paths))
            and isinstance(proof['ci_run_id'], str) and re.fullmatch(r'[1-9][0-9]{0,14}', proof['ci_run_id'])
            and proof['ci_run_id'] == evidence.get('ci_run_id')
            and type(proof['ci_run_attempt']) is int and 1 <= proof['ci_run_attempt'] <= 1000
            and type(evidence.get('run_attempt')) is int and proof['ci_run_attempt'] == evidence['run_attempt']
            and isinstance(jobs, list) and jobs
            and all(isinstance(job, dict) and type(job.get('run_id')) is int
                    and str(job['run_id']) == proof['ci_run_id']
                    and type(job.get('run_attempt')) is int and job['run_attempt'] == proof['ci_run_attempt']
                    and job.get('conclusion') == 'success' for job in jobs)
            and evidence['jobs'] == [job['conclusion'] for job in jobs]
            and proof['jobs_sha256'] == digest(jobs)
            and proof['non_target_snapshot_sha256'] == snapshot
            and isinstance(proof['continuation_sha256'], str)
            and re.fullmatch(DIGEST, proof['continuation_sha256']), 'backend-sensitive-files')
    continuation = set() if candidate == exact.TARGET else set(exact.CONTINUATION_RUNTIME) | set(exact.CONTINUATION_STATIC)
    require(continuation.issubset(paths) and len(paths) == exact.DELTA_PATH_COUNT + len(continuation)
            and digest([path for path in paths if path not in continuation]) == EXACT_REVIEW_PATHS_SHA256
            and (candidate != exact.TARGET or (proof['delta_sha256'] == exact.DELTA
                 and proof['continuation_sha256'] == digest([])
                 and proof['ci_run_id'] == exact.CI_RUN and proof['ci_run_attempt'] == exact.CI_ATTEMPT)),
            'backend-sensitive-files')


def backend_compatibility(evidence, revisions, candidate, snapshot):
    """New fixed cohort policy; no assertions of independent human approval."""
    require(evidence.get('policy') == 'backend-cohort-ci-v1' and
            evidence.get('non_target_snapshot_sha256') == snapshot and
            evidence.get('api_revision') == revisions['api'] and
            evidence.get('worker_revision') == revisions['jev-intelligence-worker'] and
            evidence.get('main_sha') == candidate and evidence.get('head_sha') == candidate and
            evidence.get('event') == 'push' and evidence.get('branch') == 'main' and
            evidence.get('legacy_workflow') == 'disabled_manually' and
            isinstance(evidence.get('jobs'), list) and evidence['jobs'] and
            all(status == 'success' for status in evidence['jobs']), 'backend-ci')
    deltas = evidence.get('deltas')
    require(isinstance(deltas, dict) and set(deltas) == set(revisions), 'backend-deltas')
    exact_services, current_services = set(), set()
    hn_services = set()
    for service, base in revisions.items():
        delta = deltas[service]
        require(delta.get('base') == base and delta.get('head') == candidate and
                delta.get('complete_delta') is True and re.fullmatch(DIGEST, delta.get('delta_sha256', '')),
                'backend-delta-binding')
        paths = delta.get('changed_paths')
        require(isinstance(paths, list) and all(isinstance(p, str) and p and '..' not in p.split('/')
                and not p.startswith('/') for p in paths) and (paths or base == candidate), 'backend-delta-paths')
        exact_proof = delta.get('reviewed_exact_transition')
        d5_proof = delta.get('reviewed_d5_target_transition')
        require(exact_proof is None or d5_proof is None, 'backend-sensitive-files')
        if d5_proof is not None:
            from exact_d5_target_policy import proof as d5_target_proof
            d5_target_proof(d5_proof, delta, evidence, base, candidate, snapshot, paths)
            exact_services.add(service)
        if exact_proof is not None:
            exact_transition_proof(exact_proof, delta, evidence, base, candidate, snapshot, paths)
            exact_services.add(service)
        reviewed = None
        review_paths = frozenset()
        hn_proof = delta.get('reviewed_hn823')
        if hn_proof is not None:
            import hn823_release_profile as hn823
            require(exact_proof is None and d5_proof is None, 'backend-sensitive-files')
            hn823.proof(hn_proof, delta, base, candidate, paths,
                         build_contract=PACKAGE_BUILD_CURRENT, is_ci_path=package_ci_path)
            reviewed, review_paths = hn_proof, hn823.ANCHOR_PATHS
            hn_services.add(service)
        reviews = (('reviewed_231421', REVIEW_BASE, REVIEW_DIGEST, REVIEW_PATHS),
                   ('reviewed_041', REVIEW_041_BASE, REVIEW_041_DIGEST, REVIEW_041_PATHS),
                   ('reviewed_746', REVIEW_746_BASE, REVIEW_746_DIGEST, REVIEW_746_PATHS),
                   ('reviewed_767', REVIEW_767_BASE, REVIEW_767_DIGEST, REVIEW_767_PATHS),
                   ('reviewed_764', REVIEW_764_BASE, REVIEW_764_DIGEST, REVIEW_764_PATHS),
                   ('reviewed_caaf', REVIEW_CAAF_BASE, REVIEW_CAAF_DIGEST, REVIEW_CAAF_PATHS))
        for field, expected_base, expected_digest, expected_paths in reviews:
            proof = delta.get(field)
            if proof is None:
                continue
            require(exact_proof is None and d5_proof is None and reviewed is None and base == expected_base and isinstance(proof, dict) and
                    set(proof) == {'base', 'head', 'delta_sha256', 'review_delta_sha256', 'continuation'} and
                    proof['base'] == base and proof['head'] == candidate and
                    proof['delta_sha256'] == delta['delta_sha256'] and
                    proof['review_delta_sha256'] == expected_digest and
                    isinstance(proof['continuation'], list) and
                    all(isinstance(p, str) and package_ci_path(p) for p in proof['continuation']) and
                    paths == sorted(expected_paths | set(proof['continuation'])),
                    'backend-sensitive-files')
            reviewed, review_paths = proof, expected_paths
            if field == 'reviewed_041':
                require(proof['continuation'] == sorted(set(proof['continuation']))
                        and (candidate != REVIEW_041_HEAD or proof['continuation'] == []
                             and delta['delta_sha256'] == REVIEW_041_DIGEST), 'backend-sensitive-files')
                current_services.add(service)
        allowed = lambda p: package_ci_path(p) or reviewed is not None and p in review_paths
        if 'package.json' in paths and exact_proof is None and d5_proof is None:
            require(all(allowed(p) for p in paths),
                    'backend-sensitive-files')
            package_script_proof(delta.get('package_scripts'), base, candidate, delta['delta_sha256'],
                                 reviewed is not None and review_paths == REVIEW_767_PATHS,
                                 reviewed is not None and review_paths == REVIEW_764_PATHS,
                                 service in current_services or service in hn_services)
        # Shared libs also run in retained consumers (including summary via delivery
        # composition). Current-version CI does not prove mixed-version compatibility.
        # This limited lane refuses all shared-library changes; it is not an all-backend
        # automatic release. Compose source is not activated:
        # only immutable host roots, runtime fingerprints and two image fields are used.
        denied = ('prisma/', 'libs/', 'apps/ingestion-worker/', 'apps/agent-runtime/',
                  'apps/x-collector/', 'apps/delivery-service/', 'apps/event-relay/')
        lifecycle = {'Dockerfile', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json',
            'scripts/rewrite-build-aliases.mjs',
            'apps/intelligence-worker/src/main.ts',
            'apps/intelligence-worker/src/worker-shutdown-marker.ts',
            'apps/intelligence-worker/src/worker-shutdown-marker.spec.ts',
            'apps/intelligence-worker/src/intelligence-worker.module.spec.ts',
            'apps/intelligence-worker/src/worker-shutdown-signal.spec.ts',
            'apps/intelligence-worker/src/worker-shutdown-signal.fixture.mts',
            'apps/intelligence-worker/src/worker-shutdown-signal.fixture.cts'}
        require(not any(not p.startswith('docs/') and p != WORKER_README and
                ((p in lifecycle and p != 'package.json') or p.startswith(denied) or p.rsplit('/', 1)[-1] == 'schema.prisma' or
                 '/prisma/migrations/' in p) and exact_proof is None and d5_proof is None
                and not (reviewed is not None and p in review_paths) for p in paths), 'backend-sensitive-files')
    require(not exact_services or exact_services == set(revisions) == {'api', 'jev-intelligence-worker'},
            'backend-sensitive-files')
    require(not current_services or current_services == set(revisions) == {'api', 'jev-intelligence-worker'}
            and deltas['api']['reviewed_041'] == deltas['jev-intelligence-worker']['reviewed_041'],
            'backend-sensitive-files')
    require(not hn_services or hn_services == set(revisions) == {'api', 'jev-intelligence-worker'}
            and deltas['api']['reviewed_hn823'] == deltas['jev-intelligence-worker']['reviewed_hn823'],
            'backend-sensitive-files')
    result = {'policy': 'backend-cohort-ci-v1', 'deltas': deltas,
              'run_attempt': evidence['run_attempt'], 'jobs_sha256': digest(evidence['job_observations'])}
    if exact_services:
        field = ('reviewed_d5_target_transition' if 'reviewed_d5_target_transition' in deltas['api']
                 else 'reviewed_exact_transition')
        require(deltas['api'].get(field) is not None and deltas['api'].get(field) ==
                deltas['jev-intelligence-worker'].get(field), 'backend-sensitive-files')
        result['exact_transition'] = True
    return result


def compatibility(evidence, revision, candidate):
    require(evidence.get('production_revision') == revision
            and evidence.get('diff_base') == revision and evidence.get('diff_head') == candidate
            and evidence.get('complete_delta') is True, 'compatibility-base')
    paths = evidence.get('changed_paths')
    require(isinstance(paths, list) and paths and all(isinstance(p, str) and p
            and '..' not in p.split('/') and not p.startswith('/') for p in paths), 'changed-path-evidence')
    # Only product code/config roots are risky; prose mentioning workers is harmless.
    denied = ('prisma/', 'apps/intelligence-worker/', 'apps/ingestion-worker/',
              'apps/agent-runtime/', 'apps/x-collector/', 'libs/agent-runtime/', 'ops/compose/')
    def sensitive(path):
        if path.startswith('docs/') or path == WORKER_README:
            return False
        leaf = path.rsplit('/', 1)[-1]
        return path.startswith(denied) or leaf == 'schema.prisma' or '/prisma/migrations/' in path \
            or bool(re.fullmatch(r'(?:docker-compose|compose)(?:[.-][a-zA-Z0-9_-]+)*\.ya?ml', leaf))
    require(not any(sensitive(p) for p in paths), 'sensitive-files')
    delta = evidence.get('delta_sha256', '')
    require(re.fullmatch(DIGEST, delta), 'compatibility-delta')
    proof = evidence.get('compatibility')
    require(isinstance(proof, dict) and proof.get('base') == revision
            and proof.get('head') == candidate and proof.get('delta_sha256') == delta
            and proof.get('paths_sha256') == digest(paths)
            and proof.get('independent_review') is True
            and proof.get('all_shared_dependencies_reviewed') is True
            and proof.get('compatible') is True and re.fullmatch(DIGEST, proof.get('evidence_sha256', '')),
            'compatibility-unreviewed')
    return {'production_revision': revision, 'delta_sha256': delta,
            'paths_sha256': digest(paths), 'compatibility_sha256': digest(proof)}


def historical_database(evidence, migrations, system_identifier=None):
    """Validate retained observation authority and every attempt, without live age checks."""
    require(isinstance(evidence, dict), 'database-evidence')
    require(type(evidence.get('server_major')) is int and evidence['server_major'] == 18
            and evidence.get('read_only_role') is True
            and evidence.get('transaction_read_only') is True, 'database-evidence')
    proof = evidence.get('history')
    applied, failed = summarize(proof)
    require(all(proof[k] == evidence.get(k) for k in
                ('system_identifier', 'database', 'observer_role', 'port'))
            and (system_identifier is None or proof['system_identifier'] == system_identifier),
            'history-binding')
    require(type(evidence.get('observed_at')) is int and evidence['observed_at'] >= 0
            and timestamp(proof['observed_at']).timestamp() <= evidence['observed_at'] + 1,
            'stale-evidence')
    require(evidence.get('applied_migrations') == applied and evidence.get('failed_migrations') == failed,
            'history-summary')
    require(not failed, 'database-evidence')
    actual = [{'name': r['name'], 'checksum': r['checksum']} for r in applied]
    require(actual == migrations, 'migration-required')
    # Persist only the finite observation contract, including every attempt.
    fields = ('server_major', 'system_identifier', 'database', 'observer_role', 'port',
              'read_only_role', 'transaction_read_only', 'history', 'applied_migrations',
              'failed_migrations', 'observed_at', 'version', 'sha', 'ci_run_id', 'archive_sha256', 'image_id')
    return {k: evidence[k] for k in fields if k in evidence}


def database(evidence, migrations, system_identifier=None, max_age=300):
    observation = historical_database(evidence, migrations, system_identifier)
    observed = timestamp(observation['history']['observed_at']).timestamp()
    require(0 <= time.time() - observed <= max_age
            and 0 <= observation['observed_at'] + 1 - observed <= max_age + 1, 'stale-evidence')
    return observation


def backup(evidence, binding, config, lane='migration-free', live=None, config_hash=None):
    fresh(evidence.get('verified_at'), config['evidence_max_age_seconds'])
    fresh(evidence.get('completed_at'), config['backup_max_age_seconds'])
    require(evidence.get('receipt_digest') == digest(binding), 'backup-receipt-binding')
    bound = {}
    fields = ('format', 'reference', 'completed_at', 'verified_at', 'receipt_digest')
    if evidence.get('format') == 'pgbackrest-full':
        extra = ('stanza', 'repository', 'backup_id', 'started_at', 'stop', 'status_code',
                 'error', 'backup_type', 'server_major', 'pgbackrest_version', 'wrapper')
        require(evidence.get('backup_type') == 'full' and evidence.get('status_code') == 0
                and type(evidence.get('status_code')) is int and evidence.get('error') is False
                and evidence.get('server_major') == 18
                and type(evidence.get('started_at')) is int
                and type(evidence.get('stop')) is int
                and 0 <= evidence['started_at'] <= evidence['completed_at'] == evidence.get('stop'), 'backup-unverified')
        require(all(isinstance(evidence.get(k), str) and re.fullmatch(r'[a-zA-Z0-9_.-]{1,100}', evidence[k])
                    for k in ('stanza', 'repository', 'pgbackrest_version'))
                and re.fullmatch(r'[0-9]{8}-[0-9]{6}F', evidence.get('backup_id', ''))
                and evidence.get('reference') == 'pgbackrest:{stanza}:{repository}:{backup_id}'.format(**evidence),
                'backup-reference')
        bound = backup_identity(evidence, config, live, config_hash)
    else:
        # A distinct, separately approved lane may reuse this validator; never this controller.
        require(lane == 'approved-migration' and evidence.get('format') == 'pg_dump-Fc', 'backup-lane')
        extra = ('restore_list_ok', 'sha256_verified', 'backup_sha256')
        require(evidence.get('restore_list_ok') is True and evidence.get('sha256_verified') is True
                and re.fullmatch(DIGEST, evidence.get('backup_sha256', '')), 'backup-unverified')
        require(isinstance(evidence.get('reference'), str)
                and evidence['reference'].startswith('host-backup:') and len(evidence['reference']) <= 200,
                'backup-reference')
    receipt = {**{k: evidence[k] for k in (*fields, *extra)}, **bound}
    return {**receipt, 'evidence_sha256': digest(receipt)}


def backup_identity(evidence, config, live, config_hash):
    """Join independently observed live PG, exact info entry and repo-get artifact."""
    from contract import validate_backup_identity
    identity = config.get('backup_identity')
    validate_backup_identity(identity)
    require(isinstance(live, dict) and live.get('server_major') == 18
            and live.get('method') in ('pg_controldata', 'pg_control_system')
            and live.get('system_identifier') == identity['system_identifier'], 'backup-live-identity')
    fresh(live.get('observed_at'), config['evidence_max_age_seconds'])
    require(all(evidence.get(k) == v for k, v in identity.items())
            and re.fullmatch(DIGEST, config_hash or '')
            and evidence.get('config_sha256') == config_hash
            and type(evidence.get('database_id')) is int and evidence['database_id'] > 0
            and type(evidence.get('repo_key')) is int
            and evidence['repo_key'] == int(identity['repository']), 'backup-config-identity')
    manifest = evidence.get('manifest')
    require(isinstance(manifest, dict) and set(manifest) == {
        'path', 'sha256', 'bytes', 'label', 'started_at', 'stop', 'system_identifier',
        'server_major', 'database_id', 'backup_type', 'backrest_checksum', 'checksum_verified'},
        'backup-artifact')
    require(manifest['path'] == 'backup/{stanza}/{backup_id}/backup.manifest'.format(**evidence)
            and re.fullmatch(DIGEST, manifest.get('sha256', ''))
            and type(manifest['bytes']) is int and 0 < manifest['bytes'] <= 16 * 1024**2
            and re.fullmatch(r'[0-9a-f]{40}', manifest.get('backrest_checksum', ''))
            and manifest['checksum_verified'] is True
            and manifest['label'] == evidence['backup_id']
            and all(manifest.get(k) == evidence.get(k) for k in (
                'started_at', 'stop', 'system_identifier', 'server_major', 'database_id', 'backup_type')),
            'backup-artifact-binding')
    artifact = evidence.get('repo_get')
    require(isinstance(artifact, dict) and set(artifact) == {
        'wrapper', 'config_path', 'config_sha256', 'stanza', 'repository', 'repository_id',
        'path', 'sha256', 'bytes', 'status_code'}
        and type(artifact['status_code']) is int and artifact['status_code'] == 0
        and all(artifact.get(k) == evidence.get(k) for k in (
            'wrapper', 'config_path', 'config_sha256', 'stanza', 'repository', 'repository_id'))
        and all(artifact.get(k) == manifest.get(k) for k in ('path', 'sha256', 'bytes')),
        'backup-repo-get-binding')
    # Copy only the finite contract fields, never raw manifest/config/repository credentials.
    return {**{k: evidence[k] for k in ('config_path', 'config_sha256', 'repository_id',
            'system_identifier', 'database_id', 'repo_key', 'manifest', 'repo_get')},
            'live_identity': {k: live[k] for k in
                ('observed_at', 'method', 'system_identifier', 'server_major')}}
