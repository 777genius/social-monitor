import type { Clock } from '@social-monitor/shared-kernel';
import type { ReaderValueAccounting, ReaderValuePreparedInput, ReaderValueScorer,
  ReaderValueScoringOutcome } from '../../application/contracts/reader-value-assessment-store';
import { readReaderValueJson, readerValueRecord as record, readerValueTokenCount as tokenCount,
  readerValueCost, parseMappedReaderValueAnswers } from './reader-value-response';
import type { ReaderValueFailure, ReaderValueFailureCode } from '../../domain/reader-value/reader-value-failure';
import { readerValueHttpFailure } from './reader-value-http-failure';
import { readerValueRequestMatches } from './reader-value-request-guard';
import { readerValueScoringConfiguration } from './reader-value-provider-config';

const failure = (code: ReaderValueFailureCode, retryable = false): ReaderValueFailure =>
  ({ code, retryable, pauseDispatch: !retryable, usageUnknown: true });

/** Direct ScaleDown Decisions, one bounded request. The worker owns retries and
 * frozen assessment identity. No credentials, raw input or error bodies escape. */
export class ScaleDownReaderValueScorer implements ReaderValueScorer {
  constructor(private readonly apiKey: string, private readonly clock: Clock,
    private readonly transport: typeof fetch = fetch) {}

  async score(input: ReaderValuePreparedInput): Promise<ReaderValueScoringOutcome> {
    if (input.terminalFailure) return { ok: false, failure: { code: input.terminalFailure,
      retryable: false, pauseDispatch: false, usageUnknown: false } };
    if (!this.apiKey.trim() || !readerValueRequestMatches(input, 'scaledown-decisions')) {
      return { ok: false, failure: failure('configuration_invalid') };
    }
    const started = this.clock.now().getTime();
    const signal = AbortSignal.timeout(30_000);
    let requestId: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let costUsd: number | null = null;
    let httpFailure: ReaderValueFailure | null = null;
    const accounting = (): ReaderValueAccounting => ({ requestId,
      latencyMs: Math.max(0, this.clock.now().getTime() - started),
      inputTokens, outputTokens, costUsd,
      usageUnknown: inputTokens === null || outputTokens === null || costUsd === null });
    const rejected = (reason: ReaderValueFailure): ReaderValueScoringOutcome => {
      const execution = accounting();
      return { ok: false, failure: { ...reason, usageUnknown: execution.usageUnknown }, execution };
    };
    const malformed = (code: ReaderValueFailureCode) => rejected(httpFailure ?? failure(code));
    try {
      const response = await this.transport('https://api.scaledown.ai/v1/scaledown', {
        method: 'POST', redirect: 'error', signal,
        headers: { 'x-api-key': this.apiKey, 'Content-Type': 'application/json' },
        body: input.requestBody,
      });
      const headerId = response.headers.get('x-request-id');
      requestId = headerId !== null && /^[a-zA-Z0-9_-]{1,200}$/u.test(headerId) ? headerId : null;
      httpFailure = response.ok ? null
        : readerValueHttpFailure(response.status, response.headers.get('retry-after'), this.clock.now());
      const decoded = await readReaderValueJson(response);
      if (!decoded.ok) return malformed(decoded.code);
      const payload = decoded.value;
      if (record(payload.usage)) {
        inputTokens = tokenCount(payload.usage.input_tokens);
        outputTokens = tokenCount(payload.usage.output_tokens);
        costUsd = readerValueCost(payload.usage.cost);
      }
      if (httpFailure) return rejected(httpFailure);
      const model = readerValueScoringConfiguration('scaledown-decisions').requestedModel;
      // The documented model is an echo of the pinned request, not a build identifier.
      if (payload.model !== model) return rejected(failure('model_version_changed'));
      const answers = parseMappedReaderValueAnswers(payload.answers);
      if (!answers.ok) return rejected(failure('schema_invalid'));
      return { ok: true, answers: answers.value, execution: {
        ...accounting(), resolvedModel: model, provider: 'ScaleDown',
      } };
    } catch {
      return rejected(httpFailure ?? failure(signal.aborted ? 'timeout' : 'transport', true));
    }
  }
}
