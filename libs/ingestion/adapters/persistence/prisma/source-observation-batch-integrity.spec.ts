import { observationBatchDigest, verifyObservationBatch } from './source-observation-batch-integrity';

const observedAt = new Date('2026-12-01T00:00:01.000Z');
const item = { externalId: 'fixture', canonicalUrl: 'https://example.test/post', title: 'Synthetic', body: 'Fixture',
  publishedAt: '2026-12-01T00:00:00.000Z', metadata: { category: 'fixture' } };
const row = { externalId: item.externalId, observedAt, payload: item };
const batch = { sealed: true, observedAt, itemCount: 1, payloadDigest: observationBatchDigest([[item.externalId, item]]) };

describe('source observation batch integrity', () => {
  it('accepts an exact sanitized batch and a verified empty batch', () => {
    expect(verifyObservationBatch(batch, [row])).toEqual([item]);
    expect(verifyObservationBatch({ ...batch, itemCount: 0, payloadDigest: observationBatchDigest([]) }, [])).toEqual([]);
  });
  it('rejects incomplete, unsealed, modified and incorrectly scoped records', () => {
    expect(() => verifyObservationBatch({ ...batch, sealed: false }, [row])).toThrow();
    expect(() => verifyObservationBatch(batch, [])).toThrow();
    expect(() => verifyObservationBatch(batch, [{ ...row, externalId: 'different' }])).toThrow();
    expect(() => verifyObservationBatch(batch, [{ ...row, observedAt: new Date(0) }])).toThrow();
    expect(() => verifyObservationBatch(batch, [{ ...row, payload: { ...item, title: 'Changed' } }])).toThrow();
  });
  it('rejects unredacted or unexpected data even when its digest matches', () => {
    const unsafe = { ...item, metadata: { accessToken: 'fixture-secret-value' } };
    expect(() => verifyObservationBatch({ ...batch, payloadDigest: observationBatchDigest([[item.externalId, unsafe]]) },
      [{ ...row, payload: unsafe }])).toThrow();
    const extra = { ...item, rawProviderPayload: 'fixture' };
    expect(() => verifyObservationBatch({ ...batch, payloadDigest: observationBatchDigest([[item.externalId, extra]]) },
      [{ ...row, payload: extra }])).toThrow();
  });
});
