import 'package:flutter/material.dart';

import '../composition/app_runtime.dart';
import 'feature_catalog.dart';

class RuntimeFeaturePage extends StatefulWidget {
  const RuntimeFeaturePage({
    super.key,
    required this.feature,
    required this.uri,
    required this.runtimeController,
  });

  final AppFeatureDescriptor feature;
  final Uri uri;
  final AppRuntimeController runtimeController;

  @override
  State<RuntimeFeaturePage> createState() => RuntimeFeaturePageState();
}

class RuntimeFeaturePageState extends State<RuntimeFeaturePage> {
  Widget? _child;
  String? _runtimeKey;
  Object? _generatedApiRuntime;

  @override
  void initState() {
    super.initState();
    widget.runtimeController.addListener(_handleRuntimeChanged);
  }

  @override
  void didUpdateWidget(covariant RuntimeFeaturePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.runtimeController != widget.runtimeController) {
      oldWidget.runtimeController.removeListener(_handleRuntimeChanged);
      widget.runtimeController.addListener(_handleRuntimeChanged);
    }
    if (oldWidget.feature != widget.feature || oldWidget.uri != widget.uri) {
      _child = null;
      _runtimeKey = null;
    }
  }

  void _handleRuntimeChanged() {
    if (mounted) {
      setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    final runtime = widget.runtimeController.runtime;
    if (runtime.session.isRestoring) {
      return const Center(
        key: ValueKey('app-session-restoring'),
        child: CircularProgressIndicator(),
      );
    }
    final scope = runtime.workspace.scope;
    final runtimeKey = [
      runtime.session.isSignedIn,
      runtime.session.isRestoring,
      runtime.session.userId,
      runtime.session.userRole,
      runtime.workspace.workspaceRole,
      scope?.tenantId,
      scope?.workspaceId,
      runtime.capabilities.capability(widget.feature.id).isEnabled,
    ].join('|');
    if (_child == null ||
        _runtimeKey != runtimeKey ||
        !identical(_generatedApiRuntime, runtime.generatedApiRuntime)) {
      _runtimeKey = runtimeKey;
      _generatedApiRuntime = runtime.generatedApiRuntime;
      _child = widget.feature.buildPage(context, widget.uri);
    }
    return _child!;
  }

  @override
  void dispose() {
    widget.runtimeController.removeListener(_handleRuntimeChanged);
    super.dispose();
  }
}
