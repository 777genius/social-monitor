import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';

import '../../application/queries/load_published_preliminary_summary_query.dart';
import '../../domain/entities/published_preliminary_summary.dart';
import 'preliminary_summary_content_mapper.dart';

final class PublishedPreliminarySummaryMapper {
  const PublishedPreliminarySummaryMapper();

  PublishedPreliminarySummary? map(
    PreliminaryPublicationResponseDto response, {
    required LoadPublishedPreliminarySummaryQuery query,
  }) {
    final id = response.publicationId;
    if (!query.isValid ||
        response.kind.json != 'published_preliminary' ||
        !RegExp(r'^[A-Za-z0-9_-]{1,256}$').hasMatch(id) ||
        (query.publicationId != null && query.publicationId != id) ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(response.digest)) {
      return null;
    }
    // The verified reader may differ from the original reviewer.
    final content = const PreliminarySummaryContentMapper().map(
      response.edition,
      address: query.address,
    );
    if (content == null) return null;
    return PublishedPreliminarySummary(
      publicationId: id,
      digest: response.digest,
      localDay: content.localDay,
      timezone: content.timezone,
      title: content.title,
      coverageDisclosure: content.coverageDisclosure,
      claims: content.claims,
    );
  }
}
