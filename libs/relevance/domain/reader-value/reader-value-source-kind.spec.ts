import type { JsonObject } from '@social-monitor/shared-kernel';
import { classifyReaderValueSourceKind } from './reader-value-source-kind';

describe('reader-value source kind discovery', () => {
  it.each<[string, JsonObject]>([
    ['x-twitter', { kind: 'x_post', contentKind: 'original_post' }],
    ['twitter', { kind: 'twitter_post', contentKind: 'original_post' }],
    ['x-twitter', { kind: 'x_post', contentKind: 'quote' }],
    ['reddit', { kind: 'reddit_post' }],
    ['hn', { kind: 'hacker_news_story' }],
    ['rss', { kind: 'rss_item' }],
    ['github-repo-radar', { kind: 'github_repository_trend' }],
    ['github-trending-page', { kind: 'github_trending_page_repository' }],
  ])('discovers %s without engagement, legacy scores or semantic flags', (provider, metadata) => {
    const expected = classifyReaderValueSourceKind(provider, metadata);
    expect(expected.supported).toBe(true);
    expect(classifyReaderValueSourceKind(provider, {
      ...metadata, likes: null, score: 0, points: 0, qualityScore: 0,
      flags: ['promo_offer', 'needs_link_context'], topQualified: false,
    })).toEqual(expected);
  });

  it('keeps trending assessment separate from social Top eligibility', () => {
    expect(classifyReaderValueSourceKind('github-trending-page', { kind: 'github_trending_page_repository' }))
      .toEqual({ supported: true, kind: 'trending_repository', appendixOnly: true });
  });

  it.each<[string, JsonObject]>([
    ['unknown', { kind: 'rss_item' }], ['rss', {}], ['rss', { kind: 'reddit_post' }],
    ['reddit', { kind: 'reddit_comment' }], ['hn', { kind: 'hacker_news_comment' }],
    ['x', { kind: 'x_post', contentKind: 'reply' }],
    ['x', { kind: 'x_post' }],
    ['x', { kind: 'x_post', contentKind: 'original_post', postType: 'reply' }],
    ['hn', { kind: 'hacker_news_story', contentType: 'comment' }],
    ['github-repo-radar', { kind: 'github_repository_trend', type: 1 }],
  ])('reports unsupported identity/kind for %s without classifying it as noise', (provider, metadata) => {
    expect(classifyReaderValueSourceKind(provider, metadata)).toEqual({ supported: false, reason: 'unsupported_kind' });
  });
  it('keeps quote identity distinct and rejects contradictory reply metadata', () => {
    expect(classifyReaderValueSourceKind('x', { kind: 'x_post', contentKind: 'quote' }))
      .toEqual({ supported: true, kind: 'quote_post', appendixOnly: false });
    expect(classifyReaderValueSourceKind('x', { kind: 'x_post', contentKind: 'quote', postType: 'reply' }))
      .toEqual({ supported: false, reason: 'unsupported_kind' });
  });

  it('recognizes normalized public channel messages without claiming original authorship', () => {
    expect(classifyReaderValueSourceKind('telegram', { channel: 'example_channel', messageId: '42',
      nativeContentComplete: true, nativeContentIncomplete: false, externalLinks: [] }, 'https://t.me/example_channel/42'))
      .toEqual({ supported: true, kind: 'telegram_post', appendixOnly: false, assessmentOnly: true });
  });
  it.each([
    [undefined, true, false], ['https://t.me/other/42', true, false],
    ['https://t.me/example_channel/43', true, false], ['http://t.me/example_channel/42', true, false],
    ['https://t.me/example_channel/42?x=1', true, false], ['https://t.me/example_channel/42', false, true],
    ['https://t.me/example_channel/42', true, true], ['https://t.me/example_channel/42', undefined, false],
  ] as const)('rejects unbound or incomplete Telegram capture %#', (url, complete, incomplete) => {
    expect(classifyReaderValueSourceKind('telegram', { channel: 'example_channel', messageId: '42',
      ...(complete === undefined ? {} : { nativeContentComplete: complete }), nativeContentIncomplete: incomplete }, url))
      .toEqual({ supported: false, reason: 'unsupported_kind' });
  });
  it.each([
    ['joinchat', '42'], ['Example_Channel', '42'], ['bad-channel', '42'], ['example_channel', '0'],
    ['example_channel', '01'], ['example_channel', '9007199254740992'],
  ])('rejects malformed channel/message identity even if URL matches %#', (channel, messageId) => {
    expect(classifyReaderValueSourceKind('telegram', { channel, messageId, nativeContentComplete: true,
      nativeContentIncomplete: false, externalLinks: [] }, `https://t.me/${channel}/${messageId}`))
      .toEqual({ supported: false, reason: 'unsupported_kind' });
  });
  it.each<JsonObject>([
    { channel: 'https://example.test' }, { channel: 'joinchat' }, { channel: 'Example_Channel' },
    { messageId: '0' }, { messageId: '01' }, { messageId: '9007199254740992' },
    { messageId: 42 }, { kind: 'reddit_post' }, { contentKind: 'reply' },
    { contentType: 'comment' }, { type: 'comment' }, { postType: 'reply' },
  ])('rejects each malformed or contradictory Telegram identity %#', patch => {
    const metadata = { channel: 'example_channel', messageId: '42', nativeContentComplete: true,
      nativeContentIncomplete: false, externalLinks: [], ...patch };
    expect(classifyReaderValueSourceKind('telegram', metadata, 'https://t.me/example_channel/42'))
      .toEqual({ supported: false, reason: 'unsupported_kind' });
  });
  it.each(['channel', 'messageId', 'nativeContentComplete', 'nativeContentIncomplete'] as const)(
    'rejects missing normalized field %s', field => {
      const metadata: Record<string, unknown> = { channel: 'example_channel', messageId: '42', nativeContentComplete: true,
        nativeContentIncomplete: false, externalLinks: [] };
      delete metadata[field];
      expect(classifyReaderValueSourceKind('telegram', metadata as JsonObject, 'https://t.me/example_channel/42'))
        .toEqual({ supported: false, reason: 'unsupported_kind' });
    });

});
