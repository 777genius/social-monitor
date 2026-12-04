import { searchCompleteHackerNewsWindow } from './hacker-news-historical-search';
import type { AlgoliaSearchResponse } from './hacker-news-algolia-contracts';
const base = new URL('https://example.test/search');
const start = Date.parse('2026-11-29T00:00:00Z') / 1000;
const bounds = (raw: string) => {
  const f = new URL(raw).searchParams.get('numericFilters') ?? '';
  return {
    a: Number(f.match(/created_at_i>(\d+)/u)?.[1]) + 1,
    b: Number(f.match(/created_at_i<(\d+)/u)?.[1])
  };
};
const cast = (value: unknown) => value as AlgoliaSearchResponse;
describe('Hacker News non-exhaustive historical windows', () => {
  it('discards approximate parent hits and validates both disjoint leaves', async () => {
    const visited: string[] = [];
    const hits = await searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), async url => {
      visited.push(url);
      const {
        a,
        b
      } = bounds(url);
      return b - a > 1 ? cast({
        hits: [{
          objectID: '999',
          created_at_i: a
        }],
        nbHits: 2,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: false,
        exhaustive: {
          nbHits: false
        }
      }) : cast({
        hits: [{
          objectID: String(a),
          created_at_i: a
        }],
        nbHits: 1,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: true,
        exhaustive: {
          nbHits: true
        }
      });
    });
    expect(hits.map(x => x.objectID)).toEqual([String(start), String(start + 1)]);
    expect(visited).toHaveLength(3);
  });
  it.each([{}, {
    exhaustiveNbHits: false,
    exhaustive: {
      nbHits: true
    }
  }, {
    exhaustiveNbHits: true,
    exhaustive: {
      nbHits: false
    }
  }])('refuses absent or conflicting flags %o', async flags => {
    const f = jest.fn(async () => cast({
      hits: [],
      nbHits: 0,
      nbPages: 0,
      page: 0,
      ...flags
    }));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f)).rejects.toThrow('unknown Algolia coverage');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it.each([{}, {
    exhaustiveNbHits: false
  }, {
    exhaustiveNbHits: 'bad',
    exhaustive: {
      nbHits: true
    }
  }, {
    exhaustiveNbHits: false,
    exhaustive: {
      nbHits: true
    }
  }, {
    exhaustiveNbHits: true,
    exhaustive: {
      nbHits: false
    }
  }, {
    exhaustive: null
  }])('refuses oversized response with unknown or conflicting flags %o', async flags => {
    const f = jest.fn(async () => cast({
      hits: [],
      nbHits: 1100,
      nbPages: 11,
      page: 0,
      ...flags
    }));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f)).rejects.toThrow('unknown Algolia coverage');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('refuses an explicitly non-exhaustive one-second window', async () => {
    const f = jest.fn(async () => cast({
      hits: [],
      nbHits: 0,
      nbPages: 0,
      page: 0,
      exhaustiveNbHits: false,
      exhaustive: {
        nbHits: false
      }
    }));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1) * 1000), f)).rejects.toThrow('unknown Algolia coverage');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('caps recursive splits without producing partial output', async () => {
    const f = jest.fn(async () => cast({
      hits: [],
      nbHits: 0,
      nbPages: 0,
      page: 0,
      exhaustiveNbHits: false,
      exhaustive: {
        nbHits: false
      }
    }));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1048576) * 1000), f)).rejects.toThrow('unknown Algolia coverage');
    expect(f.mock.calls.length).toBeLessThanOrEqual(17);
  });
  it('rejects the same object across disjoint leaf windows', async () => {
    const f = async (url: string) => {
      const {
        a,
        b
      } = bounds(url);
      return b - a > 1 ? cast({
        hits: [],
        nbHits: 1,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: false,
        exhaustive: {
          nbHits: false
        }
      }) : cast({
        hits: [{
          objectID: '7',
          created_at_i: a
        }],
        nbHits: 1,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: true,
        exhaustive: {
          nbHits: true
        }
      });
    };
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f)).rejects.toThrow('duplicate or unbounded hits');
  });
  it.each(['', ' ', '0', '01', '-1', '+1', '1e3', '1.0', '9007199254740992'])('rejects noncanonical or unsafe object ID %p', async objectID => {
    const f = async () => cast({
      hits: [{
        objectID,
        created_at_i: start
      }],
      nbHits: 1,
      nbPages: 1,
      page: 0,
      exhaustiveNbHits: true
    });
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1) * 1000), f)).rejects.toThrow('duplicate or unbounded hits');
  });
  it('rejects a malformed null hit without returning a partial result', async () => {
    const f = async () => cast({
      hits: [null],
      nbHits: 1,
      nbPages: 1,
      page: 0,
      exhaustiveNbHits: true
    });
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1) * 1000), f)).rejects.toThrow('duplicate or unbounded hits');
  });
  it('splits odd fractional boundaries without gaps and accepts empty leaves', async () => {
    const intervals: Array<[number, number]> = [];
    const f = async (url: string) => {
      const {
        a,
        b
      } = bounds(url);
      intervals.push([a, b]);
      return b - a > 1 ? cast({
        hits: [],
        nbHits: 0,
        nbPages: 0,
        page: 0,
        exhaustiveNbHits: false,
        exhaustive: {
          nbHits: false
        }
      }) : cast({
        hits: [],
        nbHits: 0,
        nbPages: 0,
        page: 0,
        exhaustiveNbHits: true
      });
    };
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000 + 1), new Date((start + 3) * 1000 + 1), f)).resolves.toEqual([]);
    expect(intervals).toEqual([[start + 1, start + 4], [start + 1, start + 2], [start + 2, start + 4], [start + 2, start + 3], [start + 3, start + 4]]);
  });
  it('rejects partial results when second child fails', async () => {
    const f = async (url: string) => {
      const {
        a,
        b
      } = bounds(url);
      if (b - a > 1) return cast({
        hits: [],
        nbHits: 1,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: false,
        exhaustive: {
          nbHits: false
        }
      });
      if (a === start + 1) throw new Error('second child failed');
      return cast({
        hits: [{
          objectID: '1',
          created_at_i: a
        }],
        nbHits: 1,
        nbPages: 1,
        page: 0,
        exhaustiveNbHits: true
      });
    };
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f)).rejects.toThrow('second child failed');
  });
  it.each(['false', 'changed count'])('rejects a later page with %s', async variant => {
    const f = async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return page === 0 ? cast({
        hits: [],
        nbHits: 101,
        nbPages: 2,
        page: 0,
        exhaustiveNbHits: true
      }) : cast({
        hits: [],
        nbHits: variant === 'changed count' ? 102 : 101,
        nbPages: 2,
        page: 1,
        exhaustiveNbHits: variant !== 'false'
      });
    };
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f)).rejects.toThrow('inconsistent Algolia page');
  });
  it('respects an already expired deadline without fetching', async () => {
    const controller = new AbortController();
    controller.abort();
    const f = jest.fn(async () => cast({}));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 2) * 1000), f, controller.signal)).rejects.toThrow('duration budget exhausted');
    expect(f).not.toHaveBeenCalled();
  });
  it('rejects a response returned after the deadline has aborted', async () => {
    const controller = new AbortController();
    const f = jest.fn(async () => {
      controller.abort();
      return cast({
        hits: [],
        nbHits: 0,
        nbPages: 0,
        page: 0,
        exhaustiveNbHits: true
      });
    });
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1) * 1000), f, controller.signal)).rejects.toThrow('duration budget exhausted');
  });
  it.each([[new Date(NaN), new Date((start + 1) * 1000)], [new Date(start * 1000), new Date(NaN)]])('rejects an invalid time window without a request', async (from, to) => {
    const f = jest.fn(async () => cast({}));
    await expect(searchCompleteHackerNewsWindow(base, from, to, f)).rejects.toThrow('invalid time window');
    expect(f).not.toHaveBeenCalled();
  });
  it('counts oversized non-exhaustive splits toward the same limit', async () => {
    const f = jest.fn(async () => cast({
      hits: [],
      nbHits: 1001,
      nbPages: 11,
      page: 0,
      exhaustiveNbHits: false,
      exhaustive: {
        nbHits: false
      }
    }));
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 1048576) * 1000), f)).rejects.toThrow('unknown Algolia coverage');
    expect(f).toHaveBeenCalledTimes(17);
  });
  it('enforces the total request budget without returning partial leaves', async () => {
    const f = jest.fn(async (url: string) => {
      const {
        a,
        b
      } = bounds(url);
      return b - a > 168 ? cast({
        hits: [],
        nbHits: 1001,
        nbPages: 11,
        page: 0,
        exhaustiveNbHits: true
      }) : cast({
        hits: [],
        nbHits: 0,
        nbPages: 0,
        page: 0,
        exhaustiveNbHits: true
      });
    });
    await expect(searchCompleteHackerNewsWindow(base, new Date(start * 1000), new Date((start + 86400) * 1000), f)).rejects.toThrow('request budget exhausted');
    expect(f).toHaveBeenCalledTimes(512);
  });
});
