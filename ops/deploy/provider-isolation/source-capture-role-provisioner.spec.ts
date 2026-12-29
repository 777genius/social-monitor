import type { Client } from 'pg';
import { prepareCaptureRole, type CaptureRoleRequest } from './source-capture-role-provisioner';

const request: CaptureRoleRequest = { roleName: 'sm_capture_0123456789abcdef0123456789abcdef',
  tenantId: '10000000-0000-4000-8000-000000000001', workspaceId: '10000000-0000-4000-8000-000000000002',
  sourceBindingId: '10000000-0000-4000-8000-000000000003', scanJobId: '10000000-0000-4000-8000-000000000004',
  admissionId: '10000000-0000-4000-8000-000000000005', providerKey: 'reddit' };

it('refuses an unsafe SQL identifier before using the connection', async () => {
  const query = jest.fn();
  await expect(prepareCaptureRole({ query } as unknown as Client, { ...request, roleName: 'bad"; SELECT 1' }))
    .rejects.toThrow('Invalid source capture role request');
  expect(query).not.toHaveBeenCalled();
});

it('reports an ambiguous commit even when the connection accepts rollback', async () => {
  const query = jest.fn(async (sql: string) => {
    if (sql.startsWith('SELECT oid::text')) return { rows: [{ oid: '123', safe: true }] };
    if (sql.includes('AS sessions')) return { rows: [{ sessions: '0', database_connect: true, safe_helpers_present: true,
      schema_create: false, table_access: false, sequence_access: false, role_settings: false, unsafe_function: false }] };
    if (sql.includes('SELECT j.id::text FROM public.scan_jobs')) return { rows: [{ id: request.scanJobId }] };
    if (sql.startsWith('INSERT INTO public.source_scan_role_scopes')) return { rows: [{ role_oid: '123' }] };
    if (sql === 'COMMIT') throw new Error('synthetic lost acknowledgement');
    return { rows: [] };
  });
  await expect(prepareCaptureRole({ query } as unknown as Client, request)).rejects.toThrow('outcome unknown');
  expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
});

it('treats a failed rollback as an unknown outcome', async () => {
  const query = jest.fn(async (sql: string) => {
    if (sql.startsWith('SELECT oid::text')) throw new Error('synthetic query failure');
    if (sql === 'ROLLBACK') throw new Error('synthetic disconnect');
    return { rows: [] };
  });
  await expect(prepareCaptureRole({ query } as unknown as Client, request)).rejects.toThrow('outcome unknown');
});
