import type { Clock } from '@social-monitor/shared-kernel';
import type { ReaderValueAccounting, ReaderValuePreparedInput, ReaderValueScorer, ReaderValueScoringOutcome } from '../../application/contracts/reader-value-assessment-store';
import { readReaderValueJson, readerValueRecord as record, readerValueTokenCount as count,
  readerValueCost as cost, parseMappedReaderValueAnswers } from './reader-value-response';
import type { ReaderValueFailure, ReaderValueFailureCode } from '../../domain/reader-value/reader-value-failure';
import { readerValueHttpFailure } from './reader-value-http-failure';
import { READER_VALUE_RESOLVED_MODEL } from './reader-value-input-builder';
import { readerValueRequestMatches } from './reader-value-request-guard';

const failure = (code: ReaderValueFailureCode, retryable = false): ReaderValueScoringOutcome =>
  ({ ok: false, failure: { code, retryable, pauseDispatch: !retryable, usageUnknown: true } });

/** One bounded attempt, no SDK retry, no raw provider diagnostics. */
export class OpenRouterReaderValueScorer implements ReaderValueScorer {
  constructor(private readonly apiKey: string, private readonly clock: Clock,
    private readonly transport: typeof fetch = fetch) {}

  async score(input: ReaderValuePreparedInput): Promise<ReaderValueScoringOutcome> {
    if (input.terminalFailure) return { ok: false, failure: { code: input.terminalFailure,
      retryable: false, pauseDispatch: false, usageUnknown: false } };
    if (!this.apiKey.trim() || !readerValueRequestMatches(input, 'openrouter-systemone')) return failure('configuration_invalid');
    const started = this.clock.now().getTime();
    const signal = AbortSignal.timeout(30_000);
    let httpFailure: ReaderValueFailure | null = null;
    try {
      const response = await this.transport('https://openrouter.ai/api/v1/systemone', {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' }, body: input.requestBody,
      });
      httpFailure = response.ok ? null
        : readerValueHttpFailure(response.status, response.headers.get('retry-after'), this.clock.now());
      const malformed = (code: ReaderValueFailureCode): ReaderValueScoringOutcome =>
        httpFailure ? { ok: false, failure: httpFailure } : failure(code);
      const decoded = await readReaderValueJson(response);
      if (!decoded.ok) return malformed(decoded.code);
      const payload = decoded.value;
      const usage = record(payload.usage) ? payload.usage : {};
      const inputTokens = count(usage.input_tokens);
      const outputTokens = count(usage.output_tokens);
      const costUsd = cost(usage.cost);
      const accounting: ReaderValueAccounting = {
        requestId: typeof payload.id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/u.test(payload.id) ? payload.id : null,
        latencyMs: Math.max(0, this.clock.now().getTime() - started), inputTokens, outputTokens, costUsd,
        usageUnknown: inputTokens === null || outputTokens === null || costUsd === null,
      };
      if (httpFailure) return { ok: false, failure: { ...httpFailure, usageUnknown: accounting.usageUnknown }, execution: accounting };
      const rejected = (code: ReaderValueFailureCode): ReaderValueScoringOutcome => ({ ok: false,
        failure: { code, retryable: false, pauseDispatch: true, usageUnknown: accounting.usageUnknown }, execution: accounting });
      if (payload.model !== READER_VALUE_RESOLVED_MODEL) return rejected('model_version_changed');
      if (payload.provider !== 'TypeSafe') return rejected('provider_changed');
      const answers = parseMappedReaderValueAnswers(payload.answers);
      if (!answers.ok) return rejected('schema_invalid');
      return { ok: true, answers: answers.value, execution: { ...accounting,
        resolvedModel: READER_VALUE_RESOLVED_MODEL, provider: 'TypeSafe',
      } };
    } catch {
      if (httpFailure) return { ok: false, failure: httpFailure };
      return failure(signal.aborted ? 'timeout' : 'transport', true);
    }
  }
}
