import type { Clock } from '@social-monitor/shared-kernel';
import type { ReaderValueAccounting, ReaderValuePreparedInput, ReaderValueScorer,
  ReaderValueScoringOutcome } from '../../application/contracts/reader-value-assessment-store';
import { normalizeReaderValuePersistedCostUsd } from '../../application/contracts/reader-value-persisted-cost';
import { validateReaderValueAnswers } from '../../domain/reader-value/reader-value-assessment';
import type { ReaderValueFailure, ReaderValueFailureCode } from '../../domain/reader-value/reader-value-failure';
import { readerValueHttpFailure } from './reader-value-http-failure';
import { readerValueRequestMatches } from './reader-value-request-guard';
import { readerValueScoringConfiguration } from './reader-value-provider-config';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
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
      const reader = response.body?.getReader();
      if (!reader) return malformed('schema_invalid');
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 256 * 1024) {
            try { await reader.cancel(); } catch { /* Keep the size failure authoritative. */ }
            return malformed('response_too_large');
          }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      let payload: unknown;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return malformed('schema_invalid'); }
      if (!record(payload)) return malformed('schema_invalid');
      if (record(payload.usage)) {
        inputTokens = tokenCount(payload.usage.input_tokens);
        outputTokens = tokenCount(payload.usage.output_tokens);
        costUsd = normalizeReaderValuePersistedCostUsd(
          typeof payload.usage.cost === 'number' ? payload.usage.cost : null);
      }
      if (httpFailure) return rejected(httpFailure);
      const model = readerValueScoringConfiguration('scaledown-decisions').requestedModel;
      // The documented model is an echo of the pinned request, not a build identifier.
      if (payload.model !== model) return rejected(failure('model_version_changed'));
      if (!record(payload.answers) || Object.values(payload.answers).some((answer) =>
        !record(answer) || answer.type !== 'choice')) return rejected(failure('schema_invalid'));
      const answers = validateReaderValueAnswers(payload.answers);
      if (!answers.ok) return rejected(failure('schema_invalid'));
      return { ok: true, answers: answers.value, execution: {
        ...accounting(), resolvedModel: model, provider: 'ScaleDown',
      } };
    } catch {
      return rejected(httpFailure ?? failure(signal.aborted ? 'timeout' : 'transport', true));
    }
  }
}
