import type { JsonObject } from '@social-monitor/shared-kernel';
import { classifyReaderValueSourceKind } from '../../domain/reader-value/reader-value-source-kind';

/** Bind classification facts from the source row to the feed projection. */
export function readerValueClassificationMetadata(provider: string, source: JsonObject,
  projection: JsonObject, canonicalUrl: string, binding: JsonObject): JsonObject {
  if (provider.trim().toLowerCase() !== 'telegram') return source.kind === projection.kind ? projection : {};
  const bindings = [binding.channel, binding.query, binding.url].filter(value => value !== undefined);
  if (bindings.length === 0 || bindings.some(value => telegramChannel(value) !== source.channel)) return {};
  if (!classifyReaderValueSourceKind(provider, source, canonicalUrl).supported ||
      !classifyReaderValueSourceKind(provider, projection, canonicalUrl).supported) return {};
  for (const key of ['channel', 'messageId', 'nativeContentComplete', 'nativeContentIncomplete'] as const) {
    if (source[key] !== projection[key]) return {};
  }
  return projection;
}

/** Match the public Telegram username/URL subset accepted by source binding validation. */
function telegramChannel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined;
  let candidate = value.trim();
  if (/^t\.me\//i.test(candidate)) candidate = `https://${candidate}`;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const url = new URL(candidate);
      if (url.protocol !== 'https:' || url.hostname !== 't.me' || url.port || url.username ||
          url.password || url.search || url.hash) return undefined;
      candidate = /^\/(?:s\/)?([a-zA-Z][a-zA-Z0-9_]{0,31})\/?$/.exec(url.pathname)?.[1] ?? '';
    } catch { return undefined; }
  }
  candidate = candidate.replace(/^@/, '');
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(candidate) ||
      ['s', 'joinchat', 'addstickers', 'share', 'login', 'proxy', 'iv', 'c'].includes(candidate.toLowerCase())) return undefined;
  return candidate.toLowerCase();
}
