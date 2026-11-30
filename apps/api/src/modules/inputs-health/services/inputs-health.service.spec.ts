import { SENTINEL_CLOCK } from '../../trade-sentinel/overnight/overnight-calendar';
import type { InputsHealthRepository } from '../repositories/inputs-health.repository';
import { inputsHealthEnabled, InputsHealthService, istDay } from './inputs-health.service';

const ist = (s: string) => new Date(`${s}+05:30`);

/**
 * In-memory repository. `claims` stands in for inputs_health_alerts: shared across service instances
 * below to model a process restart (the table survives, the process memory does not).
 */
function fakeRepo(claims = new Set<string>(), o: { goldBars?: Date | null; news?: Date | null } = {}) {
  const fresh = (now: Date) => new Date(now.getTime() - 60_000);
  let now = new Date();
  const repo = {
    claims,
    setNow: (d: Date) => (now = d),
    openUnderlyings: jest.fn(async () => [{ name: 'RELIANCE', exchange: 'NFO', cashRef: null }]),
    nearestFuture: jest.fn(async (name: string, exchange: string) => ({ exchange, token: `${name}-FUT` })),
    activeFutures: jest.fn(async () => [] as Array<{ exchange: string; token: string }>),
    cashLine: jest.fn(async (name: string) => ({ exchange: 'NSE', token: `${name}-EQ` })),
    optionable: jest.fn(async (name: string) => name !== 'CRUDEOILM'),
    lastBarAt: jest.fn(async (refs: Array<{ token: string }>) => (refs.some((r) => r.token.startsWith('GOLD')) ? (o.goldBars ?? null) : fresh(now))),
    lastChainAt: jest.fn(async () => fresh(now)),
    lastNewsAt: jest.fn(async () => (o.news === undefined ? fresh(now) : o.news)),
    engineNews: jest.fn(async () => []),
    claimAlert: jest.fn(async (kind: string, u: string, day: string) => {
      const k = `${kind}|${u}|${day}`;
      if (claims.has(k)) return false;
      claims.add(k);
      return true;
    }),
    releaseAlert: jest.fn(async (kind: string, u: string, day: string) => void claims.delete(`${kind}|${u}|${day}`)),
  };
  return repo as typeof repo & InputsHealthRepository;
}

const make = (repo: InputsHealthRepository) => new InputsHealthService(repo, SENTINEL_CLOCK);
const env = { HUB_LINE_FUTURES: 'NIFTY,GOLD,CRUDEOILM' };

