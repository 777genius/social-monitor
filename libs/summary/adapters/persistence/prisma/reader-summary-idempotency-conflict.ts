/** Only a proven rollback on this request's unique key permits reconciliation.
 * Unknown commit acknowledgements and unrelated unique violations are not retried.
 */
export const isReaderSummaryIdempotencyConflict = (error: unknown): boolean => {
  const failure = record(error);
  if (failure?.code !== 'P2002') return false;
  const meta = record(failure.meta);
  if (meta?.modelName !== undefined && meta.modelName !== 'ReaderSummaryJob') return false;
  const adapter = record(meta?.driverAdapterError);
  const constraint = record(record(adapter?.cause)?.constraint);
  const target = meta?.target ?? constraint?.fields;
  if (typeof target === 'string') {
    return target === 'reader_summary_jobs_tenant_id_idempotency_key_key';
  }
  return Array.isArray(target) && target.length === 2 && (
    (target.includes('tenant_id') && target.includes('idempotency_key')) ||
    (target.includes('tenantId') && target.includes('idempotencyKey'))
  );
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
