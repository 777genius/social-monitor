import assert from 'node:assert/strict';
import { assessmentPostgresFixture } from './lib/reader-value-postgres-fixture';
import { checkPersistedProviderRefusal, checkReaderValueProviderPipeline } from './lib/reader-value-provider-pipeline-postgres';
import { boundedPipelineTransport, reportProviderPipelineFailure,
  syntheticProviderResponse } from './lib/reader-value-provider-pipeline-fixture';

async function main() {
  const fixture = await assessmentPostgresFixture();
  try {
    const evidence = [];
    for (const provider of ['openrouter-systemone', 'openai-decisions', 'scaledown-decisions'] as const) {
      const bounded = boundedPipelineTransport(async (url, init) => {
        if (provider === 'scaledown-decisions') {
          assert.equal(url, 'https://api.scaledown.ai/v1/scaledown');
          assert.equal(new Headers(init?.headers).get('x-api-key'), 'fixture-key');
          assert.equal(typeof init?.body, 'string');
          const wire = JSON.parse(String(init?.body));
          assert.equal(wire.model, 'classify-1');
          assert.equal(Object.keys(wire.questions).length, 4);
          assert.equal(typeof JSON.parse(wire.state.text).trusted_interest, 'string');
        }
        return new Response(JSON.stringify(syntheticProviderResponse(provider)),
          { headers: { 'x-request-id': 'fixture-pipeline-request' } });
      }, 1);
      const result = await checkReaderValueProviderPipeline(fixture, provider, {
        transport: bounded.transport, calls: bounded.calls, apiKey: 'fixture-key', expectAdmitted: true,
      });
      if (provider === 'scaledown-decisions') {
        assert.equal(result.costUsd, 0);
        assert.equal(result.usageUnknown, false);
        assert.equal(result.inputTokens, 512);
        assert.equal(result.outputTokens, 0);
      }
      evidence.push(result);
      assert.equal(bounded.calls(), 1);
      assert.equal(bounded.blockedCalls(), 0);
    }
    const refusal = await checkPersistedProviderRefusal(fixture);
    return { check: 'reader-value-provider-pipeline-postgres', passed: true,
      externalHttp: false, productionPrismaConnection: true, partialMigrationFixture: true,
      evidence, refusal };
  } finally { await fixture.close(); }
}

void main().then((report) => console.log(JSON.stringify(report)))
  .catch((error: unknown) => reportProviderPipelineFailure('reader-value-provider-pipeline-postgres', error));
