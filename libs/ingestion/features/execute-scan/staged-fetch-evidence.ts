import type { FetchSourceItemsResult, SourcePaginationStopReason, StagedFetchEvidence } from '../../ports';

const stopReasons: readonly SourcePaginationStopReason[] = ['single_page', 'target_items', 'no_next_cursor',
  'cursor_not_advanced', 'low_new_item_yield', 'high_duplicate_rate', 'max_pages', 'partial_retryable_failure'];
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const optionalBoolean = (value: unknown): value is boolean | undefined => value === undefined || typeof value === 'boolean';

/** Only allowlisted counts and flags; never store cursor values, warnings or provider payloads. */
export const summarizeStagedFetch = (result: FetchSourceItemsResult, hasBaseCursor: boolean): StagedFetchEvidence => {
  const base = { schemaVersion: 1 as const, returnedItemCount: result.items.length,
    conversationUnitCount: result.conversationUnits?.length ?? 0, hasBaseCursor,
    hasNextCursor: result.nextCursor !== undefined, warningCount: result.warnings?.length ?? 0 };
  const telemetry = result.telemetry;
  if (telemetry === undefined) return { ...base, telemetryState: 'absent' };
  if (![telemetry.targetItemCount, telemetry.collectedItemCount, telemetry.acceptedItemCount,
    telemetry.outsideWindowItemCount, telemetry.pageCount, telemetry.paginationDuplicateItemCount,
    telemetry.rateLimitEventCount].every(count) || telemetry.pageCount < 1 ||
      telemetry.acceptedItemCount !== base.returnedItemCount ||
      telemetry.collectedItemCount - telemetry.acceptedItemCount !== telemetry.outsideWindowItemCount ||
      !stopReasons.includes(telemetry.paginationStopReason) ||
      (telemetry.collectionComplete === true && (telemetry.backfillPending === true || telemetry.paginationStopReason === 'partial_retryable_failure')) ||
      ![telemetry.collectionComplete, telemetry.contentComplete, telemetry.backfillPending].every(optionalBoolean)) {
    return { ...base, telemetryState: 'invalid' };
  }
  return { ...base, telemetryState: 'reported', telemetry: {
    targetItemCount: telemetry.targetItemCount, collectedItemCount: telemetry.collectedItemCount,
    acceptedItemCount: telemetry.acceptedItemCount, outsideWindowItemCount: telemetry.outsideWindowItemCount,
    pageCount: telemetry.pageCount, paginationDuplicateItemCount: telemetry.paginationDuplicateItemCount,
    paginationStopReason: telemetry.paginationStopReason, rateLimitEventCount: telemetry.rateLimitEventCount,
    collectionComplete: telemetry.collectionComplete ?? null, contentComplete: telemetry.contentComplete ?? null,
    backfillPending: telemetry.backfillPending ?? null,
  } };
};

/** Fail closed on unknown versions, unknown fields, non-JSON values or inconsistent counts. */
export const validateStagedFetchEvidence = (value: unknown, uniqueItemCount: number): StagedFetchEvidence | null => {
  if (value === null) return null;
  if (!plainRecord(value)) throw new Error('Invalid staged fetch evidence');
  const expected = ['schemaVersion', 'returnedItemCount', 'conversationUnitCount', 'hasBaseCursor', 'hasNextCursor', 'warningCount', 'telemetryState'];
  if (value.telemetryState === 'reported') expected.push('telemetry');
  if (Object.keys(value).sort().join('|') !== expected.sort().join('|') || value.schemaVersion !== 1 ||
      !count(value.returnedItemCount) || value.returnedItemCount < uniqueItemCount || !count(value.conversationUnitCount) ||
      !count(value.warningCount) || typeof value.hasBaseCursor !== 'boolean' || typeof value.hasNextCursor !== 'boolean' ||
      !['absent', 'invalid', 'reported'].includes(String(value.telemetryState))) throw new Error('Invalid staged fetch evidence');
  if (value.telemetryState !== 'reported') return value as StagedFetchEvidence;
  if (!plainRecord(value.telemetry)) throw new Error('Invalid staged fetch evidence');
  const t = value.telemetry;
  const fields = ['targetItemCount', 'collectedItemCount', 'acceptedItemCount', 'outsideWindowItemCount', 'pageCount',
    'paginationDuplicateItemCount', 'paginationStopReason', 'rateLimitEventCount', 'collectionComplete', 'contentComplete', 'backfillPending'];
  if (Object.keys(t).sort().join('|') !== fields.sort().join('|') ||
      ![t.targetItemCount, t.collectedItemCount, t.acceptedItemCount, t.outsideWindowItemCount, t.pageCount,
        t.paginationDuplicateItemCount, t.rateLimitEventCount].every(count) || (t.pageCount as number) < 1 ||
      t.acceptedItemCount !== value.returnedItemCount || (t.collectedItemCount as number) - (t.acceptedItemCount as number) !== t.outsideWindowItemCount ||
      !stopReasons.includes(t.paginationStopReason as SourcePaginationStopReason) ||
      (t.collectionComplete === true && (t.backfillPending === true || t.paginationStopReason === 'partial_retryable_failure')) ||
      ![t.collectionComplete, t.contentComplete, t.backfillPending].every((item) => item === null || typeof item === 'boolean')) {
    throw new Error('Invalid staged fetch evidence');
  }
  return value as StagedFetchEvidence;
};

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
