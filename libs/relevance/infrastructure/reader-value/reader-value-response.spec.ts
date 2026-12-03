import { readReaderValueJson, readerValueCost, readerValueTokenCount } from './reader-value-response';

describe('shared reader-value response bounds', () => {
  it('parses a bounded object and rejects non-object JSON', async () => {
    expect(await readReaderValueJson(new Response('{"model":"fixture"}'))).toEqual({
      ok: true, value: { model: 'fixture' },
    });
    expect(await readReaderValueJson(new Response('[]'))).toEqual({ ok: false, code: 'schema_invalid' });
  });
  it('rejects oversized streamed data even when cancellation fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
      cancel() { throw new Error('fixture cancel failure'); },
    });
    expect(await readReaderValueJson(new Response(stream))).toEqual({ ok: false, code: 'response_too_large' });
  });
  it('does not conflate zero and unknown usage', () => {
    expect(readerValueCost(0)).toBe(0);
    expect(readerValueCost(undefined)).toBeNull();
    expect(readerValueCost(-1)).toBeNull();
    expect(readerValueTokenCount(0)).toBe(0);
    expect(readerValueTokenCount(2_147_483_648)).toBeNull();
    expect(readerValueTokenCount(0.5)).toBeNull();
  });
});
