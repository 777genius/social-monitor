import assert from 'node:assert/strict';
import { assessmentPostgresFixture } from './lib/reader-value-postgres-fixture';
import { checkReaderValueProviderPipeline } from './lib/reader-value-provider-pipeline-postgres';
import { boundedPipelineTransport, providerPipelineFailureCode,
  reportProviderPipelineFailure } from './lib/reader-value-provider-pipeline-fixture';

async function main() {
  const check = 'reader-value-scaledown-decisions-live-postgres';
  if (process.env.READER_VALUE_SCALEDOWN_DECISIONS_LIVE !== 'true') {
    console.error(JSON.stringify({ check, passed: false, errorCode: 'explicit_live_opt_in_required' }));
    process.exitCode = 1;
    return;
  }
  const apiKey = process.env.SCALEDOWN_API_KEY?.trim();
  if (!apiKey) {
    console.error(JSON.stringify({ check, passed: false, errorCode: 'selected_scaledown_key_required' }));
    process.exitCode = 1;
    return;
  }
  // The fixture independently rejects nonlocal/non-assessment_test_admin URLs.
  const fixture = await assessmentPostgresFixture();
  const bounded = boundedPipelineTransport(fetch, 2);
  try {
    const evidence = [];
    for (const sourceKind of ['useful', 'unrelated'] as const) {
      evidence.push(await checkReaderValueProviderPipeline(fixture, 'scaledown-decisions', {
        apiKey, transport: bounded.transport, calls: bounded.calls, sourceKind,
      }));
    }
    assert.equal(bounded.calls(), 2, 'two sources each spend one normal request');
    assert.equal(bounded.blockedCalls(), 0);
    return { check, passed: true, externalHttp: true,
      productionPrismaConnection: true, partialMigrationFixture: true, requestCeiling: 2,
      transportCalls: bounded.calls(), reuseCallDelta: 0, evidence,
      admittedIds: evidence.flatMap((item) => item.admittedIds),
      excludedIds: evidence.flatMap((item) => item.excludedIds),
      finalSummaryWritingVerified: false };
  } catch (error: unknown) {
    console.error(JSON.stringify({ check, passed: false, transportCalls: bounded.calls(),
      blockedCalls: bounded.blockedCalls(), errorCode: providerPipelineFailureCode(error) }));
    process.exitCode = 1;
    return undefined;
  } finally { await fixture.close(); }
}

void main().then((report) => { if (report) console.log(JSON.stringify(report)); })
  .catch((error: unknown) => reportProviderPipelineFailure('reader-value-scaledown-decisions-live-postgres', error));
