import { PrismaUsageQuotaLedger, PrismaTransactionalUsageQuotaLedger } from './prisma-usage-quota-ledger';
const cmd={tenantId:'TEST-tenant' as never,workspaceId:'TEST-workspace' as never,subjectKey:'TEST',operation:'reader_summary.request',amount:1,limit:2,windowStartedAt:new Date('2026-12-02T12:00:00Z'),windowEndsAt:new Date('2026-12-02T13:00:00Z')};
test('ordinary ledger retries whole transaction after write conflict',async()=>{
 const tx=jest.fn().mockRejectedValueOnce({code:'P2034'}).mockResolvedValue({allowed:true,consumed:1,remaining:1});
 await expect(new PrismaUsageQuotaLedger({$transaction:tx} as never).reserve(cmd)).resolves.toEqual({allowed:true,consumed:1,remaining:1});expect(tx).toHaveBeenCalledTimes(2);
});
test('transaction-bound ledger immediately propagates conflict for outer transaction retry',async()=>{
 const failure={code:'P2034'};const del=jest.fn().mockRejectedValue(failure);
 await expect(new PrismaTransactionalUsageQuotaLedger({usageQuotaBucket:{deleteMany:del}} as never).reserve(cmd)).rejects.toBe(failure);expect(del).toHaveBeenCalledTimes(1);
});
test('standalone and transaction-bound ledger reserve the same bucket and reject over-limit',async()=>{
 const mk=()=>{let saved:Record<string,unknown>|null=null;return {usageQuotaBucket:{deleteMany:async()=>({count:0}),findUnique:async()=>saved,upsert:async({create,update}:{create:Record<string,unknown>;update:Record<string,unknown>})=>{saved=saved===null?create:{...saved,...update};return saved}}};};
 const a=mk(),b=mk();const owned=new PrismaUsageQuotaLedger({$transaction:async(f:(tx:typeof a)=>Promise<unknown>)=>f(a)} as never);const inner=new PrismaTransactionalUsageQuotaLedger(b as never);
 expect(await owned.reserve(cmd)).toEqual(await inner.reserve(cmd));expect(await owned.reserve(cmd)).toEqual(await inner.reserve(cmd));
 expect(await owned.reserve(cmd)).toEqual({allowed:false,consumed:2,remaining:0});expect(await inner.reserve(cmd)).toEqual({allowed:false,consumed:2,remaining:0});
});
