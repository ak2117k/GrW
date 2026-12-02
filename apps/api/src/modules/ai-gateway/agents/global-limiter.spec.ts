import { agentEvents } from './agent-events';
import { AgentBusyError } from './agent-protocol';
import { DEFAULT_EXIT_RESERVE, GlobalLimiter, globalLimiterFrom, isQuotaError, PLAN_LOOK_JOBS } from './global-limiter';

describe('GlobalLimiter', () => {
  afterEach(() => agentEvents.removeAllListeners());

  it('non-trading jobs share total - reserve; the reserve is trading-only', async () => {
    const l = new GlobalLimiter({ total: 4, tradingReserve: 2 });
    const a = await l.acquire('news.ideas', false, 0);
    await l.acquire('assist.advisor', false, 0);
    await expect(l.acquire('news.impact', false, 0)).rejects.toBeInstanceOf(AgentBusyError);
    const t1 = await l.acquire('sentinel.judge', true, 0);
    await l.acquire('sentinel.judge', true, 0);
    await expect(l.acquire('sentinel.judge', true, 0)).rejects.toBeInstanceOf(AgentBusyError);
    t1();
    t1(); // idempotent
    expect(l.stats().inFlight).toBe(3);
    a();
    expect(l.stats()).toMatchObject({ inFlight: 2, inFlightNonTrading: 1 });
  });

  it('trading may use the non-trading share too', async () => {
    const l = new GlobalLimiter({ total: 3, tradingReserve: 1 });
    for (let i = 0; i < 3; i++) await l.acquire('sentinel.judge', true, 0);
    await expect(l.acquire('news.ideas', false, 0)).rejects.toBeInstanceOf(AgentBusyError);
  });

  it('a waiter gets the next freed slot within its deadline, else AgentBusyError', async () => {
    const l = new GlobalLimiter({ total: 2, tradingReserve: 1 });
    const r = await l.acquire('news.ideas', false, 0);
    const waiting = l.acquire('news.impact', false, 1000);
    expect(l.stats().waiting).toBe(1);
    r();
    const r2 = await waiting;
    expect(typeof r2).toBe('function');
    const late = l.acquire('assist.news', false, 20);
    const err = await late.catch((e) => e);
    expect(err).toBeInstanceOf(AgentBusyError);
    expect(err.name).toBe('AgentBusyError');
    expect(l.stats().waiting).toBe(0);
  });

  it('trading waiters are admitted before non-trading ones', async () => {
    const l = new GlobalLimiter({ total: 2, tradingReserve: 0 });
    const r1 = await l.acquire('x', false, 0);
    await l.acquire('y', false, 0);
    const order: string[] = [];
    const nt = l.acquire('news', false, 1000).then((rel) => (order.push('news'), rel));
    const tr = l.acquire('judge', true, 1000).then((rel) => (order.push('judge'), rel));
    r1();
    (await tr)();
    await nt;
    expect(order).toEqual(['judge', 'news']);
  });

  it('a 429 halves the non-trading share for 60 s and emits quota once per squeeze', async () => {
    let t = 0;
    const l = new GlobalLimiter({ total: 16, tradingReserve: 6, now: () => t });
    const quota = jest.fn();
    agentEvents.on('quota', quota);
    expect(l.nonTradingLimit()).toBe(10);
    l.noteQuota('news.ideas');
    l.noteQuota('news.ideas');
    expect(quota).toHaveBeenCalledTimes(1);
    expect(quota).toHaveBeenCalledWith({ job: 'news.ideas' });
    expect(l.nonTradingLimit()).toBe(5);
    for (let i = 0; i < 5; i++) await l.acquire('n', false, 0);
    await expect(l.acquire('n', false, 0)).rejects.toBeInstanceOf(AgentBusyError);
    const tr = await l.acquire('sentinel.judge', true, 0);
    expect(typeof tr).toBe('function');
    t = 60_001;
    expect(l.nonTradingLimit()).toBe(10);
    l.noteQuota('x');
    expect(quota).toHaveBeenCalledTimes(2);
  });

  describe('low tier (signal.read)', () => {
    it('with 10 non-trading slots and 8 reads waiting, signal.vision still gets a slot at once', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6 });
      expect(l.nonTradingLimit()).toBe(10);
      const reads: Promise<unknown>[] = [];
      for (let i = 0; i < 14; i++) reads.push(l.acquire('signal.read', false, 50).catch((e) => e));
      // 6 admitted (10 − 4 headroom), 8 waiting.
      expect(l.stats()).toMatchObject({ inFlightNonTrading: 6, waiting: 8 });
      const vision = await l.acquire('signal.vision', false, 0);
      expect(typeof vision).toBe('function');
      expect(l.stats()).toMatchObject({ inFlightNonTrading: 7, waiting: 8 });
      await Promise.all(reads);
    });

    it('reads never take the last 4 non-trading slots', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6 });
      for (let i = 0; i < 6; i++) await l.acquire('signal.read', false, 0);
      await expect(l.acquire('signal.read', false, 0)).rejects.toBeInstanceOf(AgentBusyError);
      for (let i = 0; i < 4; i++) await l.acquire('signal.parse', false, 0);
      expect(l.stats().inFlightNonTrading).toBe(10);
      // Other jobs holding slots shrink the reads' share too.
      const l2 = new GlobalLimiter({ total: 16, tradingReserve: 6 });
      const held: Array<() => void> = [];
      for (let i = 0; i < 5; i++) held.push(await l2.acquire('signal.parse', false, 0));
      await l2.acquire('signal.read', false, 0);
      await expect(l2.acquire('signal.read', false, 0)).rejects.toBeInstanceOf(AgentBusyError);
      // A waiting read is admitted only once a slot frees above the headroom.
      const waiting = l2.acquire('signal.read', false, 1000);
      expect(l2.stats().waiting).toBe(1);
      held[0]();
      expect(typeof (await waiting)).toBe('function');
      expect(l2.stats().inFlightNonTrading).toBe(6);
    });

    it('a freed slot goes to a waiting normal job before a waiting read', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6 });
      const held: Array<() => void> = [];
      for (let i = 0; i < 10; i++) held.push(await l.acquire('signal.parse', false, 0));
      const order: string[] = [];
      const read = l.acquire('signal.read', false, 1000).then((r) => (order.push('read'), r));
      const vision = l.acquire('signal.vision', false, 1000).then((r) => (order.push('vision'), r));
      held[0]();
      await vision;
      expect(order).toEqual(['vision']);
      for (let i = 1; i < 6; i++) held[i]();
      await read;
      expect(order).toEqual(['vision', 'read']);
    });

    it('under a 429 squeeze reads still leave 4 slots for other jobs', async () => {
      const l = new GlobalLimiter({ total: 24, tradingReserve: 6, now: () => 0 });
      l.noteQuota('signal.parse');
      expect(l.nonTradingLimit()).toBe(9);
      for (let i = 0; i < 5; i++) await l.acquire('signal.read', false, 0);
      const waitingReads: Promise<unknown>[] = [];
      for (let i = 0; i < 8; i++) waitingReads.push(l.acquire('signal.read', false, 50).catch((e) => e));
      expect(l.stats()).toMatchObject({ inFlightNonTrading: 5, waiting: 8 });
      for (let i = 0; i < 4; i++) await l.acquire('signal.vision', false, 0);
      expect(l.stats().inFlightNonTrading).toBe(9);
      const errs = await Promise.all(waitingReads);
      expect(errs.every((e) => e instanceof AgentBusyError)).toBe(true);
    });
  });

  describe('plan looks (trade.plan) never take the exit lane', () => {
    it('total 16, exitReserve 2, 14 in flight -> trade.plan waits; sentinel.judge admitted', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 2 });
      for (let i = 0; i < 14; i++) await l.acquire('sentinel.judge', true, 0);
      expect(l.stats().inFlight).toBe(14);
      const plan = l.acquire('trade.plan', true, 50).catch((e) => e);
      expect(l.stats().waiting).toBe(1);
      const judge = await l.acquire('sentinel.judge', true, 0);
      expect(typeof judge).toBe('function');
      expect(l.stats().inFlight).toBe(15);
      expect(await plan).toBeInstanceOf(AgentBusyError);
    });

    it('a plan look is admitted while inFlight < total - exitReserve, and holds a trading (not non-trading) slot', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 2 });
      for (let i = 0; i < 13; i++) await l.acquire('sentinel.judge', true, 0);
      await l.acquire('trade.plan', true, 0);
      expect(l.stats()).toMatchObject({ inFlight: 14, inFlightNonTrading: 0 });
      await expect(l.acquire('trade.plan', true, 0)).rejects.toBeInstanceOf(AgentBusyError);
    });

    it('waiters trade.plan then sentinel.judge, one slot frees -> sentinel.judge admitted first', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 2 });
      const held: Array<() => void> = [];
      for (let i = 0; i < 16; i++) held.push(await l.acquire('sentinel.judge', true, 0));
      const order: string[] = [];
      const plan = l.acquire('trade.plan', true, 1000).then((r) => (order.push('plan'), r));
      const judge = l.acquire('sentinel.judge', true, 1000).then((r) => (order.push('judge'), r));
      expect(l.stats().waiting).toBe(2);
      held[0]();
      await judge;
      expect(order).toEqual(['judge']);
      expect(l.stats().waiting).toBe(1);
      // 16 in flight again; the plan look needs inFlight < 14.
      held[1]();
      held[2]();
      expect(order).toEqual(['judge']);
      held[3]();
      await plan;
      expect(order).toEqual(['judge', 'plan']);
      expect(l.stats()).toMatchObject({ inFlight: 14, waiting: 0 });
    });

    it('a waiting plan look is drained after trading but before non-trading waiters', async () => {
      const l = new GlobalLimiter({ total: 4, tradingReserve: 1, exitReserve: 0 });
      const held: Array<() => void> = [];
      for (let i = 0; i < 3; i++) held.push(await l.acquire('news.ideas', false, 0));
      await l.acquire('sentinel.judge', true, 0);
      const order: string[] = [];
      const news = l.acquire('news.impact', false, 1000).then((r) => (order.push('news'), r));
      const plan = l.acquire('trade.plan', true, 1000).then((r) => (order.push('plan'), r));
      held[0]();
      await plan;
      expect(order).toEqual(['plan']);
      held[1]();
      await news;
      expect(order).toEqual(['plan', 'news']);
    });

    it('plan looks to their cap + non-trading to its limit still leave a slot for an exit look', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 2 });
      let plans = 0;
      while (plans < 20 && (await l.acquire('trade.plan', true, 0).then(() => true, () => false))) plans++;
      expect(plans).toBe(4); // tradingReserve − exitReserve
      let nonTrading = 0;
      while (nonTrading < 20 && (await l.acquire('news.ideas', false, 0).then(() => true, () => false))) nonTrading++;
      expect(nonTrading).toBe(10);
      expect(typeof (await l.acquire('sentinel.judge', true, 0))).toBe('function');
      expect(typeof (await l.acquire('sentinel.judge', true, 0))).toBe('function');
      expect(l.stats().inFlight).toBe(16);
    });

    it('non-trading first, then plan looks: plan looks still stop short of the exit lane', async () => {
      const l = new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 2 });
      for (let i = 0; i < 10; i++) await l.acquire('news.ideas', false, 0);
      for (let i = 0; i < 4; i++) await l.acquire('trade.plan', true, 0);
      await expect(l.acquire('trade.plan', true, 0)).rejects.toBeInstanceOf(AgentBusyError);
      expect(typeof (await l.acquire('sentinel.judge', true, 0))).toBe('function');
      expect(typeof (await l.acquire('sentinel.judge', true, 0))).toBe('function');
    });

    it('tradingReserve <= exitReserve: the exit reserve wins and plan looks get 0 slots; warned only when AGENTS_EXIT_RESERVE is set', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const l = new GlobalLimiter({ total: 16, tradingReserve: 3, exitReserve: 5 });
        expect(l.exitReserve).toBe(5);
        await expect(l.acquire('trade.plan', true, 0)).rejects.toBeInstanceOf(AgentBusyError);
        expect(typeof (await l.acquire('sentinel.judge', true, 0))).toBe('function');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/AGENTS_EXIT_RESERVE/);
        warn.mockClear();
        new GlobalLimiter({ total: 16, tradingReserve: 6 });
        new GlobalLimiter({ total: 1, tradingReserve: 0 }); // exit reserve not asked for: silent
        globalLimiterFrom({ AGENTS_TRADING_RESERVE: '1' }); // AGENTS_EXIT_RESERVE unset: silent even though plan looks get 0
        expect(warn).not.toHaveBeenCalled();
        globalLimiterFrom({ AGENTS_TRADING_RESERVE: '1', AGENTS_EXIT_RESERVE: '2' });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('AGENTS_EXIT_RESERVE unset -> 2; override honoured; capped at total (never cut below the trading reserve)', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      expect(DEFAULT_EXIT_RESERVE).toBe(2);
      expect(globalLimiterFrom({}).exitReserve).toBe(2);
      expect(globalLimiterFrom({ AGENTS_EXIT_RESERVE: '4' }).exitReserve).toBe(4);
      expect(globalLimiterFrom({ AGENTS_GLOBAL_CONCURRENCY: '3', AGENTS_EXIT_RESERVE: '9' }).exitReserve).toBe(3);
      warn.mockRestore();
      expect(new GlobalLimiter({ total: 16, tradingReserve: 6 }).exitReserve).toBe(2);
      expect(PLAN_LOOK_JOBS.has('trade.plan')).toBe(true);
      expect(PLAN_LOOK_JOBS.has('sentinel.judge')).toBe(false);
    });

    it('without trade.plan calls (TRADE_PLANS unset) the exit reserve changes nothing: same admissions, same stats', async () => {
      const run = async (l: GlobalLimiter) => {
        const log: unknown[] = [];
        const held: Array<() => void> = [];
        const jobs: Array<[string, boolean]> = [
          ['sentinel.judge', true], ['news.ideas', false], ['signal.read', false], ['signal.parse', false],
          ['entry.judge', true], ['desk.manager', true], ['signal.read', false], ['news.claim', false],
        ];
        for (let round = 0; round < 3; round++) {
          for (const [job, trading] of jobs) {
            const r = await l.acquire(job, trading, 0).then((rel) => (held.push(rel), 'ok'), (e) => e.name);
            log.push([job, r, l.stats()]);
          }
        }
        held.splice(0, 5).forEach((r) => r());
        log.push(l.stats());
        return log;
      };
      const base = await run(new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 0 }));
      expect(await run(new GlobalLimiter({ total: 16, tradingReserve: 6 }))).toEqual(base);
      expect(await run(globalLimiterFrom({}))).toEqual(base);
      expect(Object.keys(globalLimiterFrom({}).stats()).sort()).toEqual(['inFlight', 'inFlightNonTrading', 'nonTradingLimit', 'waiting']);
    });

    it('without trade.plan calls, queued waiters drain in the same order with the same stats (drain / queuedAhead unchanged)', async () => {
      const run = async (l: GlobalLimiter) => {
        const log: unknown[] = [];
        const held: Array<() => void> = [];
        for (let i = 0; i < 10; i++) held.push(await l.acquire(i % 2 ? 'signal.parse' : 'news.ideas', false, 0));
        for (let i = 0; i < 6; i++) held.push(await l.acquire('sentinel.judge', true, 0));
        const queued: Array<[string, boolean]> = [
          ['signal.read', false], ['news.impact', false], ['entry.judge', true], ['signal.read', false],
          ['signal.vision', false], ['desk.manager', true], ['news.claim', false], ['sentinel.judge', true],
        ];
        const pending = queued.map(([job, trading], i) =>
          l.acquire(job, trading, 1000).then((rel) => (log.push(['admit', i, job, l.stats()]), held.push(rel))),
        );
        log.push(['queued', l.stats()]);
        // Release one slot at a time (non-trading first, then trading) and record each admission.
        for (let k = 0; k < 16; k++) {
          held.shift()!();
          await Promise.resolve();
          log.push(['after', k, l.stats()]);
        }
        await Promise.all(pending);
        log.push(['end', l.stats()]);
        return log;
      };
      const base = await run(new GlobalLimiter({ total: 16, tradingReserve: 6, exitReserve: 0 }));
      expect(await run(new GlobalLimiter({ total: 16, tradingReserve: 6 }))).toEqual(base);
      expect(await run(globalLimiterFrom({}))).toEqual(base);
      // Sanity: the run really queued and drained everything.
      expect(base.filter((e) => (e as unknown[])[0] === 'admit')).toHaveLength(8);
    });
  });

  it('env defaults 16 / 6, overrides honoured, reserve clamped below total', () => {
    const d = globalLimiterFrom({});
    expect([d.total, d.tradingReserve]).toEqual([16, 6]);
    const o = globalLimiterFrom({ AGENTS_GLOBAL_CONCURRENCY: '8', AGENTS_TRADING_RESERVE: '3' });
    expect([o.total, o.tradingReserve]).toEqual([8, 3]);
    const c = globalLimiterFrom({ AGENTS_GLOBAL_CONCURRENCY: '4', AGENTS_TRADING_RESERVE: '9' });
    expect([c.total, c.tradingReserve]).toEqual([4, 3]);
  });

  it('isQuotaError', () => {
    expect(isQuotaError({ status: 429 })).toBe(true);
    expect(isQuotaError(new (class RateLimitError extends Error {})('x'))).toBe(true);
    expect(isQuotaError(new Error('8: RESOURCE_EXHAUSTED'))).toBe(true);
    expect(isQuotaError(new Error('boom'))).toBe(false);
    expect(isQuotaError({ status: 500 })).toBe(false);
  });
});
