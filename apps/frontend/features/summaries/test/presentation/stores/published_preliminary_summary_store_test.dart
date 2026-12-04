import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/application/use_cases/load_published_preliminary_summary_use_case.dart';
import 'package:social_monitor_summaries/src/application/use_cases/open_reader_source_use_case.dart';
import 'package:social_monitor_summaries/src/domain/entities/published_preliminary_summary.dart';
import 'package:social_monitor_summaries/src/infrastructure/data_sources/callback_reader_source_launcher.dart';
import 'package:social_monitor_summaries/src/presentation/stores/published_preliminary_summary_store.dart';

import '../../support/published_preliminary_summary_fixture.dart';

void main() {
  late DeferredPreliminaryCatalog catalog;
  late PublishedPreliminarySummaryStore store;
  late List<Uri> opened;
  setUp(() {
    catalog = DeferredPreliminaryCatalog();
    opened = [];
    store = PublishedPreliminarySummaryStore(
      load: LoadPublishedPreliminarySummaryUseCase(catalog),
      openReaderSource: OpenReaderSourceUseCase(
        CallbackReaderSourceLauncher(opened.add),
      ),
    );
  });
  tearDown(() => store.dispose());

  test(
    'a late response cannot restore the previous workspace or day',
    () async {
      final old = store.load(preliminaryQuery());
      final current = store.load(
        preliminaryQuery(
          workspaceId: 'other-workspace',
          localDay: '2026-11-27',
        ),
      );
      catalog.pending[1].complete(
        Result.success(
          preliminarySummary(title: 'Current', localDay: '2026-11-27'),
        ),
      );
      await current;
      catalog.pending[0].complete(
        Result.success(preliminarySummary(title: 'Old')),
      );
      await old;
      expect(
        (store.state as ReadyViewState<PublishedPreliminarySummary>)
            .value
            .title,
        'Current',
      );
    },
  );

  test(
    'refresh clears old text immediately and access or withdrawal removes it',
    () async {
      final initial = store.load(preliminaryQuery());
      catalog.pending[0].complete(Result.success(preliminarySummary()));
      await initial;
      final refresh = store.refresh();
      expect(
        (store.state as LoadingViewState<PublishedPreliminarySummary>)
            .previousValue,
        isNull,
      );
      catalog.pending[1].complete(
        const Result.failure(ForbiddenFailure(message: 'Access revoked')),
      );
      await refresh;
      expect(
        store.state,
        isA<PermissionRequiredViewState<PublishedPreliminarySummary>>(),
      );
      final withdrawn = store.refresh();
      catalog.pending[2].complete(
        const Result.failure(NotFoundFailure(message: 'Missing')),
      );
      await withdrawn;
      expect(store.state, isA<EmptyViewState<PublishedPreliminarySummary>>());
    },
  );

  test('opens only links from the current verified publication', () async {
    final source = Uri.parse('https://example.test/source');
    final initial = store.load(preliminaryQuery());
    await store.openSource(source);
    catalog.pending[0].complete(Result.success(preliminarySummary()));
    await initial;
    await store.openSource(Uri.parse('https://example.test/unrelated'));
    await store.openSource(source);
    expect(opened, [source]);
    final refresh = store.refresh();
    await store.openSource(source);
    expect(opened, [source]);
    catalog.pending[1].complete(
      const Result.failure(NotFoundFailure(message: 'Withdrawn')),
    );
    await refresh;
  });

  test('disposing a pending read discards its result', () async {
    final separate = PublishedPreliminarySummaryStore(
      load: LoadPublishedPreliminarySummaryUseCase(catalog),
      openReaderSource: OpenReaderSourceUseCase(
        CallbackReaderSourceLauncher(opened.add),
      ),
    );
    final pending = separate.load(preliminaryQuery());
    separate.dispose();
    catalog.pending.single.complete(Result.success(preliminarySummary()));
    await pending;
    expect(
      separate.state,
      isA<InitialViewState<PublishedPreliminarySummary>>(),
    );
  });
}
