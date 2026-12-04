final class PreliminarySummaryContent {
  PreliminarySummaryContent({
    required this.title,
    required this.localDay,
    required this.timezone,
    required this.coverageDisclosure,
    required List<PreliminarySummaryClaim> claims,
  }) : claims = List.unmodifiable(claims);

  final String title;
  final String localDay;
  final String timezone;
  final String coverageDisclosure;
  final List<PreliminarySummaryClaim> claims;
}

final class PreliminarySummaryClaim {
  PreliminarySummaryClaim({
    required this.text,
    required List<PreliminarySummaryLink> links,
  }) : links = List.unmodifiable(links);

  final String text;
  final List<PreliminarySummaryLink> links;
}

final class PreliminarySummaryLink {
  const PreliminarySummaryLink({required this.label, required this.uri});

  final String label;
  final Uri uri;
}
