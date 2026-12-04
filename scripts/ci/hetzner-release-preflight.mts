import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ClientError, command } from './hetzner-release-client.mjs';
import type { Transport, TransportResult } from './hetzner-release-client.mjs';

const A: typeof import('./hetzner-release-authority.mjs') =
  createRequire(resolve('scripts/ci/hetzner-release-preflight.mts'))('./hetzner-release-authority.mts');
const D: typeof import('./hetzner-release-host-denials.mts') =
  createRequire(resolve('scripts/ci/hetzner-release-preflight.mts'))('./hetzner-release-host-denials.mts');
const HOST_DENIALS = new Set<string>(D.HOST_DENIAL_CODES);
const SSH_DIAGNOSTICS = new Set(['host-key', 'publickey', 'private-key', 'timeout', 'network', 'unknown']);
const TRANSACTION = /^[0-9a-f]{40}-[1-9][0-9]{0,14}$(?![\s\S])/u;
const DIGEST = /^sha256:[0-9a-f]{64}$(?![\s\S])/u;
const RECEIPT_BYTES = 2 * 1024 * 1024;
type Unknown = { status: 'unknown'; diagnostic: string };
type BaseObservation = { machine_id: string; api_image: string; compose: string };
type ReceiptValidator = (input: unknown, sha: string, run: string,
  outcome: 'activated' | 'rolled-back') => Record<string, unknown>;
const unknown = (diagnostic: string): Unknown => ({ status: 'unknown', diagnostic });

function denied(response: TransportResult): Unknown {
  if (response.code === 255) return unknown(response.diagnostic && SSH_DIAGNOSTICS.has(response.diagnostic)
    ? `ssh-${response.diagnostic}` : 'transport-uncertain');
  try {
    const value = A.exact(A.parseJson(response.stdout, 4096), ['denied']);
    if (typeof value.denied === 'string' && HOST_DENIALS.has(value.denied))
      return unknown(`host-${value.denied}`);
  } catch { /* A denied response is not a receipt, even when its body is malformed. */ }
  return unknown('host-denied');
}

/** Fixed, single read; no discovery, write retry, auth lease, verify or recovery. */
async function read<T>(transport: Transport, verb: 'backend-preflight' | 'cohort-receipt',
  args: readonly string[], maximum: number, decode: (value: unknown, bytes: Buffer) => T): Promise<T | Unknown> {
  try {
    const response = await transport(command(verb, args));
    A.requireValue(Number.isInteger(response.code) && Buffer.isBuffer(response.stdout), 'transport-result');
    if (response.code !== 0) return denied(response);
    return decode(A.parseJson(response.stdout, maximum), response.stdout);
  } catch (error) {
    if (error instanceof ClientError && SSH_DIAGNOSTICS.has(error.code.replace(/^ssh-/u, '')))
      return unknown(error.code.startsWith('ssh-') ? error.code : `ssh-${error.code}`);
    if (error instanceof A.AuthorityError) return unknown(
      error.code === 'json-size' || error.code === 'backend-observation-changed' ? error.code : 'invalid-response');
    return unknown('transport-uncertain');
  }
}

function backendObservation(input: unknown, base: BaseObservation) {
  const value = A.exact(input,
    ['environment', 'machine_id', 'active_image_ids', 'snapshot', 'compose', 'latch']);
  A.requireValue(value.environment === 'production-hetzner' && value.machine_id === base.machine_id &&
    value.latch === false, 'backend-preflight');
  const images = A.exact(value.active_image_ids, ['api', 'jev-intelligence-worker']);
  const api = A.text(images.api, DIGEST, 'backend-image');
  const worker = A.text(images['jev-intelligence-worker'], DIGEST, 'backend-image');
  const compose = A.text(value.compose, DIGEST, 'backend-compose');
  A.requireValue(api === base.api_image && compose === base.compose, 'backend-observation-changed');
  return { status: 'observed' as const, active_image_ids: { api, 'jev-intelligence-worker': worker },
    snapshot: A.text(value.snapshot, DIGEST, 'backend-snapshot'), compose };
}

function recordedReceipt(input: unknown, bytes: Buffer, sha: string, run: string,
  outcome: 'activated' | 'rolled-back', validateReceipt: ReceiptValidator) {
  // Reuse the activation/recovery validator; publish only this finite historical projection.
  const value = validateReceipt(input, sha, run, outcome);
  const images = A.exact(value.active_image_ids, ['api', 'jev-intelligence-worker', 'frontend']);
  return { status: 'recorded' as const, outcome,
    receipt_sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    image_id: A.text(value.image_id, DIGEST, 'cohort-receipt-image'),
    active_image_ids: {
      api: A.text(images.api, DIGEST, 'cohort-receipt-image'),
      'jev-intelligence-worker': A.text(images['jev-intelligence-worker'], DIGEST, 'cohort-receipt-image'),
      frontend: A.text(images.frontend, DIGEST, 'cohort-receipt-image'),
    },
    active_frontend_tree_sha256: A.text(value.active_frontend_tree_sha256, DIGEST, 'cohort-receipt-tree') };
}

/** Point-in-time backend identities and recorded terminal facts are not a full
 * current-cohort reconciliation. Unknown receipts never prove absence or no effects. */
export async function observeReadonlyEvidence(transport: Transport, base: BaseObservation,
  transactionId: string | undefined, validateReceipt: ReceiptValidator) {
  if (transactionId !== undefined) A.text(transactionId, TRANSACTION, 'preflight-transaction-id');
  const backend = await read(transport, 'backend-preflight', [], 65536,
    value => backendObservation(value, base));
  if (transactionId === undefined) return { backend, cohort_reconciliation: 'not-performed' as const,
    transaction: unknown('transaction-not-specified') };
  const sha = transactionId.slice(0, 40), run = transactionId.slice(41);
  const activated = await read(transport, 'cohort-receipt', [transactionId], RECEIPT_BYTES,
    (value, bytes) => recordedReceipt(value, bytes, sha, run, 'activated', validateReceipt));
  const rolledBack = await read(transport, 'cohort-receipt', [`${transactionId}-rollback`], RECEIPT_BYTES,
    (value, bytes) => recordedReceipt(value, bytes, sha, run, 'rolled-back', validateReceipt));
  return { backend, cohort_reconciliation: 'not-performed' as const,
    transaction: { status: 'receipts-observed' as const, id: transactionId, current_state: 'unknown' as const,
      activated, rolled_back: rolledBack } };
}
