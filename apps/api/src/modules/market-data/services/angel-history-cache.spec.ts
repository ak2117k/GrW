import { angelIstMs, HistoryCache, type CandleParams } from './angel-history-cache';

const P = (fromdate: string, todate: string): CandleParams => ({ exchange: 'NSE', symboltoken: '10940', interval: 'FIFTEEN_MINUTE', fromdate, todate });
const row = (ist: string) => [`${ist.replace(' ', 'T')}:00+05:30`, 1, 2, 0.5, 1.5, 100];

describe('HistoryCache (7 Dec)', () => {
  function make(startIst = '2026-12-07 13:00') {
    let t = angelIstMs(startIst);
    const cache = new HistoryCache({ now: () => t, log: () => undefined });
    return { cache, advance: (ms: number) => (t += ms) };
  }
  const answer = { status: true, message: 'SUCCESS', data: [row('2026-12-07 09:15'), row('2026-12-07 09:30'), row('2026-12-07 12:45')] };

  it('a background repeat within 2 minutes makes no broker call; rows are cut to the asked window', async () => {
    const { cache, advance } = make();
    const send = jest.fn(async () => answer);
    await cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    advance(60_000);
    const r = (await cache.fetch('A1', P('2026-12-07 09:30', '2026-12-07 13:01'), false, send)) as { data: unknown[] };
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.data).toHaveLength(2);
  });

  it('a LIVE request always goes to the broker', async () => {
    const { cache } = make();
    const send = jest.fn(async () => answer);
    await cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    await cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), true, send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('today\'s answer older than 2 minutes is not reused', async () => {
    const { cache, advance } = make();
    const send = jest.fn(async () => answer);
    await cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    advance(2 * 60_000 + 1);
    await cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a past window is reused for 30 minutes', async () => {
    const { cache, advance } = make();
    const send = jest.fn(async () => ({ status: true, data: [row('2026-12-05 09:15')] }));
    await cache.fetch('A1', P('2026-12-05 09:15', '2026-12-05 15:30'), false, send);
    advance(25 * 60_000);
    await cache.fetch('A1', P('2026-12-05 09:15', '2026-12-05 15:30'), false, send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a refusal is never stored; an empty answer is', async () => {
    const { cache } = make();
    const refused = jest.fn(async () => ({ status: 403, message: '' }));
    await cache.fetch('A1', P('2026-12-06 09:15', '2026-12-06 15:30'), false, refused);
    await cache.fetch('A1', P('2026-12-06 09:15', '2026-12-06 15:30'), false, refused);
    expect(refused).toHaveBeenCalledTimes(2);
    const empty = jest.fn(async () => ({ status: true, data: [] }));
    await cache.fetch('A1', P('2026-12-06 09:15', '2026-12-06 15:30'), false, empty);
    await cache.fetch('A1', P('2026-12-06 09:15', '2026-12-06 15:30'), false, empty);
    expect(empty).toHaveBeenCalledTimes(1);
  });

  it('identical requests in flight share one call; other symbols and accounts do not', async () => {
    const { cache } = make();
    let release!: () => void;
    const send = jest.fn(() => new Promise((r) => (release = () => r(answer))));
    const a = cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    const b = cache.fetch('A1', P('2026-12-07 09:15', '2026-12-07 13:00'), false, send);
    release();
    await Promise.all([a, b]);
    expect(send).toHaveBeenCalledTimes(1);
    const other = jest.fn(async () => answer);
    await cache.fetch('B2', P('2026-12-07 09:15', '2026-12-07 13:00'), false, other);
    await cache.fetch('A1', { ...P('2026-12-07 09:15', '2026-12-07 13:00'), symboltoken: '999' }, false, other);
    expect(other).toHaveBeenCalledTimes(2);
  });

  it('a request starting before the stored window goes to the broker', async () => {
    const { cache } = make();
    const send = jest.fn(async () => answer);
    await cache.fetch('A1', P('2026-12-07 09:30', '2026-12-07 13:00'), false, send);
    await cache.fetch('A1', P('2026-12-01 09:15', '2026-12-07 13:00'), false, send);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
