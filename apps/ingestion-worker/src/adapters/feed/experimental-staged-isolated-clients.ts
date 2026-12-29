/**
 * Defense in depth for the experimental projector. The SQL role and row
 * policies must still fence every writer; these wrappers do not confer access.
 */
export function stagedSourceIsolation<T extends { sourceItem: object }>(transaction: T, sourceBindingId: string): T {
  const source = new Proxy(transaction.sourceItem, { get(target, property, receiver) {
    const original = Reflect.get(target, property, receiver);
    if ((property !== 'findMany' && property !== 'findFirst') || typeof original !== 'function') return original;
    return async (...args: unknown[]) => {
      const result: unknown = await Reflect.apply(original, target, args);
      const records: unknown[] = Array.isArray(result) ? result : result === null ? [] : [result];
      for (const record of records) {
        if (record === null || typeof record !== 'object' || Reflect.get(record, 'sourceBindingId') !== sourceBindingId) {
          throw new Error('Staged source identity belongs to another binding');
        }
      }
      return result;
    };
  } });
  return new Proxy(transaction, { get(target, property, receiver) {
    if (property === '$transaction') return undefined;
    return property === 'sourceItem' ? source : Reflect.get(target, property, receiver);
  } });
}

/** Refuse a shared feed identity instead of reassigning it to another source. */
export function stagedFeedIsolation<T extends { feedItem: object }>(transaction: T, sourceBindingId: string, providerKey: string): T {
  const feed = new Proxy(transaction.feedItem, { get(target, property, receiver) {
    if (property === 'upsert') return async (args: { readonly create: unknown }) => {
      const create: unknown = Reflect.get(target, 'create', target);
      if (typeof create !== 'function') throw new Error('Staged feed create unavailable');
      return Reflect.apply(create, target, [{ data: args.create }]);
    };
    const original = Reflect.get(target, property, receiver);
    if (property !== 'findFirst' || typeof original !== 'function') return original;
    return async (...args: unknown[]) => {
      const result: unknown = await Reflect.apply(original, target, args);
      if (result !== null && (typeof result !== 'object' || Reflect.get(result, 'sourceBindingId') !== sourceBindingId ||
          Reflect.get(result, 'providerKey') !== providerKey)) {
        throw new Error('Staged feed identity belongs to another binding');
      }
      return result;
    };
  } });
  return new Proxy(transaction, { get(target, property, receiver) {
    if (property === '$transaction') return undefined;
    return property === 'feedItem' ? feed : Reflect.get(target, property, receiver);
  } });
}
