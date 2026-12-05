import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:test/test.dart';

void main() {
  test(
    'decodes exact audit scope, validator and partition without source data',
    () {
      final counts = <String, Object?>{
        'denominator': 2,
        'reasons': <String, Object?>{'valid': 1, 'incomplete_source': 1},
        'backlogCount': 0,
        'oldestBacklogAgeMs': null,
      };
      final audit = ReaderPostAssessmentAuditDto.fromJson({
        'interestId': 'synthetic-interest',
        'startedAt': '2026-11-26T00:00:00.000Z',
        'endedAt': '2026-11-27T00:00:00.000Z',
        'observedAt': '2026-12-05T00:00:00.000000Z',
        'configuration': <String, Object?>{
          'provider': 'synthetic-provider',
          'requestedModel': 'synthetic-model',
          'modelConfigVersion': 'synthetic-v1',
          'inputBuilderVersion': 'synthetic-v1',
          'rubricVersion': 'synthetic-v1',
          'rubricSha256': 'synthetic-digest',
          'resultSchemaVersion': 'reader_value.v1',
        },
        'total': counts,
        'providers': <Object?>[
          <String, Object?>{'providerKey': 'telegram', ...counts},
        ],
      });
      expect(audit.total.reasons, {'valid': 1, 'incomplete_source': 1});
      expect(audit.total.oldestBacklogAgeMs, isNull);
      expect(audit.configuration.resultSchemaVersion, 'reader_value.v1');
      expect(audit.providers.single.providerKey, 'telegram');
      expect(
        audit.toJson().keys,
        unorderedEquals([
          'configuration',
          'endedAt',
          'interestId',
          'observedAt',
          'providers',
          'startedAt',
          'total',
        ]),
      );
    },
  );

  test(
    'retains unknown future reason names without interpreting them as valid',
    () {
      final counts = ReaderPostAssessmentAuditCountsDto.fromJson({
        'denominator': 1,
        'reasons': <String, Object?>{'future_unavailable': 1},
        'backlogCount': 0,
        'oldestBacklogAgeMs': null,
      });
      expect(counts.reasons['future_unavailable'], 1);
      expect(counts.reasons['valid'], isNull);
    },
  );
}
