import { stagedFeedIsolation, stagedSourceIsolation } from './experimental-staged-isolated-clients';

it('refuses source records owned by a different binding before an update', async () => {
  const update = jest.fn();
  const sourceItem = { findMany: jest.fn(async () => [{ id: 'post', sourceBindingId: 'other' }]),
    findFirst: jest.fn(async () => ({ id: 'post', sourceBindingId: 'other' })), update };
  const isolated = stagedSourceIsolation({ sourceItem }, 'expected');
  await expect(isolated.sourceItem.findMany()).rejects.toThrow('another binding');
  await expect(isolated.sourceItem.findFirst()).rejects.toThrow('another binding');
  expect(update).not.toHaveBeenCalled();
});

it('allows own source rows and empty lookup results', async () => {
  const sourceItem = { findMany: jest.fn(async () => [{ sourceBindingId: 'expected' }]),
    findFirst: jest.fn(async () => null) };
  const isolated = stagedSourceIsolation({ sourceItem }, 'expected');
  await expect(isolated.sourceItem.findMany()).resolves.toEqual([{ sourceBindingId: 'expected' }]);
  await expect(isolated.sourceItem.findFirst()).resolves.toBeNull();
});

it('creates on feed dedupe path instead of overwriting an existing source', async () => {
  const create = jest.fn(async () => { throw Object.assign(new Error('unique key'), { code: 'P2002' }); });
  const upsert = jest.fn();
  const feedItem = { upsert, create, findFirst: jest.fn(async () => null) };
  const isolated = stagedFeedIsolation({ feedItem }, 'expected', 'reddit');
  const createData = { id: 'new', sourceBindingId: 'expected' };
  await expect(isolated.feedItem.upsert({ create: createData })).rejects.toMatchObject({ code: 'P2002' });
  expect(create).toHaveBeenCalledWith({ data: createData });
  expect(upsert).not.toHaveBeenCalled();
});

it('refuses a feed row linked to another binding or provider', async () => {
  const findFirst = jest.fn(async () => ({ sourceBindingId: 'other', providerKey: 'reddit' }));
  const isolated = stagedFeedIsolation({ feedItem: { findFirst } }, 'expected', 'reddit');
  await expect(isolated.feedItem.findFirst()).rejects.toThrow('another binding');
  findFirst.mockResolvedValueOnce({ sourceBindingId: 'expected', providerKey: 'rss' });
  await expect(isolated.feedItem.findFirst()).rejects.toThrow('another binding');
  findFirst.mockResolvedValueOnce({ sourceBindingId: 'expected', providerKey: 'reddit' });
  await expect(isolated.feedItem.findFirst()).resolves.toEqual({ sourceBindingId: 'expected', providerKey: 'reddit' });
});

it('keeps adapters on the wrapped transaction instead of opening an unwrapped nested transaction', () => {
  const nested = jest.fn();
  const transaction = { $transaction: nested, sourceItem: {}, feedItem: {} };
  expect(stagedSourceIsolation(transaction, 'expected').$transaction).toBeUndefined();
  expect(stagedFeedIsolation(transaction, 'expected', 'reddit').$transaction).toBeUndefined();
  expect(nested).not.toHaveBeenCalled();
});
