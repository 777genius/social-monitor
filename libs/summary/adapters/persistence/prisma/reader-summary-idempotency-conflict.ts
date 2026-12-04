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

/** PostgreSQL omits conflicting key details when RLS hides the winning row.
 * This identifies a rolled-back job write only; it does not prove which key
 * conflicted. A caller must find its scoped key before replaying any request.
 */
export const isReaderSummaryRedactedUniqueConflict = (error: unknown): boolean => {
  const failure = record(error);
  const meta = record(failure?.meta);
  const adapter = record(meta?.driverAdapterError);
  const cause = record(adapter?.cause);
  return failure?.code === 'P2002' && meta?.modelName === 'ReaderSummaryJob'
    && meta.target == null && cause?.originalCode === '23505'
    && cause.kind === 'UniqueConstraintViolation' && cause.constraint == null;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
