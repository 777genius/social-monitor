import { randomUUID } from 'node:crypto';
import { runWithTenantDatabaseAccess } from '@social-monitor/platform-persistence';
import { tenantId, workspaceId } from '@social-monitor/shared-kernel';
import type { ScanCursorRepositoryPort, ScanLease, ScanLeasePort } from '@social-monitor/ingestion/ports';
import type { Client } from 'pg';

type Fixture = { readonly tenant: string; readonly workspace: string; readonly a: string; readonly b: string };

/** Called only after the caller verifies the private disposable database identity. */
export async function checkCursorAdmissionIsolation(client: Client, leases: ScanLeasePort,
  cursors: ScanCursorRepositoryPort, fixture: Fixture): Promise<void> {
  const scope = { tenantId: tenantId(fixture.tenant), workspaceId: workspaceId(fixture.workspace) };
  const acquire = (binding: string) => runWithTenantDatabaseAccess(scope, () => leases.acquire({ ...scope,
    sourceBindingId: binding, providerKey: 'fake-source', scanJobId: randomUUID(), workerId: 'synthetic',
    leasedAt: new Date(), ttlSeconds: 300 }));
  const a = await acquire(fixture.a), b = await acquire(fixture.b);
  if (a === null || b === null || a.sourceAdmissionId === undefined || b.sourceAdmissionId === undefined) {
    throw new Error('Synthetic source admissions unavailable');
  }
  const save = (lease: ScanLease, binding: string, cursor: string) => runWithTenantDatabaseAccess(scope, () => cursors.save({
    ...scope, sourceBindingId: binding, providerKey: 'fake-source', cursor, committedAt: new Date(),
    scan: { scanJobId: lease.scanJobId, admissionId: lease.sourceAdmissionId },
  }));
  await expect(save(a, fixture.b, 'wrong-binding')).rejects.toThrow(/cursor (?:admission|authority) unavailable/i);
  await expect(save({ ...a, scanJobId: b.scanJobId }, fixture.a, 'wrong-job')).rejects.toThrow(/cursor (?:admission|authority) unavailable/i);
  const prior = await client.query('SELECT cursor_payload FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key=$3',
    [fixture.tenant, fixture.a, 'fake-source']);
  let pending: Promise<unknown> | undefined, independent: Promise<void> | undefined, committed = false;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    pending = save(a, fixture.a, 'stale-synthetic-cursor').then(() => 'saved', () => 'rejected');
    await waitForLock(client);
    const deadline = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Independent cursor stalled')), 4_000); });
    independent = save(b, fixture.b, 'independent-synthetic-cursor');
    await Promise.race([independent, deadline]);
    await client.query('COMMIT');
    committed = true;
    expect(await pending).toBe('rejected');
    const after = await client.query('SELECT cursor_payload FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key=$3',
      [fixture.tenant, fixture.a, 'fake-source']);
    expect(after.rows).toEqual(prior.rows);
    const other = await client.query('SELECT cursor_payload FROM cursor_checkpoints WHERE tenant_id=$1 AND source_binding_id=$2 AND provider_key=$3',
      [fixture.tenant, fixture.b, 'fake-source']);
    expect(other.rows).toEqual([{ cursor_payload: { cursor: 'independent-synthetic-cursor' } }]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (!committed) await client.query('ROLLBACK');
    if (pending !== undefined) await pending;
    if (independent !== undefined) await Promise.allSettled([independent]);
    if (!committed) await client.query('DELETE FROM source_scan_admissions WHERE id=$1', [a.sourceAdmissionId]);
    await client.query('DELETE FROM scan_leases WHERE scan_job_id=$1', [a.scanJobId]);
    await runWithTenantDatabaseAccess(scope, () => leases.release(b));
  }
}

async function waitForLock(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await client.query('SELECT pg_stat_clear_snapshot()');
    const result = await client.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND query LIKE '%source_scan_cursor_generation%') AS waiting");
    if (result.rows[0]?.waiting === true) return;
    await client.query('SELECT pg_sleep(0.02)');
  }
  throw new Error('Synthetic cursor write did not reach its admission lock');
}
