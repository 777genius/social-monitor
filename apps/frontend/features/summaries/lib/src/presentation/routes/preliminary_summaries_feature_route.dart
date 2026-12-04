import 'dart:async';

import 'package:flutter/material.dart';
import 'package:modularity_flutter/modularity_flutter.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/value_objects/preliminary_summary_address.dart';
import '../composition/preliminary_summaries_feature_module.dart';
import '../composition/preliminary_summaries_feature_module_host.dart';

/// App composition parses the route; this boundary receives its typed address.
final class PreliminarySummariesFeatureRoute extends StatelessWidget {
  PreliminarySummariesFeatureRoute.generatedApi({
    super.key,
    required Object generatedApiRuntime,
    required WorkspaceScope scope,
    required String interestId,
    required String localDay,
    required String timezone,
    String? publicationId,
    FutureOr<void> Function(Uri uri)? onOpenReaderSource,
  }) : _module = PreliminarySummariesFeatureModule(
         generatedApiRuntime: generatedApiRuntime,
         query: LoadPublishedPreliminarySummaryQuery(
           address: PreliminarySummaryAddress(
             scope: scope,
             interestId: interestId,
             localDay: localDay,
             timezone: timezone,
           ),
           publicationId: publicationId,
         ),
         onOpenReaderSource: onOpenReaderSource,
       );

  final PreliminarySummariesFeatureModule _module;

  @override
  Widget build(BuildContext context) =>
      ModuleScope<PreliminarySummariesFeatureModule>(
        module: _module,
        retentionPolicy: ModuleRetentionPolicy.routeBound,
        retentionKey: _module.retentionKey,
        loadingBuilder: (context) =>
            const Center(child: CircularProgressIndicator()),
        child: PreliminarySummariesFeatureModuleHost(
          key: ValueKey(_module.retentionKey),
          module: _module,
        ),
      );
}
