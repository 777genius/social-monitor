import 'preliminary_summary_content.dart';

/// A review-only preview; it is not evidence of a published summary.
final class PreliminarySummaryPreview {
  PreliminarySummaryPreview({
    required this.digest,
    required this.localDay,
    required this.timezone,
    required this.title,
    required this.coverageDisclosure,
    required List<PreliminarySummaryClaim> claims,
  }) : claims = List.unmodifiable(claims);

  final String digest;
  final String localDay;
  final String timezone;
  final String title;
  final String coverageDisclosure;
  final List<PreliminarySummaryClaim> claims;
}
