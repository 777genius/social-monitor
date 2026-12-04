import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:social_monitor_summaries/src/infrastructure/mappers/published_preliminary_summary_mapper.dart';

import '../../support/published_preliminary_summary_fixture.dart';

void main() {
  const mapper = PublishedPreliminarySummaryMapper();

  test(
    'reads a published edition from another reviewer without promoting a preview',
    () {
      final json = syntheticPublishedPreliminaryJson();
      (json['edition']! as Map<String, Object?>)['reviewerId'] =
          'another-reviewer';
      final summary = mapper.map(
        PreliminaryPublicationResponseDto.fromJson(json),
        query: preliminaryQuery(),
      );
      expect(summary?.publicationId, 'synthetic-publication');
      expect(summary?.claims.single.links.first.uri.host, 'example.test');
      json['kind'] = 'preliminary_preview';
      expect(
        mapper.map(
          PreliminaryPublicationResponseDto.fromJson(json),
          query: preliminaryQuery(),
        ),
        isNull,
      );
    },
  );

  test(
    'rejects a response for another workspace, day, interest, timezone or publication',
    () {
      final dto = PreliminaryPublicationResponseDto.fromJson(
        syntheticPublishedPreliminaryJson(),
      );
      for (final query in [
        preliminaryQuery(workspaceId: 'other'),
        preliminaryQuery(localDay: '2026-11-27'),
        preliminaryQuery(publicationId: 'other'),
      ]) {
        expect(mapper.map(dto, query: query), isNull);
      }
      for (final field in ['tenantId', 'interestId', 'timezone']) {
        final json = syntheticPublishedPreliminaryJson();
        (json['edition']! as Map<String, Object?>)[field] = 'other';
        expect(
          mapper.map(
            PreliminaryPublicationResponseDto.fromJson(json),
            query: preliminaryQuery(),
          ),
          isNull,
        );
      }
    },
  );

  test(
    'rejects unknown provenance, withdrawn payload and unsafe supporting URLs',
    () {
      for (final field in [
        'schemaVersion',
        'provenance',
        'assessment',
        'coverage',
      ]) {
        final json = syntheticPublishedPreliminaryJson();
        (json['edition']! as Map<String, Object?>)[field] = 'unknown';
        expect(
          mapper.map(
            PreliminaryPublicationResponseDto.fromJson(json),
            query: preliminaryQuery(),
          ),
          isNull,
        );
      }
      final withdrawn = syntheticPublishedPreliminaryJson()
        ..['kind'] = 'withdrawn';
      expect(
        mapper.map(
          PreliminaryPublicationResponseDto.fromJson(withdrawn),
          query: preliminaryQuery(),
        ),
        isNull,
      );
      final invalidId = syntheticPublishedPreliminaryJson()
        ..['publicationId'] = 'not/a/path-segment';
      expect(
        mapper.map(
          PreliminaryPublicationResponseDto.fromJson(invalidId),
          query: preliminaryQuery(),
        ),
        isNull,
      );
      final unsafe = syntheticPublishedPreliminaryJson();
      final claims =
          (unsafe['edition']! as Map<String, Object?>)['claims']!
              as List<Map<String, Object?>>;
      (claims.single['supportingLinks']! as List<Map<String, Object?>>)
              .single['url'] =
          'javascript:alert(1)';
      expect(
        mapper.map(
          PreliminaryPublicationResponseDto.fromJson(unsafe),
          query: preliminaryQuery(),
        ),
        isNull,
      );
    },
  );
}
