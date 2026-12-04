import 'package:flutter/widgets.dart';

import '../pages/published_preliminary_summary_page.dart';
import '../stores/published_preliminary_summary_store.dart';
import 'preliminary_summaries_feature_module.dart';

final class PreliminarySummariesFeatureModuleHost extends StatefulWidget {
  const PreliminarySummariesFeatureModuleHost({
    super.key,
    required this.module,
  });
  final PreliminarySummariesFeatureModule module;

  @override
  State<PreliminarySummariesFeatureModuleHost> createState() =>
      _PreliminarySummariesFeatureModuleHostState();
}

final class _PreliminarySummariesFeatureModuleHostState
    extends State<PreliminarySummariesFeatureModuleHost> {
  late final PublishedPreliminarySummaryStore _store;

  @override
  void initState() {
    super.initState();
    _store = widget.module.createStore();
  }

  @override
  void dispose() {
    _store.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => PublishedPreliminarySummaryPage(
    store: _store,
    query: widget.module.query,
  );
}
