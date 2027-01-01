import { createHash } from 'node:crypto';
import { redactSensitiveText, urlContainsCredentials } from '@social-monitor/shared-kernel';
import type { SourceQueryMode } from '../entities/source-provider';

export type SourceProjectionContext = {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sourceBindingId: string;
  readonly providerKey: string;
  readonly interestId: string;
  readonly interestQuery: string;
  readonly sourceQueryMode: SourceQueryMode;
  readonly sourceQuery: string;
};

/** A missing digest means this context must not be replayed from staging. */
export const sourceProjectionContextDigest = (context: SourceProjectionContext): string | undefined => {
  const queries = [context.interestQuery, context.sourceQuery];
  if (queries.some((query) => !query.trim() || redactSensitiveText(query) !== query || urlContainsCredentials(query))) return undefined;
  return createHash('sha256').update(JSON.stringify(['source-projection-context-v1', context.tenantId, context.workspaceId,
    context.sourceBindingId, context.providerKey, context.interestId, context.interestQuery,
    context.sourceQueryMode, context.sourceQuery])).digest('hex');
};
