import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:marionette_flutter/marionette_flutter.dart';
import 'package:modularity_flutter/modularity_flutter.dart';
import 'package:social_monitor_design_system/social_monitor_design_system.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart'
    as generated;
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/social_monitor_summaries.dart';

/// Synthetic debug host only; never registered in production app routing.
void main() {
  if (!kDebugMode) throw StateError('Synthetic host requires debug mode.');
  const baseUrl = String.fromEnvironment('SYNTHETIC_API_BASE_URL');
  final uri = Uri.tryParse(baseUrl);
  if (uri == null || uri.scheme != 'http' || uri.host != '127.0.0.1') {
    throw StateError('A synthetic 127.0.0.1 API is required.');
  }
  final logs = PrintLogCollector();
  MarionetteBinding.ensureInitialized(
    MarionetteConfiguration(
      isInteractiveWidget: (type) => type == AppButton || type == TextButton,
      extractText: (element) => switch (element.widget) {
        AppButton(:final label) => label,
        TextButton(child: Text(:final data)) => data,
        _ => null,
      },
      logCollector: logs,
    ),
  );
  logs.addLog('SYNTHETIC preliminary discovery debug host initialized');
  final runtime = generated.createGeneratedApiRuntime(
    generated.GeneratedApiConfiguration(
      baseUrl: baseUrl,
      authorizationProvider: () => 'Bearer test',
      workspaceRoleProvider: () => 'viewer',
    ),
  );
  final observer = RouteObserver<ModalRoute<dynamic>>();
  final theme = AppTheme.light();
  runApp(
    ModularityRoot(
      observer: observer,
      child: AppHeadlessScope(
        theme: theme,
        appBuilder: (overlayBuilder) => MaterialApp(
          title: 'SYNTHETIC preliminary discovery',
          theme: theme,
          builder: overlayBuilder,
          navigatorObservers: [observer],
          home: Scaffold(
            appBar: AppBar(
              title: const Text('SYNTHETIC fixture · preliminary discovery'),
            ),
            body: PublishedSummariesFeatureRoute.generatedApi(
              generatedApiRuntime: runtime,
              scope: const WorkspaceScope(
                tenantId: 'synthetic-tenant',
                workspaceId: 'synthetic-workspace',
              ),
              preliminaryTimezones: const ['UTC', 'Europe/Kyiv'],
              onOpenReaderSource: (uri) {
                logs.addLog(
                  'SYNTHETIC citation opened: ${uri.host}${uri.path}',
                );
              },
            ),
          ),
        ),
      ),
    ),
  );
}
