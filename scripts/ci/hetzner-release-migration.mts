import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { command } from './hetzner-release-client.mjs';
import type { Transport } from './hetzner-release-client.mjs';
const A: typeof import('./hetzner-release-authority.mjs') =
  createRequire(resolve('scripts/ci/hetzner-release-migration.mts'))('./hetzner-release-authority.mts');
export const MIGRATION_ACTIONS = ['migration-prepare', 'migration-run', 'migration-activate',
  'migration-recover', 'migration-cancel', 'migration-rollback'] as const;
export type MigrationAction = typeof MIGRATION_ACTIONS[number];
export function migrationAction(value: unknown): MigrationAction {
  A.requireValue(typeof value === 'string' && MIGRATION_ACTIONS.includes(value as MigrationAction), 'migration-action');
  return value as MigrationAction;
}
/** A single explicit effect. Lost/malformed replies require inspection of the same
 * host journal and a separately dispatched recovery; never retry or auto-rollback. */
export async function executeMigration(transport: Transport, action: MigrationAction, sha: string, run: string,
  record: (value: unknown) => Promise<void>,
  terminalReceipt: (value: unknown, outcome: 'activated' | 'rolled-back') => unknown): Promise<Record<string, unknown>> {
  migrationAction(action);
  const wire = command(`cohort-${action}`, [sha, run]);
  await record({ phase: 'migration-intent', action, sha, ci_run_id: run });
  try {
    const response = await transport(wire);
    A.requireValue(response.code === 0, 'migration-response-unknown');
    const value = A.object(A.parseJson(response.stdout, 2 * 1024 * 1024));
    if (action === 'migration-prepare' || action === 'migration-run' || action === 'migration-recover'
      || action === 'migration-cancel') {
      const phase = action === 'migration-prepare' ? 'prepared' : action === 'migration-cancel' ? 'cancelled' : 'migrated';
      A.requireValue(Object.keys(value).length === 1 && value.phase === phase, 'migration-response-binding');
    } else if (action === 'migration-rollback' && value.phase === 'migrated-unstarted') {
      A.requireValue(Object.keys(value).length === 1, 'migration-response-binding');
    } else {
      A.requireValue(value.sha === sha && value.ci_run_id === run
        && (value.schema === 'social-monitor-cohort-release-receipt-v1'
          ? value.outcome === (action === 'migration-activate' ? 'activated' : 'rolled-back')
          : ['draining', 'starting'].includes(value.phase as string)), 'migration-response-binding');
    }
    if (value.schema === 'social-monitor-cohort-release-receipt-v1')
      terminalReceipt(value, action === 'migration-activate' ? 'activated' : 'rolled-back');
    return value;
  } catch {
    await record({ phase: 'migration-unknown', action, sha, ci_run_id: run,
      reconciliation: 'inspect-same-journal-before-explicit-recovery' });
    throw new A.AuthorityError('migration-reconciliation-required');
  }
}

/** Classify an already validated host reply without changing its wire protocol. */
export function migrationObservation(action: MigrationAction, sha: string, run: string,
  receipt: Record<string, unknown>): Record<string, string> {
  const continuation = ['draining', 'starting'].includes(receipt.phase as string);
  return { phase: continuation ? 'migration-continuation-required'
    : receipt.schema === 'social-monitor-cohort-release-receipt-v1' ? 'migration-terminal' : 'migration-observed',
    action, sha, ci_run_id: run, ...(continuation ? { next_action: action,
      continuation: 'explicit-same-action-same-sha-same-run' } : {}) };
}

export type MigrationRecoveryAction = 'migration-recover' | 'migration-cancel' | 'migration-rollback';
export function migrationRecoveryAction(value: unknown): MigrationRecoveryAction {
  A.requireValue(['migration-recover', 'migration-cancel', 'migration-rollback'].includes(value as string), 'migration-recovery-action');
  return value as MigrationRecoveryAction;
}
/** This transport cannot authorize a new migration or deploy, even for the same pair. */
export function migrationRecoveryTransport(sha: string, run: string, transport: Transport): Transport {
  A.text(sha, A.SHA, 'recovery-sha'); A.text(run, A.RUN, 'recovery-run');
  return async (wire, source) => {
    const [verb, ...args] = wire.split(' ');
    A.requireValue(verb && ['cohort-migration-recover', 'cohort-migration-cancel', 'cohort-migration-rollback'].includes(verb)
      && args.length === 2 && args[0] === sha && args[1] === run && source === undefined, 'migration-recovery-scope');
    command(verb, args);
    return transport(wire);
  };
}
