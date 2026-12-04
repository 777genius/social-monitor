import type { JsonObject } from '@social-monitor/shared-kernel';
import type { ReaderValuePreparedInput } from '../../application/contracts/reader-value-assessment-store';
import { classifyReaderValueSourceKind } from '../../domain/reader-value/reader-value-source-kind';
import type { AssessmentSqlTransaction } from './assessment-sql';
import { readerValueClassificationMetadata } from './reader-value-classification-metadata';

type TelegramDispatchIdentity = {
  readonly feed_item_id: string;
  readonly binding_id: string;
  readonly canonical_url: string;
  readonly source_metadata: JsonObject;
  readonly provider_metadata: JsonObject;
  readonly binding_config: JsonObject;
};

const classificationKeys = ['channel', 'messageId', 'nativeContentComplete', 'nativeContentIncomplete',
  'kind', 'contentKind', 'contentType', 'type', 'postType'] as const;
const projection = (column: string, keys: readonly string[]) => `COALESCE((SELECT jsonb_object_agg(k,${column}->k)
  FROM unnest(ARRAY[${keys.map(key => `'${key}'`).join(',')}]) k WHERE ${column} ? k),'{}'::jsonb)`;
const sourceMetadata = projection('s.metadata', classificationKeys);
const providerMetadata = projection('f.provider_metadata', classificationKeys);
const bindingConfig = projection('b.config', ['channel', 'query', 'url']);

/**
 * Read only the bounded facts needed by the existing Telegram classifier.
 * null preserves ordinary providers' historical/pinned-input contract.
 * An empty array fails closed. No source/body payload or new lock grant is needed.
 * Run the read and mutation in the same Serializable admission transaction.
 */
export async function readReaderValueDispatchIdentity(tx: AssessmentSqlTransaction,
  input: ReaderValuePreparedInput): Promise<readonly TelegramDispatchIdentity[] | null> {
  const providers = await tx.$queryRawUnsafe<{ provider_key: string }[]>(`/* reader_value_dispatch_provider */
    SELECT provider_key FROM source_items
    WHERE tenant_id=$1::uuid AND workspace_id=$2::uuid AND id=$3::uuid`,
  input.tenantId, input.workspaceId, input.sourceItemId);
  if (providers.length !== 1) return [];
  if (providers[0]!.provider_key !== 'telegram') return null;
  const rows = await tx.$queryRawUnsafe<TelegramDispatchIdentity[]>(`/* reader_value_dispatch_identity */
    SELECT f.id::text AS feed_item_id,b.id::text AS binding_id,s.canonical_url,
      ${sourceMetadata} AS source_metadata,${providerMetadata} AS provider_metadata,
      ${bindingConfig} AS binding_config
    FROM source_items s
    JOIN feed_items f ON f.tenant_id=s.tenant_id AND f.workspace_id=s.workspace_id
      AND f.source_item_id=s.id AND f.provider_key=s.provider_key AND f.status='VISIBLE'
    JOIN source_bindings b ON b.tenant_id=f.tenant_id AND b.workspace_id=f.workspace_id
      AND b.id=f.source_binding_id AND b.interest_id=f.interest_id AND b.status='ENABLED' AND b.deleted_at IS NULL
    JOIN source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=s.provider_key
    JOIN interests i ON i.tenant_id=f.tenant_id AND i.workspace_id=f.workspace_id AND i.id=f.interest_id
      AND i.status='ENABLED' AND i.deleted_at IS NULL
    WHERE s.tenant_id=$1::uuid AND s.workspace_id=$2::uuid AND s.id=$3::uuid
      AND f.interest_id=$4::uuid AND s.provider_key='telegram' AND s.content_hash=$5
      AND encode(sha256(convert_to(i.query,'UTF8')),'hex')=$6
      AND octet_length(s.canonical_url)<=256
      AND octet_length((${sourceMetadata})::text)<=2048
      AND octet_length((${providerMetadata})::text)<=2048
      AND octet_length((${bindingConfig})::text)<=1024
    ORDER BY f.id LIMIT 26`, input.tenantId,input.workspaceId,input.sourceItemId,
  input.interestId,input.sourceRevisionKey,input.interestSha256);
  if (rows.length > 25) return [];
  return rows.filter(row => classifyReaderValueSourceKind('telegram',
    readerValueClassificationMetadata('telegram', row.source_metadata, row.provider_metadata,
      row.canonical_url, row.binding_config), row.canonical_url).supported);
}

/**
 * a is the persisted assessment. Compare the classifier's exact facts, source
 * revision and raw-interest digest in the transaction that records admission/result.
 * Its Serializable snapshot is the admission point, conditional on a successful
 * sentAt mutation and commit. Changes after that snapshot affect later admissions/result acceptance;
 * they do not revoke an already admitted HTTP request.
 */
export const readerValueDispatchIdentityPredicate = (parameter: '$5' | '$21'): string => `EXISTS (
  SELECT 1 FROM source_items s
  WHERE s.tenant_id=a.tenant_id AND s.workspace_id=a.workspace_id AND s.id=a.source_item_id
    AND ((s.provider_key<>'telegram' AND ${parameter}::jsonb='null'::jsonb)
      OR (s.provider_key='telegram' AND s.content_hash=a.source_revision_key AND EXISTS (
        SELECT 1 FROM jsonb_to_recordset(COALESCE(NULLIF(${parameter}::jsonb,'null'::jsonb),'[]'::jsonb))
          AS proof(feed_item_id uuid,binding_id uuid,canonical_url text,
            source_metadata jsonb,provider_metadata jsonb,binding_config jsonb)
        JOIN feed_items f ON f.id=proof.feed_item_id AND f.tenant_id=a.tenant_id
          AND f.workspace_id=a.workspace_id AND f.interest_id=a.interest_id AND f.source_item_id=s.id
          AND f.provider_key=s.provider_key AND f.status='VISIBLE' AND f.source_binding_id=proof.binding_id
        JOIN source_bindings b ON b.id=proof.binding_id AND b.tenant_id=f.tenant_id
          AND b.workspace_id=f.workspace_id AND b.interest_id=f.interest_id
          AND b.status='ENABLED' AND b.deleted_at IS NULL
        JOIN source_catalog_entries c ON c.id=b.source_catalog_entry_id AND c.provider_key=s.provider_key
        JOIN interests i ON i.id=a.interest_id AND i.tenant_id=a.tenant_id AND i.workspace_id=a.workspace_id
          AND i.status='ENABLED' AND i.deleted_at IS NULL
        WHERE encode(sha256(convert_to(i.query,'UTF8')),'hex')=a.interest_sha256
          AND s.canonical_url=proof.canonical_url AND ${sourceMetadata}=proof.source_metadata
          AND ${providerMetadata}=proof.provider_metadata AND ${bindingConfig}=proof.binding_config
      ))))`;
