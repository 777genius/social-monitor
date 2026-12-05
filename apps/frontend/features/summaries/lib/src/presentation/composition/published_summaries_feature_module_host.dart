import 'package:flutter/widgets.dart';

import '../pages/published_summary_page.dart';
import '../stores/preliminary_summary_day_store.dart';
import '../stores/published_summary_store.dart';
import '../stores/reader_posts_browse_store.dart';
import '../stores/top_posts_sort_store.dart';
import 'published_summaries_feature_module.dart';

class PublishedSummariesFeatureModuleHost extends StatefulWidget {
  const PublishedSummariesFeatureModuleHost({super.key, required this.module});

  final PublishedSummariesFeatureModule module;

  @override
  State<PublishedSummariesFeatureModuleHost> createState() =>
      _PublishedSummariesFeatureModuleHostState();
}

class _PublishedSummariesFeatureModuleHostState
    extends State<PublishedSummariesFeatureModuleHost> {
  late final PublishedSummaryStore _store;
  late final TopPostsSortStore _topPostsSortStore;
  late final ReaderPostsBrowseStore? _browseStore;
  late final PreliminarySummaryDayStore? _preliminaryStore;

  @override
  void initState() {
    super.initState();
    _store = widget.module.createStore();
    _topPostsSortStore = widget.module.createTopPostsSortStore();
    _browseStore = widget.module.createReaderPostsBrowseStore();
    _preliminaryStore = widget.module.createPreliminarySummaryDayStore();
  }

  @override
  void dispose() {
    _store.dispose();
    _topPostsSortStore.dispose();
    _browseStore?.dispose();
    _preliminaryStore?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => PublishedSummaryPage(
    store: _store,
    topPostsSortStore: _topPostsSortStore,
    readerPostsBrowseStore: _browseStore,
    preliminarySummaryDayStore: _preliminaryStore,
  );
}
