import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

/// App-owned address; tenant/workspace always come from the current session.
final class PreliminarySummaryRoute {
  const PreliminarySummaryRoute({
    required this.interestId,
    required this.localDay,
    required this.timezone,
    this.publicationId,
  });

  static const contract = FeatureRouteContract(
    id: AppRouteId('summaries.preliminary'),
    path: '/summaries/preliminary',
    query: RouteQueryContract(
      allowedKeys: {'interestId', 'localDay', 'timezone', 'publicationId'},
      requiredKeys: {'interestId', 'localDay', 'timezone'},
    ),
  );

  final String interestId;
  final String localDay;
  final String timezone;
  final String? publicationId;

  static PreliminarySummaryRoute? tryParse(Uri uri) {
    final query = uri.queryParameters;
    if (uri.path != contract.path ||
        !contract.query.accepts(query) ||
        uri.queryParametersAll.values.any((values) => values.length != 1)) {
      return null;
    }
    final interestId = query['interestId']!;
    final localDay = query['localDay']!;
    final timezone = query['timezone']!;
    final publicationId = query['publicationId'];
    final uuid = RegExp(
      r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    );
    final day = DateTime.tryParse('${localDay}T00:00:00Z');
    if (!uuid.hasMatch(interestId) ||
        (publicationId != null && !uuid.hasMatch(publicationId)) ||
        !RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(localDay) ||
        day == null ||
        day.toIso8601String().substring(0, 10) != localDay ||
        timezone.isEmpty ||
        timezone.trim() != timezone ||
        timezone.length > 100) {
      return null;
    }
    return PreliminarySummaryRoute(
      interestId: interestId,
      localDay: localDay,
      timezone: timezone,
      publicationId: publicationId,
    );
  }

  Uri get uri => Uri(
    path: contract.path,
    queryParameters: {
      'interestId': interestId,
      'localDay': localDay,
      'timezone': timezone,
      'publicationId': ?publicationId,
    },
  );
}
