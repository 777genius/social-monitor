import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_app/src/composition/app_runtime.dart';
import 'package:social_monitor_app/src/routing/feature_catalog.dart';
import 'package:social_monitor_app/src/routing/runtime_feature_page.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

void main() {
  testWidgets('replaces the cached page when only the API runtime changes', (
    tester,
  ) async {
    final firstTransport = Object();
    final secondTransport = Object();
    AppRuntimeController controller(Object transport) => AppRuntimeController(
      AppShellRuntime.demo().copyWith(generatedApiRuntime: transport),
    );
    final first = controller(firstTransport);
    final second = controller(secondTransport);
    var current = first;
    final feature = _RuntimeFeature(
      () => Text(
        identical(current.runtime.generatedApiRuntime, firstTransport)
            ? 'First transport'
            : 'Second transport',
      ),
    );
    Widget app() => MaterialApp(
      home: RuntimeFeaturePage(
        feature: feature,
        uri: Uri(path: '/summaries'),
        runtimeController: current,
      ),
    );
    await tester.pumpWidget(app());
    expect(find.text('First transport'), findsOneWidget);
    current = second;
    await tester.pumpWidget(app());
    expect(find.text('First transport'), findsNothing);
    expect(find.text('Second transport'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
    first.dispose();
    second.dispose();
  });
}

final class _RuntimeFeature implements AppFeatureDescriptor {
  const _RuntimeFeature(this.builder);
  final Widget Function() builder;

  @override
  String get id => 'summaries';
  @override
  String get title => 'Summaries';
  @override
  String get description => 'Synthetic runtime qualification';
  @override
  String get status => 'API';
  @override
  IconData get icon => Icons.summarize_outlined;
  @override
  FeatureRouteContract get route => const FeatureRouteContract(
    id: AppRouteId('summaries'),
    path: '/summaries',
  );
  @override
  Widget buildPage(BuildContext context, Uri uri) => builder();
}
