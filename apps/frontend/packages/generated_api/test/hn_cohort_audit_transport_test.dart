import 'package:dio/dio.dart';
import 'package:social_monitor_generated_api/social_monitor_generated_api.dart';
import 'package:test/test.dart';

void main() {
  test(
    'submits private JSON without a caller-owned transport length',
    () async {
      final dio = Dio(BaseOptions(baseUrl: 'https://api.example.test'));
      addTearDown(dio.close);
      RequestOptions? captured;
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            captured = options;
            handler.resolve(
              Response<Map<String, Object?>>(
                requestOptions: options,
                statusCode: 200,
                data: {
                  'observedAt': '2026-10-16T00:00:00.000Z',
                  'interestId': 'synthetic-interest',
                  'sourceBindingId': 'synthetic-binding',
                  'scanPolicyId': 'synthetic-policy',
                  'startedAt': '2026-10-15T00:00:00.000Z',
                  'endedAt': '2026-10-16T00:00:00.000Z',
                  'candidateCount': 1,
                  'partition': {'unknown': 1},
                  'overlaps': {'noMatchingScopedKey': 1},
                  'binding': {
                    'state': 'current',
                    'configDigestEncoding': 'postgres-jsonb-text.v1',
                    'configSha256': 'a' * 64,
                    'matchesExpectedConfig': true,
                  },
                  'coverage': {
                    'source': 'caller_observations_not_upstream_attestation',
                    'feed':
                        'selected_interest_all_row_statuses_within_workspace',
                    'outsideWorkspaceKeyCollisions': 'unknown',
                    'visibleRowStatusIsBrowseEligibility': false,
                    'recoveryAuthorized': false,
                  },
                },
              ),
            );
          },
        ),
      );

      final response = await SocialMonitorRestClient(dio).readerSummaries
          .hnCohortAuditControllerRead(
            xWorkspaceId: 'synthetic-workspace',
            xTenantId: 'synthetic-tenant',
            body: HnCohortAuditInputDto(
              interestId: 'synthetic-interest',
              sourceBindingId: 'synthetic-binding',
              scanPolicyId: 'synthetic-policy',
              startedAt: DateTime.utc(2026, 10, 15),
              endedAt: DateTime.utc(2026, 10, 16),
              expectedBindingConfigSha256: 'a' * 64,
              candidates: [
                HnCohortCandidateDto(
                  externalId: 'hn:42',
                  publishedAt: DateTime.utc(2026, 10, 15, 12),
                  observedExternalUrl: null,
                ),
              ],
            ),
          );

      expect(captured?.method, 'POST');
      expect(captured?.queryParameters, isEmpty);
      expect(
        captured?.headers.keys.map((name) => name.toLowerCase()),
        isNot(contains(Headers.contentLengthHeader)),
      );
      expect(response.candidateCount, 1);
      expect(response.coverage.recoveryAuthorized.json, isFalse);
    },
  );
}