describe('InputsHealthService', () => {
  it('watches the engine universe, the pinned line futures and open positions’ underlyings', async () => {
    const repo = fakeRepo();
    const now = ist('2026-11-04T11:00:00');
    repo.setNow(now);
    const snap = await make(repo).snapshot(now, env, repo);
    const names = snap.underlyings.map((u) => u.name);
    expect(names).toEqual(expect.arrayContaining(['NIFTY', 'BANKNIFTY', 'SENSEX', 'CRUDEOIL', 'GOLD', 'CRUDEOILM', 'RELIANCE']));
    const nifty = snap.underlyings.find((u) => u.name === 'NIFTY')!;
    expect(nifty.why).toEqual(['ENGINE', 'LINE']);
    expect(nifty.barRefs).toEqual(expect.arrayContaining(['NFO:NIFTY-FUT'])); // + the spot line
    expect(nifty.barRefs.length).toBe(2);
    // a stock derivative's bars come from its future and its NSE cash line
    expect(snap.underlyings.find((u) => u.name === 'RELIANCE')!.barRefs).toEqual(['NFO:RELIANCE-FUT', 'NSE:RELIANCE-EQ']);
    expect(snap.underlyings.find((u) => u.name === 'CRUDEOILM')!.optionable).toBe(false);
  });

  it('sends one alert per (problem, underlying, day), and not again after a restart', async () => {
    const claims = new Set<string>();
    const alert = jest.fn(async () => true);
    const t1 = ist('2026-11-04T11:00:00');
    const r1 = fakeRepo(claims, { goldBars: null });
    r1.setNow(t1);
    const first = await make(r1).run(t1, { env, alert, repo: r1 });
    expect(first.problems.map((p) => `${p.kind}:${p.underlying}`)).toEqual(['NO_BARS:GOLD']);
    expect(first.alerted).toBe(1);
    expect(alert).toHaveBeenCalledWith('inputs-health:NO_BARS:GOLD:2026-11-04', expect.stringContaining('GOLD'));

    const t2 = ist('2026-11-04T11:15:00');
    r1.setNow(t2);
    expect((await make(r1).run(t2, { env, alert, repo: r1 })).alerted).toBe(0);

    // "restart": a new service and repository object over the same stored claims
    const r2 = fakeRepo(claims, { goldBars: null });
    const t3 = ist('2026-11-04T11:30:00');
    r2.setNow(t3);
    expect((await make(r2).run(t3, { env, alert, repo: r2 })).alerted).toBe(0);
    expect(alert).toHaveBeenCalledTimes(1);

    // the next trading day alerts again
    const t4 = ist('2026-11-05T11:00:00');
    r2.setNow(t4);
    expect((await make(r2).run(t4, { env, alert, repo: r2 })).alerted).toBe(1);
  });

  it('releases the claim when Telegram does not accept the message, so the next run retries', async () => {
    const repo = fakeRepo(new Set(), { goldBars: null });
    const now = ist('2026-11-04T11:00:00');
    repo.setNow(now);
    const down = jest.fn(async () => false);
    expect((await make(repo).run(now, { env, alert: down, repo })).alerted).toBe(0);
    expect(repo.claims.size).toBe(0);
    const up = jest.fn(async () => true);
    expect((await make(repo).run(now, { env, alert: up, repo })).alerted).toBe(1);
  });

  it('sends nothing and queries nothing outside every session', async () => {
    const repo = fakeRepo(new Set(), { goldBars: null, news: null });
    const alert = jest.fn(async () => true);
    for (const at of [ist('2026-11-04T08:00:00'), ist('2026-11-04T23:50:00'), ist('2026-11-08T12:00:00')]) {
      const r = await make(repo).run(at, { env, alert, repo });
      expect(r.skipped).toBe('closed');
    }
    expect(alert).not.toHaveBeenCalled();
    expect(repo.openUnderlyings).not.toHaveBeenCalled();
  });

  it('INPUTS_HEALTH=off disables it; default on', async () => {
    expect(inputsHealthEnabled({})).toBe(true);
    expect(inputsHealthEnabled({ INPUTS_HEALTH: 'off' })).toBe(false);
    expect(inputsHealthEnabled({ INPUTS_HEALTH: 'false' })).toBe(false);
    const repo = fakeRepo(new Set(), { goldBars: null });
    const alert = jest.fn(async () => true);
    const r = await make(repo).run(ist('2026-11-04T11:00:00'), { env: { ...env, INPUTS_HEALTH: 'off' }, alert, repo });
    expect(r.skipped).toBe('off');
    expect(alert).not.toHaveBeenCalled();
  });

  it('alerts that the check itself is down when a read fails', async () => {
    const repo = fakeRepo();
    repo.lastNewsAt.mockRejectedValueOnce(new Error('relation "news_impacts" does not exist'));
    const alert = jest.fn(async () => true);
    const r = await make(repo).run(ist('2026-11-04T11:00:00'), { env, alert, repo });
    expect(r.failed).toContain('news_impacts');
    expect(alert).toHaveBeenCalledWith('inputs-health:failed', expect.stringContaining('could not run'));
  });

  it('istDay is the IST calendar date', () => {
    expect(istDay(new Date('2026-11-04T19:00:00Z'))).toBe('2026-11-05');
  });
});

/**
 * M0 F6 (prod 2026-11-30): GOLDM [POSITION] raised NO_BARS on 575011 (GOLDM04DEC26FUT, today's near
 * month) while the hub streamed the option's own-month future 578779 (GOLDM05JAN27FUT) for the held
 * GOLDM29DEC26140000CE; and CRUDEOILM [LINE] raised NO_CHAIN although minis trade on the CRUDEOIL chain.
 */
