import { ChartinkClient, slugFrom } from './chartink.client';

const esc = (x: unknown) => JSON.stringify(x).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/>/g, '&gt;');
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A small Chartink: public and private pages, a login, and answers that can be scripted. */
function site(o: { live?: unknown[]; history?: unknown[]; password?: string; pages?: { slug: string; name: string; atlas_query: string }[][] } = {}) {
  const calls: { path: string; body: string; cookie: string; csrf?: string }[] = [];
  const live = [...(o.live ?? [])];
  const history = [...(o.history ?? [])];
  const fetcher = async (url: unknown, init: RequestInit = {}) => {
    const path = String(url).replace('https://chartink.com', '');
    const h = init.headers as Record<string, string>;
    calls.push({ path, body: String(init.body ?? ''), cookie: h.cookie, csrf: h['x-csrf-token'] });
    const inside = h.cookie.includes('session=in');
    const answer = ({ status = 200, body = '', headers = {} }: Answer) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
    if (path === '/login' && init.method !== 'POST') return answer({ headers: { 'set-cookie': 'XSRF-TOKEN=t%3D; path=/' } });
    if (path === '/login') return JSON.parse(String(init.body)).password === (o.password ?? 'right') ? answer({ body: {}, headers: { 'set-cookie': 'session=in; path=/' } }) : answer({ status: 422, body: { errors: {} } });
    if (path.startsWith('/scan_dashboard')) {
      if (!inside) return answer({ status: 302, headers: { location: '/login' } });
      const pages = o.pages ?? [[]];
      return answer({ body: `<div id="app" data-page="${esc({ props: { paginated_scans: { data: pages[Number(path.split('page=')[1] ?? 1) - 1], last_page: pages.length } } })}"></div>` });
    }
    if (path === '/screener/mine') return answer({ body: `<meta name="csrf-token" content="tok"><x :scan-json="${esc({ name: 'A & B', atlas_query: '( {cash} ( close > 5 ) )' })}"></x>` });
    if (path.startsWith('/screener/') && path !== '/screener/process') return answer({ status: 404 });
    return answer({ body: (path === '/screener/process' ? live : history).shift() });
  };
  const c = new ChartinkClient();
  c.fetcher = fetcher as typeof fetch;
  c.gapMs = 0;
  return { c, calls };
}

it.each([
  ['https://chartink.com/screener/my-scan-1', 'my-scan-1'], ['chartink.com/screener/My-Scan/', 'my-scan'], ['https://www.chartink.com/screener/a?x=1', 'a'],
  ['https://evil.com/screener/a', null], ['https://chartink.com.evil.com/screener/a', null], ['https://chartink.com/screener/../login', null], ['', null],
])('slugFrom(%s) is %s', (link, slug) => expect(slugFrom(link)).toBe(slug));

it('reads the name and rules of a screener', async () => {
  expect(await site().c.screener('mine')).toEqual({ slug: 'mine', name: 'A & B', clause: '( {cash} ( close > 5 ) )' });
  await expect(site().c.screener('gone')).rejects.toMatchObject({ kind: 'NOT_FOUND' });
});

it('asks again when the answer is blank, and sends the page token', async () => {
  const row = { data: [{ nsecode: 'ABC' }, { nsecode: 'ABC' }, { nsecode: '' }] };
  const { c, calls } = site({ live: [{ data: [] }, row] });
  expect(await c.live('mine', 'q')).toEqual(['ABC']);
  expect(calls.filter((x) => x.path === '/screener/process').map((x) => x.csrf)).toEqual(['tok', 'tok']);
  expect(await site({ live: [{ data: [] }, { data: [] }, { data: [] }] }).c.live('mine', 'q')).toEqual([]);
});
it('an error is an error, never "no stocks"', async () => {
  await expect(site({ live: [{ scan_error: 'bad rule' }] }).c.live('mine', 'q')).rejects.toThrow('bad rule');
  await expect(site({ live: ['<html>'] }).c.live('mine', 'q')).rejects.toThrow('page instead of data');
  await expect(site({ history: [{ metaData: [{ tradeTimes: [1, 2] }], aggregatedStockList: [[]] }] }).c.history('mine', 'q')).rejects.toThrow('no history');
});
it('reads the history by Indian date', async () => {
  const t = (d: string) => Date.parse(`${d}T00:00:00+05:30`);
  const answer = { metaData: [{ tradeTimes: [t('2026-12-21'), t('2026-12-22')] }], aggregatedStockList: [['ABC', 'Mid', 'Steel', 'XYZ', 'Small', 'IT'], []] };
  expect(await site({ history: [answer] }).c.history('mine', 'q')).toEqual({ from: '20261221', to: '20261222', signals: [{ day: '20261221', symbol: 'ABC' }, { day: '20261221', symbol: 'XYZ' }] });
});

describe('the linked account', () => {
  const login = { email: 'a@b.c', password: 'right' };
  it('lists every page of screeners', async () => {
    const { c } = site({ pages: [[{ slug: 'one', name: 'One', atlas_query: 'x' }], [{ slug: 'two', name: 'Two', atlas_query: '' }]] });
    c.useLogin((use) => use(login));
    expect(await c.mine()).toEqual([{ slug: 'one', name: 'One', clause: 'x' }, { slug: 'two', name: 'Two', clause: null }]);
  });
  it('tries a refused password once, not on every request, and public screeners still work', async () => {
    const { c, calls } = site();
    c.useLogin((use) => use({ ...login, password: 'wrong' }));
    await expect(c.mine()).rejects.toMatchObject({ kind: 'LOGIN' });
    await expect(c.mine()).rejects.toMatchObject({ kind: 'LOGIN' });
    expect((await c.screener('mine')).name).toBe('A & B');
    expect(calls.filter((x) => x.path === '/login' && x.body)).toHaveLength(1);
  });
  it('checking a new login leaves the running session alone', async () => {
    const { c } = site({ pages: [[]] });
    await expect(c.check(login)).resolves.toBeUndefined();
    await expect(c.check({ ...login, password: 'wrong' })).rejects.toThrow('refused');
    await expect(c.mine()).rejects.toThrow('No Chartink account');
  });
});
