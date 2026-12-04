Map<String, Object?> syntheticPreliminaryPreviewJson() => {
  'kind': 'preliminary_preview',
  'digest': 'a' * 64,
  'edition': <String, Object?>{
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
    'claims': <Map<String, Object?>>[
      {
        'text': '<script>Plain synthetic text</script>',
        'supportingLinks': <Map<String, Object?>>[
          {'label': 'Supporting source', 'url': 'https://example.test/link'},
        ],
        'citations': <Map<String, Object?>>[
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
