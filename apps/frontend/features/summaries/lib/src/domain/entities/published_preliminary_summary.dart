import 'preliminary_summary_content.dart';

/// A separate read model for a publication returned by the backend.
/// A preview must never be promoted to this type based on local state alone.
final class PublishedPreliminarySummary {
  PublishedPreliminarySummary({
    required this.publicationId,
    required this.digest,
    required this.localDay,
    required this.timezone,
    required this.title,
    required this.coverageDisclosure,
    required List<PreliminarySummaryClaim> claims,
  }) : claims = List.unmodifiable(claims);

  final String publicationId;
  final String digest;
  final String localDay;
  final String timezone;
  final String title;
  final String coverageDisclosure;
  final List<PreliminarySummaryClaim> claims;
}
