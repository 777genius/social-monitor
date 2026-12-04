import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { assessmentPostgresFixture } from './reader-value-postgres-fixture';
import { seedAssessmentSource } from './reader-value-postgres-fixture';
import { PrismaReaderValueAssessmentStore } from '../../libs/relevance/infrastructure/reader-value/prisma-reader-value-assessment-store';
import { ConservativeReaderValueInputBuilder } from '../../libs/relevance/infrastructure/reader-value/reader-value-input-builder';
import { SourceContentSafetyPolicy } from '../../libs/relevance/domain/source-content-safety';
import { AssessReaderValueBatchUseCase } from '../../libs/relevance/application/use-cases/assess-reader-value-batch.use-case';
import type { ReaderValueScoringOutcome } from '../../libs/relevance/application/contracts/reader-value-assessment-store';
import type { AssessmentSqlClient, AssessmentSqlTransaction } from '../../libs/relevance/infrastructure/reader-value/assessment-sql';

type Fixture = Awaited<ReturnType<typeof assessmentPostgresFixture>>;
const metadata = { channel: 'example_channel', messageId: '42',
  nativeContentComplete: true, nativeContentIncomplete: false };
const canonicalUrl = 'https://t.me/example_channel/42';

async function seedTelegram(fixture: Fixture) {
  const { setup } = fixture;
  const seed = await seedAssessmentSource(setup);
  const catalog = await setup.query<{ id: string }>(`INSERT INTO source_catalog_entries
    (id,provider_key,display_name,acquisition_mode,readiness,updated_at)
    VALUES($1,'telegram','fixture','pull','enabled_beta',clock_timestamp())
    ON CONFLICT (provider_key) DO UPDATE SET provider_key=EXCLUDED.provider_key RETURNING id`, [randomUUID()]);
  await setup.query(`UPDATE source_bindings SET source_catalog_entry_id=$2,
    config='{"channel":"example_channel"}' WHERE id=$1`, [seed.bindingId, catalog.rows[0]!.id]);
  await setup.query(`UPDATE source_items SET provider_key='telegram',canonical_url=$2,
    metadata=$3::jsonb,content_hash='telegram-test' WHERE id=$1`,
  [seed.input.sourceItemId, canonicalUrl, JSON.stringify(metadata)]);
  await setup.query(`UPDATE feed_items SET provider_key='telegram',canonical_url=$2,
    provider_metadata=$3::jsonb WHERE id=$1`, [seed.feedId, canonicalUrl, JSON.stringify(metadata)]);
  const prepared = new ConservativeReaderValueInputBuilder(new SourceContentSafetyPolicy()).prepare({
    tenantId: seed.input.tenantId,workspaceId: seed.input.workspaceId,interestId: seed.input.interestId,
    sourceItemId: seed.input.sourceItemId,providerKey: 'telegram',canonicalUrl,
    title: 'method',body: 'full source body',interest: 'Testing methods',
    capture: { representationVersion: 'fixture.v1',availability: 'complete',segments: [] },
    availableAt: '2026-12-01T00:00:00Z',
  }, 'telegram-test');
  assert(prepared.ok);
  return { ...seed, input: prepared.value };
}

/** A concurrent writer after the admission snapshot must invalidate the later result. */
class AfterIdentityReadClient implements AssessmentSqlClient {
  private changed = false;
  constructor(private readonly client: AssessmentSqlClient, private readonly mutate: () => Promise<void>) {}
  $queryRawUnsafe<T>(): Promise<T> { throw new Error('Scoped transaction required'); }
  $executeRawUnsafe(): Promise<number> { throw new Error('Scoped transaction required'); }
  $transaction<T>(operation: (tx: AssessmentSqlTransaction) => Promise<T>,
    options: { isolationLevel: 'Serializable' | 'ReadCommitted';maxWait: number;timeout: number }): Promise<T> {
    return this.client.$transaction(tx => operation({
      $executeRawUnsafe: (query, ...values) => tx.$executeRawUnsafe(query, ...values),
      $queryRawUnsafe: async <R>(query: string, ...values: unknown[]) => {
        const result = await tx.$queryRawUnsafe<R>(query, ...values);
        if (!this.changed && query.includes('reader_value_dispatch_identity')) {
          this.changed = true;
          await this.mutate();
        }
        return result;
      },
    }), options);
  }
}

