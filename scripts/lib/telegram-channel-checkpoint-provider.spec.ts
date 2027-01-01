import { inspectTelegramCollectionCheckpoint, type TelegramCollectionMetadataDatabase } from './telegram-channel-collection-database';

it('limits Telegram checkpoint inspection to the Telegram provider', async () => {
  const findFirst = jest.fn(async () => null);
  const db = { cursorCheckpoint: { findFirst } } as unknown as TelegramCollectionMetadataDatabase;
  await expect(inspectTelegramCollectionCheckpoint(db, 'synthetic-binding')).resolves.toBeNull();
  expect(findFirst).toHaveBeenCalledWith({ where: expect.objectContaining({
    sourceBindingId: 'synthetic-binding', providerKey: 'telegram',
  }) });
});
