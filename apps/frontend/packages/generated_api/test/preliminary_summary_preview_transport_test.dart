import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:test/test.dart';

void main() {
  Map<String, Object?> response() => {
    'kind': 'preliminary_preview',
    'digest': 'a' * 64,
    'edition': {
      'schemaVersion': 'preliminary-summary-edition-v1',
      'tenantId': 'synthetic-tenant',
      'workspaceId': 'synthetic-workspace',
      'interestId': 'synthetic-interest',
      'localDay': '2026-11-26',
      'timezone': 'Europe/Kyiv',
      'periodStartedAt': '2026-11-25T22:00:00.000Z',
      'periodEndedAt': '2026-11-26T22:00:00.000Z',
      'reviewerId': 'synthetic-reviewer',
      'reviewedAt': '2026-12-03T12:00:00.000Z',
      'provenance': 'editorially_prepared_preliminary',
      'assessment': 'not_jev_assessed',
      'coverage': 'incomplete',
      'coverageDisclosure': 'Synthetic incomplete coverage.',
      'title': 'Synthetic review',
      'claims': [
        {
          'text': 'Synthetic claim.',
          'supportingLinks': [
            {'label': 'Supporting source', 'url': 'https://example.test/link'},
          ],
          'citations': [
            {
              'feedItemId': 'synthetic-feed',
              'sourceItemId': 'synthetic-source',
              'sourceBindingId': 'synthetic-binding',
              'sourceRevisionSha256': 'b' * 64,
              'url': 'https://example.test/source',
            },
          ],
        },
      ],
    },
  };

  test(
    'preserves preliminary provenance, limitations and scoped citations',
    () {
      final dto = PreliminarySummaryPreviewResponseDto.fromJson(response());
      expect(dto.kind.json, 'preliminary_preview');
      expect(dto.edition.provenance.json, 'editorially_prepared_preliminary');
      expect(dto.edition.assessment.json, 'not_jev_assessed');
      expect(dto.edition.coverage.json, 'incomplete');
      expect(dto.edition.coverageDisclosure, 'Synthetic incomplete coverage.');
      expect(
        dto.edition.claims.single.citations.single.sourceRevisionSha256,
        'b' * 64,
      );
      expect(
        dto.edition.claims.single.supportingLinks.single.url,
        'https://example.test/link',
      );
    },
  );

  test(
    'does not reinterpret unknown provenance or assessment as a known value',
    () {
      final raw = response();
      final edition = raw['edition']! as Map<String, Object?>;
      edition['provenance'] = 'future_provenance';
      edition['assessment'] = 'future_assessment';
      edition['coverage'] = 'future_coverage';
      final dto = PreliminarySummaryPreviewResponseDto.fromJson(raw);
      expect(dto.edition.provenance.json, isNull);
      expect(dto.edition.assessment.json, isNull);
      expect(dto.edition.coverage.json, isNull);
    },
  );
}
