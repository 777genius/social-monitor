import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

/// The local day and timezone are part of the publication address.
final class PreliminarySummaryAddress {
  const PreliminarySummaryAddress({
    required this.scope,
    required this.interestId,
    required this.localDay,
    required this.timezone,
  });

  final WorkspaceScope scope;
  final String interestId;
  final String localDay;
  final String timezone;

  bool get isValid =>
      scope.isValid &&
      [scope.tenantId, scope.workspaceId, interestId, timezone].every(
        (value) =>
            value.isNotEmpty &&
            value == value.trim() &&
            value.length <= 256 &&
            !value.contains(RegExp(r'[\x00-\x1f\x7f]')),
      ) &&
      RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(localDay) &&
      DateTime.tryParse(
            '${localDay}T00:00:00.000Z',
          )?.toIso8601String().substring(0, 10) ==
          localDay;

  @override
  bool operator ==(Object other) =>
      other is PreliminarySummaryAddress &&
      other.scope == scope &&
      other.interestId == interestId &&
      other.localDay == localDay &&
      other.timezone == timezone;

  @override
  int get hashCode => Object.hash(scope, interestId, localDay, timezone);
}
