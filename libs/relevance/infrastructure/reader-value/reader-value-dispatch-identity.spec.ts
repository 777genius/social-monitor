import { assessmentClaim as baseAssessmentClaim, scoringSuccess } from '../../application/use-cases/assess-reader-value-batch.spec-support';
import type { AssessmentSqlClient, AssessmentSqlTransaction } from './assessment-sql';
import { PrismaReaderValueAssessmentStore } from './prisma-reader-value-assessment-store';
import { readReaderValueDispatchIdentity } from './reader-value-dispatch-identity';

const assessmentClaim = () => {
  const claim = baseAssessmentClaim();
  return { ...claim, input: { ...claim.input,
    tenantId: '00000000-0000-4000-8000-000000000001',
    workspaceId: '00000000-0000-4000-8000-000000000002',
  } };
};

const metadata = { channel: 'example_channel', messageId: '42',
  nativeContentComplete: true, nativeContentIncomplete: false };
const identity = { feed_item_id: 'feed', binding_id: 'binding',
  canonical_url: 'https://t.me/example_channel/42', source_metadata: metadata,
  provider_metadata: metadata, binding_config: { channel: 'example_channel' } };

function fixture(rows: readonly unknown[] = [identity], provider: string | null = 'telegram') {
  const queries: string[] = [];
  const writes: { query: string; values: unknown[] }[] = [];
  const isolations: string[] = [];
  const tx: AssessmentSqlTransaction = {
    $queryRawUnsafe: async <T>(query: string) => {
      queries.push(query);
      if (query.includes('reader_value_dispatch_provider')) {
        return (provider === null ? [] : [{ provider_key: provider }]) as T;
      }
      if (query.includes('reader_value_dispatch_identity')) return rows as T;
      return [{ now: '2026-12-04T00:00:00Z' }] as T;
    },
    $executeRawUnsafe: async (query, ...values) => {
      if (query.includes('UPDATE reader_value_assessments')) writes.push({ query, values });
      return query.includes('UPDATE reader_value_assessments') ? 1 : 0;
    },
  };
  const client: AssessmentSqlClient = { ...tx,
    $transaction: async (operation, options) => {
      isolations.push(options.isolationLevel);
      return operation(tx);
    } };
  return { tx, queries, writes, isolations, store: new PrismaReaderValueAssessmentStore(client) };
}

describe('reader-value current Telegram admission identity', () => {
  it('preserves ordinary provider admission without classifying historical pins as Telegram', async () => {
    const f = fixture([], 'rss');
    expect(await readReaderValueDispatchIdentity(f.tx, assessmentClaim().input)).toBeNull();
    expect(f.queries).toHaveLength(1);
  });

  it('fails closed when the current source is missing', async () => {
    const f = fixture([], null);
    expect(await f.store.authorizeDispatch(assessmentClaim(), false)).toBe(false);
    expect(f.writes).toHaveLength(0);
  });

  it.each([
    { binding_config: { channel: 'another_channel' } },
    { binding_config: { channel: 'example_channel', query: 'another_channel' } },
    { binding_config: { url: 'https://t.me/example_channel/42' } },
    { source_metadata: { ...metadata, nativeContentComplete: false } },
    { provider_metadata: { ...metadata, messageId: '43' } },
    { canonical_url: 'https://t.me/another_channel/42' },
  ])('rejects changed/unsupported classification before admission: %j', async patch => {
    const f = fixture([{ ...identity, ...patch }]);
    expect(await f.store.authorizeDispatch(assessmentClaim(), false)).toBe(false);
    expect(f.writes).toHaveLength(0);
  });

  it('bounds the number of projections read for one source', async () => {
    const f = fixture(Array.from({ length: 26 }, () => identity));
    expect(await f.store.authorizeDispatch(assessmentClaim(), false)).toBe(false);
    expect(f.writes).toHaveLength(0);
  });

  it('compares all reviewed identity facts in the atomic admission statement', async () => {
    const f = fixture();
    expect(await f.store.authorizeDispatch(assessmentClaim(), false)).toBe(true);
    expect(f.isolations).toEqual(['Serializable']);
    expect(f.writes).toHaveLength(1);
    const write = f.writes[0]!;
    expect(JSON.parse(String(write.values[4]))).toEqual([identity]);
    expect(write.query).toContain('s.content_hash=a.source_revision_key');
    expect(write.query).toContain("encode(sha256(convert_to(i.query,'UTF8')),'hex')=a.interest_sha256");
    expect(write.query).toContain('proof.binding_config');
    expect(write.query).toContain('f.source_binding_id=proof.binding_id');
    expect(write.query).toContain("a.attempt_history->(a.attempts-1)->>'sentAt' IS NULL");
  });

  it('revalidates current Telegram identity before accepting a model result', async () => {
    const f = fixture([{ ...identity, binding_config: { channel: 'another_channel' } }]);
    expect(await f.store.complete(assessmentClaim(), scoringSuccess())).toBe(false);
    expect(f.writes).toHaveLength(0);
  });

  it('also compares identity in the final result mutation', async () => {
    const f = fixture();
    expect(await f.store.complete(assessmentClaim(), scoringSuccess())).toBe(true);
    expect(f.isolations).toEqual(['Serializable']);
    expect(JSON.parse(String(f.writes[0]!.values[20]))).toEqual([identity]);
    expect(f.writes[0]!.query).toContain("NULLIF($21::jsonb,'null'::jsonb)");
  });
});
