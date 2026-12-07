import { HistoryBudget, historyCaller, isThrottledHistoryResponse } from './angel-history-budget';

/** A fake clock: sleep advances it, so waits are measured, not slept. */
function clock(start = 1_000_000) {
  let t = start;
  const logs: string[] = [];
  const budget = new HistoryBudget({
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    log: (m) => logs.push(m),
    limits: { gapMs: 400, perMinute: 10, perHour: 30, backgroundShare: 0.8, summaryEveryMs: 300_000 },
  });
  return { budget, logs, now: () => t, advance: (ms: number) => (t += ms) };
}

describe('HistoryBudget (one gate per Angel account, 7 Dec)', () => {
  it('spaces calls on one account by the gap, across every caller', async () => {
    const { budget, now } = clock();
    const at: number[] = [];
    for (let i = 0; i < 3; i++) {
      await budget.acquire('A1', { live: false, caller: i % 2 ? 'chart' : 'hub' });
      at.push(now());
    }
    expect(at[1] - at[0]).toBe(400);
    expect(at[2] - at[1]).toBe(400);
  });

  it('two accounts do not wait on each other', async () => {
    const { budget, now } = clock();
    const t0 = now();
    await budget.acquire('A1', { live: false, caller: 'x' });
    await budget.acquire('B2', { live: false, caller: 'x' });
    expect(now()).toBe(t0);
  });

  it('background work stops at its share of the minute; a live call still gets through', async () => {
    const { budget, now } = clock();
    for (let i = 0; i < 8; i++) await budget.acquire('A1', { live: false, caller: 'bg' }); // 80% of 10
    const before = now();
    await budget.acquire('A1', { live: true, caller: 'sentinel' });
    expect(now() - before).toBe(400); // only the gap
    const bgBefore = now();
    await budget.acquire('A1', { live: false, caller: 'bg' });
    // the 9th background call waits until the first call is a minute old
    expect(now()).toBeGreaterThanOrEqual(bgBefore + 1);
    expect(now() - 1_000_000).toBeGreaterThanOrEqual(60_000);
  });

  it('never more than the hourly cap in any hour', async () => {
    const { budget, now } = clock();
    const at: number[] = [];
    for (let i = 0; i < 40; i++) {
      await budget.acquire('A1', { live: true, caller: 'x' });
      at.push(now());
    }
    for (let i = 30; i < at.length; i++) expect(at[i] - at[i - 30]).toBeGreaterThanOrEqual(3_600_000);
    for (let i = 10; i < at.length; i++) expect(at[i] - at[i - 10]).toBeGreaterThanOrEqual(60_000);
  });

  it('counts calls and throttles by caller and logs one summary per window', async () => {
    const { budget, logs, advance } = clock();
    await budget.acquire('A1', { live: false, caller: 'chart.controller' });
    budget.outcome('A1', 'chart.controller', true);
    await budget.acquire('A1', { live: true, caller: 'zone-watch.service' });
    budget.outcome('A1', 'zone-watch.service', false);
    expect(logs).toHaveLength(0);
    advance(300_000);
    await budget.acquire('A1', { live: false, caller: 'hub' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('2 calls');
    expect(logs[0]).toMatch(/chart\.controller 1 \(1 throttled\)/);
    expect(logs[0]).toMatch(/zone-watch\.service 1 \(1 live\)/);
    expect(logs[0]).toMatch(/hour \d+\/30/);
  });
});

describe('historyCaller', () => {
  it('names the first file outside the broker plumbing', () => {
    const stack = [
      'Error',
      '    at historyCaller (/app/dist/modules/market-data/services/angel-history-budget.js:10:5)',
      '    at UserFeedSession.paceHistorical (/app/dist/modules/market-data/services/user-feed-session.js:600:3)',
      '    at fetchChunksResilient (/app/dist/modules/market-data/services/angel-throttle.js:120:9)',
      '    at async UserFeedManager.fetchCandleWindow (/app/dist/modules/market-data/services/user-feed-manager.js:90:1)',
      '    at async ZoneWatchService.backfill (/app/dist/modules/trade-sentinel/zones/zone-watch.service.js:300:7)',
    ].join('\n');
    expect(historyCaller(stack)).toBe('zone-watch.service');
  });
  it('falls back to unknown', () => {
    expect(historyCaller('Error\n    at node:internal/process:1:1')).toBe('unknown');
  });
});

describe('isThrottledHistoryResponse', () => {
  it('data:null (Angel 403 / access rate) is a throttle; an empty array is not', () => {
    expect(isThrottledHistoryResponse({ status: false, data: null })).toBe(true);
    expect(isThrottledHistoryResponse({})).toBe(true);
    expect(isThrottledHistoryResponse(undefined)).toBe(true);
    expect(isThrottledHistoryResponse({ status: true, data: [] })).toBe(false);
  });
});

describe('HistoryBudget shedding and the refusal pause (7 Dec)', () => {
  function shedClock() {
    let t = 1_000_000;
    const budget = new HistoryBudget({
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      log: () => undefined,
      limits: { gapMs: 400, perMinute: 10, perHour: 100, backgroundShare: 0.6, summaryEveryMs: 300_000, maxBackgroundWaitMs: 3_000, refusalPauseMs: 60_000 },
    });
    return { budget, now: () => t, advance: (ms: number) => (t += ms) };
  }

  it('sheds a background call past its share instead of queueing it; a live call still goes', async () => {
    const { budget } = shedClock();
    for (let i = 0; i < 6; i++) expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(true);
    expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(false);
    expect(await budget.acquire('A1', { live: true, caller: 'sentinel' })).toBe(true);
  });

  it('a refusal pauses background calls for a minute, never live ones', async () => {
    const { budget, advance } = shedClock();
    await budget.acquire('A1', { live: false, caller: 'bg' });
    budget.outcome('A1', 'bg', true);
    advance(1_000);
    expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(false);
    expect(await budget.acquire('A1', { live: true, caller: 'level-book' })).toBe(true);
    advance(60_000);
    expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(true);
  });

  it('a shed call books nothing', async () => {
    const { budget, advance } = shedClock();
    budget.outcome('A1', 'x', true); // pause
    for (let i = 0; i < 20; i++) expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(false);
    advance(61_000);
    for (let i = 0; i < 6; i++) expect(await budget.acquire('A1', { live: false, caller: 'bg' })).toBe(true);
  });

  it('the shed answer is a throttle answer', () => {
    const { isThrottledHistoryResponse: t, SHED_HISTORY_RESPONSE: shed } = jest.requireActual('./angel-history-budget');
    expect(t(shed)).toBe(true);
    expect(String(shed.message)).toMatch(/exceed/);
  });
});
