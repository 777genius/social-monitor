import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { StagedCursorBinding, StagedCursorEnvelope, StagedCursorProtectorPort, StagedCursorWindow } from '../../ports';
import { stableObservationJson } from '../persistence/prisma/source-observation-batch-integrity';
import { validateStagedFetchEvidence } from '../../features/execute-scan/staged-fetch-evidence';

const MAX_CURSOR_BYTES = 65_536;
const MAX_CIPHERTEXT_BYTES = 12 * MAX_CURSOR_BYTES + 128;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** Inject keys from trusted composition; this class never reads env or generates a durable key. */
export class AesGcmStagedCursorProtector implements StagedCursorProtectorPort {
  private readonly keys: ReadonlyMap<string, Buffer>;

  constructor(private readonly writeKeyId: string, keys: ReadonlyMap<string, Buffer>) {
    if (!KEY_ID.test(writeKeyId) || keys.size === 0 || !keys.has(writeKeyId) ||
        [...keys].some(([id, key]) => !KEY_ID.test(id) || !Buffer.isBuffer(key) || key.length !== 32)) {
      throw new Error('Invalid staged cursor key configuration');
    }
    this.keys = new Map([...keys].map(([id, key]) => [id, Buffer.from(key)]));
  }

  seal(binding: StagedCursorBinding, cursor: StagedCursorWindow): StagedCursorEnvelope {
    const plaintext = encodeWindow(cursor);
    assertPresence(binding, cursor);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.writeKeyId)!, iv, { authTagLength: 16 });
    cipher.setAAD(associatedData(binding, this.writeKeyId));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { schemaVersion: 1, algorithm: 'aes-256-gcm', keyId: this.writeKeyId,
      nonce: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
  }

  open(binding: StagedCursorBinding, value: unknown): StagedCursorWindow {
    try {
      if (!plainRecord(value) || Object.keys(value).sort().join('|') !== 'algorithm|ciphertext|keyId|nonce|schemaVersion|tag' ||
          value.schemaVersion !== 1 || value.algorithm !== 'aes-256-gcm' || typeof value.keyId !== 'string' || !KEY_ID.test(value.keyId)) {
        throw new Error('Invalid envelope');
      }
      const key = this.keys.get(value.keyId);
      if (key === undefined) throw new Error('Unknown key');
      const iv = decode(value.nonce, 12), tag = decode(value.tag, 16), ciphertext = decode(value.ciphertext, undefined, MAX_CIPHERTEXT_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(associatedData(binding, value.keyId));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const decoded: unknown = JSON.parse(plaintext.toString('utf8'));
      if (!Array.isArray(decoded) || decoded.length !== 2 ||
          !decoded.every((item: unknown) => item === null || typeof item === 'string')) throw new Error('Invalid cursor');
      const window = { ...(decoded[0] === null ? {} : { baseCursor: decoded[0] as string }),
        ...(decoded[1] === null ? {} : { nextCursor: decoded[1] as string }) };
      encodeWindow(window);
      assertPresence(binding, window);
      return window;
    } catch { throw new Error('Staged cursor unavailable'); }
  }
}

const associatedData = (binding: StagedCursorBinding, keyId: string): Buffer => {
  if (![binding.tenantId, binding.workspaceId, binding.sourceBindingId, binding.scanJobId, binding.providerKey].every((id) => id.trim()) ||
      !Number.isFinite(binding.observedAt.getTime()) || !DIGEST.test(binding.payloadDigest) ||
      (binding.projectionContextDigest !== null && !DIGEST.test(binding.projectionContextDigest))) throw new Error('Invalid staged cursor binding');
  if (validateStagedFetchEvidence(binding.fetchEvidence, 0) === null) throw new Error('Invalid staged cursor binding');
  return Buffer.from(stableObservationJson(['staged-cursor-v1', keyId, binding.tenantId, binding.workspaceId,
    binding.sourceBindingId, binding.scanJobId, binding.providerKey, binding.observedAt.toISOString(),
    binding.payloadDigest, binding.projectionContextDigest, binding.fetchEvidence]), 'utf8');
};

const encodeWindow = (cursor: StagedCursorWindow): Buffer => {
  if (!plainRecord(cursor) || Object.keys(cursor).some((key) => !['baseCursor', 'nextCursor'].includes(key)) ||
      [cursor.baseCursor, cursor.nextCursor].some((value) => value !== undefined &&
        (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_CURSOR_BYTES))) throw new Error('Invalid staged cursor');
  return Buffer.from(JSON.stringify([cursor.baseCursor ?? null, cursor.nextCursor ?? null]), 'utf8');
};
const assertPresence = (binding: StagedCursorBinding, cursor: StagedCursorWindow): void => {
  if (binding.fetchEvidence.hasBaseCursor !== (cursor.baseCursor !== undefined) ||
      binding.fetchEvidence.hasNextCursor !== (cursor.nextCursor !== undefined)) throw new Error('Staged cursor evidence mismatch');
};
const decode = (value: unknown, length?: number, maxLength = 32): Buffer => {
  if (typeof value !== 'string' || value.length > Math.ceil(maxLength * 4 / 3) || !/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid encoding');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (length !== undefined && bytes.length !== length)) throw new Error('Invalid encoding');
  return bytes;
};
const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