describe('InputsHealthService — MCX futures months and mini chains (M0 F6)', () => {
  const now = ist('2026-11-30T11:00:00'); // Monday, MCX open
  const fresh = new Date(now.getTime() - 60_000);
  const DEC = { exchange: 'MCX', token: '575011', expiry: new Date('2026-12-04T00:00:00Z') };
  const JAN = { exchange: 'MCX', token: '578779', expiry: new Date('2027-01-05T00:00:00Z') };

  function mcxRepo(o: {
    open?: Array<{ name: string; exchange: string; cashRef: null; contractExpiries?: Date[] }>;
    futures?: Array<{ exchange: string; token: string; expiry: Date }>;
    liveTokens?: string[];
    chains?: Record<string, Date | null>;
    optionable?: string[];
  }) {
    const futures = o.futures ?? [DEC, JAN];
    const repo = {
      openUnderlyings: jest.fn(async () => o.open ?? []),
      // earliest active future expiring on/after `onOrAfter` (the hub's getNearestFuture)
      nearestFuture: jest.fn(async (_name: string, _ex: string, onOrAfter: Date) => {
        const f = futures.filter((x) => x.expiry.getTime() >= onOrAfter.getTime()).sort((a, b) => a.expiry.getTime() - b.expiry.getTime())[0];
        return f ? { exchange: f.exchange, token: f.token } : null;
      }),
      activeFutures: jest.fn(async (_name: string, _ex: string, from: Date, before: Date) =>
        futures.filter((x) => x.expiry.getTime() >= from.getTime() && x.expiry.getTime() < before.getTime()).map((x) => ({ exchange: x.exchange, token: x.token })),
      ),
      cashLine: jest.fn(async () => null),
      optionable: jest.fn(async (name: string) => (o.optionable ?? ['GOLDM', 'CRUDEOILM', 'CRUDEOIL', 'GOLD']).includes(name)),
      lastBarAt: jest.fn(async (refs: Array<{ token: string }>) => (refs.some((r) => (o.liveTokens ?? []).includes(r.token)) ? fresh : null)),
      lastChainAt: jest.fn(async (name: string) => (o.chains && name in o.chains ? o.chains[name] : fresh)),
      lastNewsAt: jest.fn(async () => fresh),
      engineNews: jest.fn(async () => []),
      claimAlert: jest.fn(async () => true),
      releaseAlert: jest.fn(async () => undefined),
    };
    return repo as typeof repo & InputsHealthRepository;
  }
  const noLines = { HUB_LINE_FUTURES: '' };
  const problemsFor = async (repo: ReturnType<typeof mcxRepo>, e: Record<string, string> = noLines) => {
    const r = await make(repo).run(now, { env: e, alert: jest.fn(async () => true), repo });
    return r.problems.map((p) => `${p.kind}:${p.underlying}`);
  };

  it('open GOLDM Dec-29 option with bars only on the Jan GOLDM future → no NO_BARS (the hub’s own-month pick)', async () => {
    // even with no "within 2 months" list, the position's own-month future (the hub's nearestFutureFor) is watched
    const repo = mcxRepo({
      open: [{ name: 'GOLDM', exchange: 'MCX', cashRef: null, contractExpiries: [new Date('2026-12-29T00:00:00Z')] }],
      liveTokens: ['578779'],
    });
    repo.activeFutures.mockResolvedValue([]);
    const snap = await make(repo).snapshot(now, noLines, repo);
    expect(snap.underlyings.find((u) => u.name === 'GOLDM')!.barRefs).toEqual(expect.arrayContaining(['MCX:575011', 'MCX:578779']));
    expect(await problemsFor(repo)).not.toContain('NO_BARS:GOLDM');
  });

  it('an MCX line accepts a bar on any active future of the name expiring within 2 months', async () => {
    const far = { exchange: 'MCX', token: '590000', expiry: new Date('2027-03-05T00:00:00Z') };
    const repo = mcxRepo({ futures: [DEC, JAN, far], liveTokens: ['578779'] });
    const snap = await make(repo).snapshot(now, { HUB_LINE_FUTURES: 'GOLDM' }, repo);
    const refs = snap.underlyings.find((u) => u.name === 'GOLDM')!.barRefs;
    expect(refs).toEqual(expect.arrayContaining(['MCX:575011', 'MCX:578779']));
    expect(refs).not.toContain('MCX:590000'); // beyond 2 months: not a stand-in for today's line
    expect(await problemsFor(repo, { HUB_LINE_FUTURES: 'GOLDM' })).not.toContain('NO_BARS:GOLDM');
  });

  it('no bars on any future of the name → NO_BARS still fires', async () => {
    const repo = mcxRepo({
      open: [{ name: 'GOLDM', exchange: 'MCX', cashRef: null, contractExpiries: [new Date('2026-12-29T00:00:00Z')] }],
      liveTokens: [],
    });
    expect(await problemsFor(repo, { HUB_LINE_FUTURES: 'CRUDEOIL' })).toEqual(expect.arrayContaining(['NO_BARS:GOLDM', 'NO_BARS:CRUDEOIL']));
  });

  it('CRUDEOILM line with a fresh CRUDEOIL chain (and no CRUDEOILM chain) → no NO_CHAIN', async () => {
    const repo = mcxRepo({ liveTokens: ['575011'], chains: { CRUDEOILM: null } });
    expect(await problemsFor(repo, { HUB_LINE_FUTURES: 'CRUDEOILM' })).not.toContain('NO_CHAIN:CRUDEOILM');
    expect(repo.lastChainAt).toHaveBeenCalledWith('CRUDEOIL', now);
    expect(repo.lastChainAt).not.toHaveBeenCalledWith('CRUDEOILM', expect.anything());
  });

  it('a stale parent chain still raises NO_CHAIN on the mini, naming the parent', async () => {
    const repo = mcxRepo({ liveTokens: ['575011'], chains: { CRUDEOIL: null } });
    const r = await make(repo).run(now, { env: { HUB_LINE_FUTURES: 'CRUDEOILM' }, alert: jest.fn(async () => true), repo });
    const p = r.problems.find((x) => x.kind === 'NO_CHAIN' && x.underlying === 'CRUDEOILM');
    expect(p).toBeDefined();
    expect(p!.message).toContain('CRUDEOIL chain');
  });
});
