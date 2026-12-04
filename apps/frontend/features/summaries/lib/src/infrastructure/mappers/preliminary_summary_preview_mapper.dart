import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../domain/entities/preliminary_summary_preview.dart';
import '../../domain/value_objects/preliminary_summary_address.dart';
import 'preliminary_summary_content_mapper.dart';

/// A preview never becomes a published read model through local state.
final class PreliminarySummaryPreviewMapper {
  const PreliminarySummaryPreviewMapper();

  PreliminarySummaryPreview? map(
    PreliminarySummaryPreviewResponseDto response, {
    required WorkspaceScope scope,
    required String interestId,
    required String reviewerId,
    required String localDay,
    required String timezone,
  }) {
    if (response.kind.json != 'preliminary_preview' ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(response.digest)) {
      return null;
    }
    final content = const PreliminarySummaryContentMapper().map(
      response.edition,
      address: PreliminarySummaryAddress(
        scope: scope,
        interestId: interestId,
        localDay: localDay,
        timezone: timezone,
      ),
      reviewerId: reviewerId,
    );
    if (content == null) return null;
    return PreliminarySummaryPreview(
      digest: response.digest,
      localDay: content.localDay,
      timezone: content.timezone,
      title: content.title,
      coverageDisclosure: content.coverageDisclosure,
      claims: content.claims,
    );
  }
}
