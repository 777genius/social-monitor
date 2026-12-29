import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const A: typeof import('./hetzner-release-authority.mjs') =
  createRequire(resolve('scripts/ci/hetzner-release-host-denials.mts'))('./hetzner-release-authority.mts');

// Finite host denial codes that the release client may copy into public receipts.
// The host returns a constant reason such as {"denied":"disk-space"}; anything outside this set is
// reported only as the generic cohort-host-denied, which hides the first failed admission check.
// The list lives beside the host code (ops/release/hetzner/host_denial_codes.json), where a test keeps it
// complete; never add free-form text.
const CODE = /^[a-z][a-z0-9-]{0,127}$/u;
const parsed: unknown = JSON.parse(readFileSync(resolve('ops/release/hetzner/host_denial_codes.json'), 'utf8'));
if (!Array.isArray(parsed) || !parsed.every((code): code is string => typeof code === 'string' && CODE.test(code)))
  throw new Error('host-denial-codes-invalid');
export const HOST_DENIAL_CODES: readonly string[] = parsed;

export const ADAPTER_FAILURE_VERBS = ['preflight', 'postgres-identity', 'database', 'backup', 'probe',
  'release-evidence', 'frontend-authority', 'backend-release-evidence', 'cohort-frontend-authority',
  'cohort-backend-release-evidence', 'migration-restore-proof', 'worker-capability', 'worker-drain',
  'worker-probe', 'cohort-worker-probe-v1', 'x-release-evidence'] as const;
export const ADAPTER_FAILURE_CODES = ['operator-denied', 'operator-command-status', 'operator-command-deadline',
  'operator-command-output', 'operator-command-failed', 'operator-not-current-main', 'operator-ci-run',
  'operator-ci-job', 'operator-ci-incomplete-jobs', 'operator-reviewed-delta', 'operator-package-build-contract',
  'operator-package-delta', 'github-auth-binding', 'github-auth-expired', 'github-auth-lease', 'github-auth-invalid',
  'operator-history-binding', 'operator-history-visibility', 'operator-database-identity-role',
  'operator-info-time', 'operator-info-identity', 'operator-info-no-full', 'operator-info-backup',
  'operator-backup-config-changed', 'operator-manifest-checksum', 'operator-closure', 'operator-input-changed'] as const;
export type AdapterFailure = { verb: string; code: string };
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function adapterFailure(value: unknown): AdapterFailure | undefined {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'code,verb'
    || typeof value.verb !== 'string' || !ADAPTER_FAILURE_VERBS.includes(value.verb as typeof ADAPTER_FAILURE_VERBS[number])
    || typeof value.code !== 'string' || !ADAPTER_FAILURE_CODES.includes(value.code as typeof ADAPTER_FAILURE_CODES[number])) return undefined;
  return { verb: value.verb, code: value.code };
}
/** Failure-only extension. Malformed context never becomes a success or a skip. */
export function hostDenial(response: { code: number; stdout: Buffer }):
  { denied: string; adapter_failure?: AdapterFailure } | undefined {
  if (response.code !== 1 || !Buffer.isBuffer(response.stdout) || response.stdout.length > 4096) return undefined;
  try {
    const value: unknown = A.parseJson(response.stdout, 4096);
    if (!object(value) || typeof value.denied !== 'string' || !CODE.test(value.denied)) return undefined;
    const keys = Object.keys(value).sort().join(',');
    if (keys === 'denied') return { denied: value.denied };
    if (keys !== 'adapter_failure,denied' || value.denied !== 'host-adapter-failed') return undefined;
    const detail = adapterFailure(value.adapter_failure);
    return { denied: value.denied, ...(detail ? { adapter_failure: detail } : {}) };
  } catch { return undefined; }
}
