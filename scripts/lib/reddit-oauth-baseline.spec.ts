import { insertOnlyRedditBaseline } from './reddit-historical-atomic-projection';

describe('prepared Reddit baseline mutations',()=>{
  it('creates rather than updating and refuses to delete an existing sample',async()=>{
    const create=jest.fn().mockResolvedValue({id:'new'}),upsert=jest.fn(),deleteMany=jest.fn(),findFirst=jest.fn().mockResolvedValue({id:'old'});
    const baseline=insertOnlyRedditBaseline({create,upsert,deleteMany,findFirst});
    await expect(baseline.upsert({create:{id:'new'},update:{id:'old'}})).resolves.toEqual({id:'new'});
    expect(upsert).not.toHaveBeenCalled();
    await expect(baseline.deleteMany({where:{id:'old'}})).rejects.toThrow('refuses existing baseline mutation');
    expect(deleteMany).not.toHaveBeenCalled();
    findFirst.mockResolvedValueOnce(null);
    await expect(baseline.deleteMany({where:{id:'absent'}})).resolves.toEqual({count:0});
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
