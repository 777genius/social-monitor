import 'package:flutter_test/flutter_test.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:social_monitor_shared_kernel/social_monitor_shared_kernel.dart';
import 'package:social_monitor_summaries/src/infrastructure/mappers/preliminary_summary_preview_mapper.dart';

import '../../support/preliminary_summary_preview_fixture.dart';

const _scope = WorkspaceScope(
  tenantId: 'synthetic-tenant',
  workspaceId: 'synthetic-workspace',
);

void main() {
  const mapper = PreliminarySummaryPreviewMapper();
  PreliminarySummaryPreviewResponseDto parse(Map<String, Object?> value) =>
      PreliminarySummaryPreviewResponseDto.fromJson(value);

  test('maps a scoped review without changing provenance or source links', () {
    final result = mapper.map(
      parse(syntheticPreliminaryPreviewJson()),
      scope: _scope,
      interestId: 'synthetic-interest',
      reviewerId: 'synthetic-reviewer',
      localDay: '2026-11-26',
      timezone: 'Europe/Kyiv',
    );
    expect(result?.coverageDisclosure, 'Synthetic incomplete coverage.');
    expect(result?.claims.single.text, '<script>Plain synthetic text</script>');
    expect(result?.claims.single.links.map((link) => link.uri.toString()), [
      'https://example.test/source',
      'https://example.test/link',
    ]);
  });

  test('rejects unknown provenance, wrong scope and unsafe source URL', () {
    final raw = syntheticPreliminaryPreviewJson();
    final edition = raw['edition']! as Map<String, Object?>;
    edition['provenance'] = 'unknown-provenance';
    expect(
      mapper.map(
        parse(raw),
        scope: _scope,
        interestId: 'synthetic-interest',
        reviewerId: 'synthetic-reviewer',
        localDay: '2026-11-26',
        timezone: 'Europe/Kyiv',
      ),
      isNull,
    );
    expect(
      mapper.map(
        parse(syntheticPreliminaryPreviewJson()),
        scope: const WorkspaceScope(
          tenantId: 'synthetic-tenant',
          workspaceId: 'other',
        ),
        interestId: 'synthetic-interest',
        reviewerId: 'synthetic-reviewer',
        localDay: '2026-11-26',
        timezone: 'Europe/Kyiv',
      ),
      isNull,
    );
    final unsafe = syntheticPreliminaryPreviewJson();
    final claims =
        (unsafe['edition']! as Map<String, Object?>)['claims']!
            as List<Map<String, Object?>>;
    (claims.single['citations']! as List<Map<String, Object?>>).single['url'] =
        'https://user:pass@example.test/source';
    expect(
      mapper.map(
        parse(unsafe),
        scope: _scope,
        interestId: 'synthetic-interest',
        reviewerId: 'synthetic-reviewer',
        localDay: '2026-11-26',
        timezone: 'Europe/Kyiv',
      ),
      isNull,
    );
  });

  test('rejects unknown assessment and coverage and locally unsafe links', () {
    for (final field in ['assessment', 'coverage', 'schemaVersion']) {
      final raw = syntheticPreliminaryPreviewJson();
      (raw['edition']! as Map<String, Object?>)[field] = 'unknown';
      expect(
        mapper.map(
          parse(raw),
          scope: _scope,
          interestId: 'synthetic-interest',
          reviewerId: 'synthetic-reviewer',
          localDay: '2026-11-26',
          timezone: 'Europe/Kyiv',
        ),
        isNull,
      );
    }
    for (final url in [
      'https://127.0.0.1/source',
      'https://example.test/source?api_key=',
      'https://example.test/source?token=',
    ]) {
      final raw = syntheticPreliminaryPreviewJson();
      final claims =
          (raw['edition']! as Map<String, Object?>)['claims']!
              as List<Map<String, Object?>>;
      (claims.single['citations']! as List<Map<String, Object?>>)
              .single['url'] =
          url;
      expect(
        mapper.map(
          parse(raw),
          scope: _scope,
          interestId: 'synthetic-interest',
          reviewerId: 'synthetic-reviewer',
          localDay: '2026-11-26',
          timezone: 'Europe/Kyiv',
        ),
        isNull,
      );
    }
  });

  test(
    'rejects a stale day, a different reviewer and an unknown response kind',
    () {
      final dto = parse(syntheticPreliminaryPreviewJson());
      expect(
        mapper.map(
          dto,
          scope: _scope,
          interestId: 'synthetic-interest',
          reviewerId: 'synthetic-reviewer',
          localDay: '2026-11-27',
          timezone: 'Europe/Kyiv',
        ),
        isNull,
      );
      expect(
        mapper.map(
          dto,
          scope: _scope,
          interestId: 'synthetic-interest',
          reviewerId: 'other-reviewer',
          localDay: '2026-11-26',
          timezone: 'Europe/Kyiv',
        ),
        isNull,
      );
      final raw = syntheticPreliminaryPreviewJson()..['kind'] = 'other-kind';
      expect(
        mapper.map(
          parse(raw),
          scope: _scope,
          interestId: 'synthetic-interest',
          reviewerId: 'synthetic-reviewer',
          localDay: '2026-11-26',
          timezone: 'Europe/Kyiv',
        ),
        isNull,
      );
    },
  );
}
