import { createHash } from 'node:crypto';
import type { JsonObject } from '@social-monitor/shared-kernel';
import type { SourceObservationInboxEntry } from '../../../ports';
import { sanitizeFetchedSourceItem } from '../../../features/execute-scan/scan-source-sanitization';

export const stableObservationJson = (value: unknown): string => JSON.stringify(canonical(value));
const canonical = (value: unknown): unknown => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, nested]) => [key, canonical(nested)]));
  }
  throw new Error('Invalid source observation payload');
};

export const observationBatchDigest = (entries: readonly (readonly [string, unknown])[]): string =>
  createHash('sha256').update(stableObservationJson([...entries]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex');

type Batch = { readonly sealed: boolean; readonly itemCount: number; readonly payloadDigest: string; readonly observedAt: Date };
type Row = { readonly externalId: string; readonly observedAt: Date; readonly payload: unknown };

/** Integrity only: this is not evidence of provider completeness or publication. */
export const verifyObservationBatch = (batch: Batch, rows: readonly Row[]): readonly SourceObservationInboxEntry[] => {
  if (!batch.sealed || !Number.isFinite(batch.observedAt.getTime()) || rows.length !== batch.itemCount) {
    throw new Error('Invalid source observation batch');
  }
  const entries = new Map<string, SourceObservationInboxEntry>();
  for (const row of rows) {
    if (!row.externalId || entries.has(row.externalId) || row.observedAt.getTime() !== batch.observedAt.getTime()) {
      throw new Error('Invalid source observation batch');
    }
    const entry = safeObservation(row.payload);
    if (entry.externalId !== row.externalId) throw new Error('Invalid source observation batch');
    entries.set(row.externalId, entry);
  }
  if (observationBatchDigest([...entries.entries()]) !== batch.payloadDigest) throw new Error('Invalid source observation batch');
  return [...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value);
};

const safeObservation = (payload: unknown): SourceObservationInboxEntry => {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload) || Object.getPrototypeOf(payload) !== Object.prototype) {
    throw new Error('Invalid source observation payload');
  }
  const object = payload as Record<string, unknown>;
  const keys = ['externalId', 'canonicalUrl', 'title', 'body', 'publishedAt', 'authorHandle', 'metadata'];
  if (Object.keys(object).some((key) => !keys.includes(key)) ||
      !['externalId', 'canonicalUrl', 'title', 'body', 'publishedAt'].every((key) => typeof object[key] === 'string') ||
      (object.authorHandle !== undefined && typeof object.authorHandle !== 'string') ||
      (object.metadata !== undefined && (object.metadata === null || typeof object.metadata !== 'object' || Array.isArray(object.metadata)))) {
    throw new Error('Invalid source observation payload');
  }
  const publishedAt = new Date(object.publishedAt as string);
  if (!Number.isFinite(publishedAt.getTime()) || publishedAt.toISOString() !== object.publishedAt) {
    throw new Error('Invalid source observation payload');
  }
  // canonical also rejects unsupported values in nested metadata.
  stableObservationJson(object);
  const safe = sanitizeFetchedSourceItem({ externalId: object.externalId as string, canonicalUrl: object.canonicalUrl as string,
    title: object.title as string, body: object.body as string, publishedAt,
    ...(object.authorHandle === undefined ? {} : { authorHandle: object.authorHandle as string }),
    ...(object.metadata === undefined ? {} : { metadata: object.metadata as JsonObject }) });
  const result: SourceObservationInboxEntry = { externalId: safe.externalId, canonicalUrl: safe.canonicalUrl,
    title: safe.title, body: safe.body, publishedAt: publishedAt.toISOString(),
    ...(safe.authorHandle === undefined ? {} : { authorHandle: safe.authorHandle }),
    ...(safe.metadata === undefined ? {} : { metadata: safe.metadata }) };
  if (!result.externalId.trim() || stableObservationJson(result) !== stableObservationJson(object)) {
    throw new Error('Invalid source observation payload');
  }
  return result;
};