export async function checkReaderValueTelegramDispatch(fixture: Fixture, success: ReaderValueScoringOutcome) {
  const store = new PrismaReaderValueAssessmentStore(fixture.client);
  const valid = await seedTelegram(fixture);
  assert(await store.ensure(randomUUID(), valid.input));
  let modelCalls = 0;
  const batch = new AssessReaderValueBatchUseCase(store,
    { score: async () => { modelCalls += 1; return success; } }, { generate: randomUUID });
  const command = (input: typeof valid.input) => ({ ...input, limit: 1, pinnedOnly: false });
  assert.deepEqual((await batch.execute(command(valid.input))).ok, true);
  assert.equal(modelCalls, 1, 'eligible Telegram admission sends exactly once');
  assert.equal((await batch.execute(command(valid.input))).ok, true);
  assert.equal(modelCalls, 1, 'completed assessment is not dispatched again');

  const mutations = [
    async (seed: typeof valid) => { await fixture.setup.query(
      `UPDATE source_bindings SET config='{"channel":"another_channel"}' WHERE id=$1`, [seed.bindingId]); },
    async (seed: typeof valid) => { await fixture.setup.query(
      "UPDATE source_items SET body='edited source',content_hash='edited-revision' WHERE id=$1", [seed.input.sourceItemId]); },
    async (seed: typeof valid) => { await fixture.setup.query(
      "UPDATE interests SET query='Changed interest' WHERE id=$1", [seed.input.interestId]); },
    async (seed: typeof valid) => { await fixture.setup.query(
      "UPDATE source_bindings SET status='PAUSED' WHERE id=$1", [seed.bindingId]); },
    async (seed: typeof valid) => { await fixture.setup.query(
      "UPDATE feed_items SET status='TOMBSTONED' WHERE id=$1", [seed.feedId]); },
    async (seed: typeof valid) => { await fixture.setup.query(
      `UPDATE feed_items SET provider_metadata=provider_metadata||'{"nativeContentIncomplete":true}'::jsonb WHERE id=$1`,
      [seed.feedId]); },
  ];
  for (const mutate of mutations) {
    const seed = await seedTelegram(fixture);
    assert(await store.ensure(randomUUID(), seed.input));
    await mutate(seed);
    assert.equal((await batch.execute(command(seed.input))).ok, true);
    assert.equal(modelCalls, 1, 'changes before admission do not invoke the model');
  }

  // The Serializable admission snapshot is the linearization point, conditional
  // on a committed sentAt mutation. A later writer cannot unsend that request,
  // but completion rechecks current identity. No source-lock grant is added.
  for (const mutate of mutations) {
    const seed = await seedTelegram(fixture);
    assert(await store.ensure(randomUUID(), seed.input));
    const raceStore = new PrismaReaderValueAssessmentStore(
      new AfterIdentityReadClient(fixture.client, () => mutate(seed)));
    const raceBatch = new AssessReaderValueBatchUseCase(raceStore,
      { score: async () => { modelCalls += 1; return success; } }, { generate: randomUUID });
    const result = await raceBatch.execute(command(seed.input));
    assert(result.ok);
    assert.equal(result.value.dispatched, 1, 'one request was admitted before the concurrent change');
    assert.equal(result.value.assessed, 0, 'the changed identity cannot accept the old response');
    assert.equal(result.value.discarded, 1);
    assert.equal(modelCalls, 2 + mutations.indexOf(mutate), 'one model call per admitted request');
  }

  const afterAdmission = await seedTelegram(fixture);
  const assessment = await store.ensure(randomUUID(), afterAdmission.input); assert(assessment);
  const lateBatch = new AssessReaderValueBatchUseCase(store, { score: async () => {
    modelCalls += 1;
    await mutations[0]!(afterAdmission);
    return success;
  } }, { generate: randomUUID });
  const late = await lateBatch.execute(command(afterAdmission.input));
  assert(late.ok);
  assert.equal(late.value.dispatched, 1);
  assert.equal(late.value.assessed, 0);
  assert.equal(late.value.discarded, 1);
  assert.equal(modelCalls, 2 + mutations.length, 'an admitted request may finish after a configuration change');
  const persisted = await fixture.setup.query('SELECT state,result FROM reader_value_assessments WHERE id=$1', [assessment.id]);
  assert.equal(persisted.rows[0].state, 'running');
  assert.equal(persisted.rows[0].result, null, 'stale response never becomes an assessed result');
  await lateBatch.execute(command(afterAdmission.input));
  assert.equal(modelCalls, 2 + mutations.length, 'discarding a stale result does not immediately repeat HTTP');

  const concurrent = await seedTelegram(fixture);
  assert(await store.ensure(randomUUID(), concurrent.input));
  const claim = await store.claim(concurrent.input, concurrent.input.modelConfigVersion, randomUUID(), false); assert(claim);
  const admissions = await Promise.all([store.authorizeDispatch(claim, false), store.authorizeDispatch(claim, false)]);
  assert.equal(admissions.filter(Boolean).length, 1, 'sentAt comparison admits one request for a lease');
}
