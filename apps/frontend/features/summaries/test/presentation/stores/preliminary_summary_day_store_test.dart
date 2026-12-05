import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_preliminary_summary_day_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/open_reader_source_use_case.dart';
import 'package:social_monitor_summaries/src/domain/entities/preliminary_summary_day_edition.dart';
import 'package:social_monitor_summaries/src/infrastructure/data_sources/callback_reader_source_launcher.dart';
import 'package:social_monitor_summaries/src/presentation/stores/preliminary_summary_day_store.dart';

import '../../support/preliminary_summary_day_fixture.dart';

void main() {
  late DeferredPreliminaryDayCatalog catalog;
  late PreliminarySummaryDayStore store;
  late List<Uri> opened;
  setUp(() {
    catalog = DeferredPreliminaryDayCatalog();
    opened = [];
    store = PreliminarySummaryDayStore(
      scope: const WorkspaceScope(
        tenantId: 'synthetic-tenant',
        workspaceId: 'synthetic-workspace',
      ),
      timezones: const ['UTC', 'Europe/Kyiv'],
      load: LoadPreliminarySummaryDayUseCase(catalog),
      openReaderSource: OpenReaderSourceUseCase(
        CallbackReaderSourceLauncher(opened.add),
      ),
    );
  });
  tearDown(() => store.dispose());

  // A previous day's slower success must never replace the selected day.
  test('late previous-day result cannot restore old editorial text', () async {
    final old = store.load('2026-11-26');
    final current = store.load('2026-11-27');
    catalog.pending[1].complete(
      Result.success(
        preliminaryDayEditions(title: 'Current', localDay: '2026-11-27'),
      ),
    );
    await current;
    catalog.pending[0].complete(
      Result.success(
        preliminaryDayEditions(title: 'Old', localDay: '2026-11-26'),
      ),
    );
    await old;
    final editions =
        (store.state as ReadyViewState<List<PreliminarySummaryDayEdition>>)
            .value;
    expect(editions.single.summary.title, 'Current');
    expect(editions.single.summary.localDay, '2026-11-27');
  });

  test(
    'refresh revokes displayed text and source actions before access revalidation',
    () async {
      final source = Uri.parse('https://example.test/source');
      final initial = store.load('2026-11-26');
      catalog.pending.single.complete(
        Result.success(
          preliminaryDayEditions(title: 'Visible', localDay: '2026-11-26'),
        ),
      );
      await initial;
      await store.openSource('unrelated-publication', source);
      await store.openSource(
        'synthetic-publication',
        Uri.parse('https://example.test/unrelated'),
      );
      expect(opened, isEmpty);
      await store.openSource('synthetic-publication', source);
      expect(opened, [source]);

      final refresh = store.refresh();
      expect(
        (store.state as LoadingViewState<List<PreliminarySummaryDayEdition>>)
            .previousValue,
        isNull,
      );
      await store.openSource('synthetic-publication', source);
      expect(opened, [source]);
      catalog.pending[1].complete(
        const Result.failure(
          ForbiddenFailure(message: 'Synthetic access denied'),
        ),
      );
      await refresh;
      expect(
        store.state,
        isA<PermissionRequiredViewState<List<PreliminarySummaryDayEdition>>>(),
      );
      await store.openSource('synthetic-publication', source);
      expect(opened, [source]);
    },
  );
}
