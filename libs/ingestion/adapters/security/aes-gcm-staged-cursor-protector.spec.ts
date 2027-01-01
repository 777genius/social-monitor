import { AesGcmStagedCursorProtector } from './aes-gcm-staged-cursor-protector';
import type { StagedCursorBinding, StagedCursorWindow } from '../../ports';

const binding: StagedCursorBinding = { tenantId: 'tenant', workspaceId: 'workspace', sourceBindingId: 'binding',
  scanJobId: 'job', providerKey: 'fixture', observedAt: new Date('2026-12-01T00:00:00Z'),
  payloadDigest: 'a'.repeat(64), projectionContextDigest: 'b'.repeat(64),
  fetchEvidence: { schemaVersion: 1, returnedItemCount: 1, conversationUnitCount: 0, hasBaseCursor: true,
    hasNextCursor: true, warningCount: 0, telemetryState: 'absent' } };
const cursor: StagedCursorWindow = { baseCursor: 'synthetic-old-cursor', nextCursor: 'synthetic-new-cursor' };
const keys = new Map([['v1', Buffer.alloc(32, 7)], ['v2', Buffer.alloc(32, 8)]]);

describe('staged cursor encryption', () => {
  it('round trips while hiding cursor values and generating distinct nonces', () => {
    const protector = new AesGcmStagedCursorProtector('v1', keys);
    const first = protector.seal(binding, cursor), second = protector.seal(binding, cursor);
    expect(protector.open(binding, first)).toEqual(cursor);
    expect(first.nonce).not.toBe(second.nonce);
    expect(JSON.stringify(first)).not.toContain('synthetic-old-cursor');
    expect(JSON.stringify(first)).not.toContain('synthetic-new-cursor');
  });
  it('rejects changed source, job, content, evidence, ciphertext and wrong keys', () => {
    const protector = new AesGcmStagedCursorProtector('v1', keys);
    const envelope = protector.seal(binding, cursor);
    for (const changed of [
      { ...binding, tenantId: 'other' }, { ...binding, workspaceId: 'other' }, { ...binding, sourceBindingId: 'other' },
      { ...binding, scanJobId: 'other' }, { ...binding, providerKey: 'other' },
      { ...binding, observedAt: new Date('2026-12-02T00:00:00Z') }, { ...binding, payloadDigest: 'c'.repeat(64) },
      { ...binding, projectionContextDigest: 'c'.repeat(64) },
      { ...binding, fetchEvidence: { ...binding.fetchEvidence, warningCount: 2 } },
    ]) expect(() => protector.open(changed, envelope)).toThrow('Staged cursor unavailable');
    expect(() => protector.open(binding, { ...envelope, tag: 'A'.repeat(22) })).toThrow('Staged cursor unavailable');
    expect(() => protector.open(binding, { ...envelope, ciphertext: `${envelope.ciphertext}=` })).toThrow('Staged cursor unavailable');
    expect(() => protector.open(binding, { ...envelope, keyId: 'v2' })).toThrow('Staged cursor unavailable');
    expect(() => new AesGcmStagedCursorProtector('v1', new Map([['v1', Buffer.alloc(32, 9)]])).open(binding, envelope))
      .toThrow('Staged cursor unavailable');
  });
  it('allows key rotation only when the original key is available', () => {
    const original = new AesGcmStagedCursorProtector('v1', keys).seal(binding, cursor);
    expect(new AesGcmStagedCursorProtector('v2', keys).open(binding, original)).toEqual(cursor);
    expect(() => new AesGcmStagedCursorProtector('v2', new Map([['v2', Buffer.alloc(32, 8)]])).open(binding, original))
      .toThrow('Staged cursor unavailable');
  });
  it('preserves the distinction between an empty cursor and no cursor', () => {
    const protector = new AesGcmStagedCursorProtector('v1', keys);
    const emptyBinding = { ...binding, fetchEvidence: { ...binding.fetchEvidence, hasNextCursor: false } };
    const empty = protector.seal(emptyBinding, { baseCursor: '' });
    expect(protector.open(emptyBinding, empty)).toEqual({ baseCursor: '' });
  });
  it('round trips the bounded maximum with escaped characters', () => {
    const protector = new AesGcmStagedCursorProtector('v1', keys);
    const large = { baseCursor: '\u0000'.repeat(65_536), nextCursor: '\u0000'.repeat(65_536) };
    expect(protector.open(binding, protector.seal(binding, large))).toEqual(large);
  });
  it('fails closed for inconsistent cursor evidence and oversized data', () => {
    const protector = new AesGcmStagedCursorProtector('v1', keys);
    expect(() => protector.seal(binding, { nextCursor: 'synthetic' })).toThrow();
    expect(() => protector.seal(binding, { ...cursor, nextCursor: 'x'.repeat(65_537) })).toThrow();
    expect(() => new AesGcmStagedCursorProtector('v1', new Map([['v1', Buffer.alloc(31)] ]))).toThrow();
  });
});
