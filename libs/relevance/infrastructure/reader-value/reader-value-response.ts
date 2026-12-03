import { normalizeReaderValuePersistedCostUsd } from '../../application/contracts/reader-value-persisted-cost';
import { validateReaderValueAnswers } from '../../domain/reader-value/reader-value-assessment';

export const readerValueRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const readerValueTokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;

export const readerValueCost = (value: unknown): number | null =>
  normalizeReaderValuePersistedCostUsd(typeof value === 'number' ? value : null);

type JsonResult = { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'schema_invalid' | 'response_too_large' };

/** Shared wire safety only: no provider identity, request routing, retry,
 * settlement or billing policy. Network read errors propagate to the adapter. */
export async function readReaderValueJson(response: Response): Promise<JsonResult> {
  const reader = response.body?.getReader();
  if (!reader) return { ok: false, code: 'schema_invalid' };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 256 * 1024) {
        try { await reader.cancel(); } catch { /* The response exceeded the bound. */ }
        return { ok: false, code: 'response_too_large' };
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (readerValueRecord(payload)) return { ok: true, value: payload };
  } catch { /* Raw model output must not escape. */ }
  return { ok: false, code: 'schema_invalid' };
}

/** Jev and ScaleDown share a choice map, unlike OpenAI Decisions' array. */
export function parseMappedReaderValueAnswers(value: unknown): ReturnType<typeof validateReaderValueAnswers> {
  if (!readerValueRecord(value) || Object.values(value).some((answer) =>
    !readerValueRecord(answer) || answer.type !== 'choice')) {
    return validateReaderValueAnswers(null);
  }
  return validateReaderValueAnswers(value);
}
