import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';

import '../../domain/entities/preliminary_summary_content.dart';
import '../../domain/value_objects/preliminary_summary_address.dart';

/// Content validation shared by preview and published response boundaries.
final class PreliminarySummaryContentMapper {
  const PreliminarySummaryContentMapper();

  PreliminarySummaryContent? map(
    PreliminarySummaryPreviewEditionDto edition, {
    required PreliminarySummaryAddress address,
    String? reviewerId,
  }) {
    if (!address.isValid ||
        !_bounded(edition.reviewerId, 256) ||
        (reviewerId != null && edition.reviewerId != reviewerId) ||
        edition.schemaVersion.json != 'preliminary-summary-edition-v1' ||
        edition.provenance.json != 'editorially_prepared_preliminary' ||
        edition.assessment.json != 'not_jev_assessed' ||
        edition.coverage.json != 'incomplete' ||
        edition.tenantId != address.scope.tenantId ||
        edition.workspaceId != address.scope.workspaceId ||
        edition.interestId != address.interestId ||
        edition.localDay != address.localDay ||
        edition.timezone != address.timezone ||
        !_bounded(edition.title, 500) ||
        !_bounded(edition.coverageDisclosure, 2000) ||
        edition.claims.isEmpty ||
        edition.claims.length > 100) {
      return null;
    }
    final claims = <PreliminarySummaryClaim>[];
    for (final claim in edition.claims) {
      if (!_bounded(claim.text, 4000) ||
          claim.citations.isEmpty ||
          claim.citations.length > 20 ||
          claim.supportingLinks.length > 20) {
        return null;
      }
      final links = <PreliminarySummaryLink>[];
      for (var i = 0; i < claim.citations.length; i++) {
        final citation = claim.citations[i];
        final uri = _safeUri(citation.url);
        if (uri == null ||
            !_bounded(citation.feedItemId, 256) ||
            !_bounded(citation.sourceItemId, 256) ||
            !_bounded(citation.sourceBindingId, 256) ||
            !RegExp(
              r'^[a-f0-9]{64}$',
            ).hasMatch(citation.sourceRevisionSha256)) {
          return null;
        }
        links.add(PreliminarySummaryLink(label: 'Source ${i + 1}', uri: uri));
      }
      for (final link in claim.supportingLinks) {
        final uri = _safeUri(link.url);
        if (uri == null || !_bounded(link.label, 200)) return null;
        links.add(PreliminarySummaryLink(label: link.label, uri: uri));
      }
      claims.add(PreliminarySummaryClaim(text: claim.text, links: links));
    }
    return PreliminarySummaryContent(
      localDay: edition.localDay,
      timezone: edition.timezone,
      title: edition.title,
      coverageDisclosure: edition.coverageDisclosure,
      claims: claims,
    );
  }
}

bool _bounded(String value, int maximum) =>
    value.trim().isNotEmpty &&
    value == value.trim() &&
    value.length <= maximum &&
    !value.contains(RegExp(r'[\x00-\x1f\x7f]'));

Uri? _safeUri(String value) {
  if (!_bounded(value, 2048)) return null;
  try {
    final raw = Uri.tryParse(value);
    if (raw == null || raw.scheme != 'https' || raw.userInfo.isNotEmpty) {
      return null;
    }
    final host = raw.host.toLowerCase();
    if (host.isEmpty ||
        host == 'localhost' ||
        host.endsWith('.localhost') ||
        !host.contains('.') ||
        host.contains(':') ||
        RegExp(r'^[0-9.]+$').hasMatch(host)) {
      return null;
    }
    final sensitiveKey = RegExp(
      r'(^|[_-])(token|key|secret|password|authorization|credential|signature|sig)($|[_-])'
      r'|^(accessToken|refreshToken|apiKey|clientSecret)$',
      caseSensitive: false,
    );
    if (raw.queryParametersAll.keys.any(sensitiveKey.hasMatch)) return null;
    return sourceBrowserUri(value);
  } on FormatException {
    return null;
  } on ArgumentError {
    return null;
  }
}
