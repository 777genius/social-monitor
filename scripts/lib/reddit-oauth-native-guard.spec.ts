import { createHash } from 'node:crypto';
import { redditOAuthNativeAtomicProjection } from './reddit-oauth-native-guard';
import type { RedditOAuthNativeManifest } from './reddit-oauth-native-manifest';

const config=Buffer.from('{"mode":"listing","query":"example"}');
const id='11111111-1111-1111-1111-111111111111';
const manifest={scope:{tenantId:id,workspaceId:id,interestId:id,sourceBindingId:id,providerKey:'reddit'},
  bindingConfigSha256:createHash('sha256').update(config).digest('hex'),
  scanPolicy:{id,intervalSeconds:60,freshnessSeconds:120,retryBudget:2}} as RedditOAuthNativeManifest;
function fixture(role:boolean,relation:boolean){
  const query=jest.fn().mockResolvedValueOnce([{allowed:role}]).mockResolvedValueOnce(relation?[{interestQuery:'fixture'}]:[]);
  const tx={$queryRawUnsafe:query,$executeRawUnsafe:jest.fn().mockResolvedValue(0),feedItem:{},feedSignalBaselineSample:{}};
  const transaction=jest.fn(async (fn:(value:typeof tx)=>Promise<unknown>, _options:unknown)=>{void _options;return fn(tx);});
  const projection=redditOAuthNativeAtomicProjection({$transaction:transaction} as never,{generate:()=>id},manifest,config);
  return {query,transaction,projection};
}
describe('OAuth native transaction guard',()=>{
  it('checks the current collection role and the exact Reddit relation before projection',async()=>{
    const f=fixture(true,true),operation=jest.fn().mockResolvedValue('ok');
    await expect(f.projection.run(operation)).resolves.toBe('ok');
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.transaction.mock.calls[0]![1]).toMatchObject({isolationLevel:'Serializable'});
    expect(f.query).toHaveBeenCalledTimes(2);
    expect(f.query.mock.calls[1]![0]).toContain('c.provider_key=\'reddit\'');
    expect(f.query.mock.calls[1]!.slice(1)).toEqual([id,id,id,id,id,config.toString(),60,120,2]);
    expect(operation).toHaveBeenCalledTimes(1);
  });
  it('refuses an unavailable role or changed binding without calling projection or retrying',async()=>{
    for(const [role,relation] of [[false,true],[true,false]] as const){
      const f=fixture(role,relation),operation=jest.fn();
      await expect(f.projection.run(operation)).rejects.toThrow();
      expect(operation).not.toHaveBeenCalled();expect(f.transaction).toHaveBeenCalledTimes(1);
    }
  });
  it('does not retry an ambiguous transaction failure',async()=>{
    const f=fixture(true,true);
    f.transaction.mockRejectedValueOnce(Object.assign(new Error('commit unknown'),{code:'P2034'}));
    await expect(f.projection.run(jest.fn())).rejects.toThrow('commit unknown');
    expect(f.transaction).toHaveBeenCalledTimes(1);
  });
  it('rejects a config whose exact bytes do not match the pinned digest',()=>{
    expect(()=>redditOAuthNativeAtomicProjection({} as never,{generate:()=>id},manifest,Buffer.from('{}'))).toThrow();
  });
});
