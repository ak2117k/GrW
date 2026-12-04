import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { Logger } from '@nestjs/common';
import {
  AGENT_RETRY_BASE_MS,
  AGENT_RETRY_MAX_MS,
  JUDGE_CONCURRENCY,
  OI_CAPTURE_INTERVAL_MS,
  RECENT_LOOK_WINDOW,
  SentinelCycleService,
  THESIS_RETRY_COOLDOWN_MS,
  TICK_SOURCE,
  agentBackoffMs,
  previousFactorValues,
  storedFloorArmed,
  suppressRepeatWallShift,
  wallKey,
  withCashUnderlying,
  type TickReading,
} from './sentinel-cycle.service';
import type { RosterEntry } from './roster.service';
import type { StoredThesis } from './context-packet.service';
import { HEARTBEAT_INTERVAL_MS, type TripwireResult } from './tripwire.service';
import { EXIT_CONFIRM_MAX_RELOOKS, EXIT_DISCIPLINE_CONFIG, parseExitDisciplineConfig, type ExitDisciplineConfig } from '../../exit-discipline/config';
import { STORED_TRIGGER_FIXTURE } from './exit-trigger-proposal';
import { TickSensorBook } from './tick-sensor-book';
import { NEWS_EVENTS_CONFIG, parseNewsEventsConfig, type NewsEventsConfig } from '../../news-events/config';
import { MARKET_EVENTS } from '../ports/events.port';
import { NewsWatchBook } from './news-watch-book';
import { REJUDGE_CONFIG, parseRejudgeConfig, type RejudgeConfig } from './rejudge-suppression';
import {
  EXIT_ATTEMPTS,
  FUTILE_REJUDGE_CONFIG,
  parseFutileRejudgeConfig,
  type ExitAttempt,
  type ExitAttemptReader,
  type FutileRejudgeConfig,
} from './futile-rejudge';
import { JUDGE_GATE_CONFIG, parseJudgeGateConfig, type JudgeGateConfig } from './judge-gate';
import { OWNER_ALERTS, type OwnerAlertPort } from '../ports/owner-alerts.port';
import { LADDER_PLANS } from '../ports/ladder-plans.port';
import { MANAGER_TRACKERS } from '../ports/manager-trackers.port';
import { AUTHORITY_STATE, TRADE_ALARMS, TRADE_BRIEFS } from '../../exit-authority/exit-authority.tokens';
import { ALARM_CHART_READER } from './alarm-chart';

const USER = 'u1';

const watched = (id: string, over: Partial<RosterEntry> = {}): RosterEntry => ({
  userId: USER,
  trackerId: id,
  symbol: id.toUpperCase(),
  // NSE keeps the 15:30 session these assertions were written against; an MCX
  // fixture would change what `session.minutesToClose` reports.
  exchange: 'NSE',
  kind: 'POSITION',
  ownership: 'SENTINEL',
  watched: true,
  reason: 'unowned position — sentinel claims it',
  ...over,
});

const tick = (over: Partial<TickReading> = {}): TickReading => ({
  segment: 'EQ_INTRADAY',
  side: 'LONG',
  entryPrice: 100,
  qty: 10,
  ltp: 100,
  underlyingLtp: 100,
  underlyingLtpAt: null,
  underlyingLtpSource: 'market-data (underlying spot — live feed tick)',
  underlyingLtpReason: null,
  structureSymbol: 'T1',
  nearestSupport: null,
  nearestResistance: null,
  structureReason: null,
  structureAt: null,
  structureSource: 'signal-generator.analyze (15m level book)',
  holdingHigh: null,
  holdingLow: null,
  entryTime: new Date('2026-08-14T04:00:00.000Z'),
  expiry: null,
  volumeRatio: null,
  freshNewsCount: null,
  factorValues: {},
  factorsReason: null,
  // No OI fields: the cycle captures walls on its own cadence and owns their
  // provenance, so `TickReading` excludes them.
  ...over,
});

const inferredThesis = (over: Partial<StoredThesis> = {}): StoredThesis => ({
  direction: 'LONG',
  reason: 'bought the retest of the 100 shelf',
  levelPrice: 100,
  targetPrice: 120,
  invalidation: 95,
  source: 'INFERRED',
  ...over,
});

/** The honest-unknown placeholder, exactly as ThesisService writes it. */
const placeholderThesis = (): StoredThesis =>
  inferredThesis({
    reason:
      'thesis could not be inferred — could not reach the Anthropic API. The intent behind ' +
      'this LONG position is UNKNOWN; do not read it as a confirmed setup or judge it against one.',
    levelPrice: null,
    targetPrice: null,
    invalidation: null,
  });

const verdictRow = (over: Record<string, unknown> = {}) => ({
  createdAt: new Date('2026-08-14T05:00:00.000Z'),
  packet: { money: { greenFloorArmed: false }, macro: { realFactors: { available: false } } },
  verdict: 'HOLD',
  reason: 'ok',
  ...over,
});

function makeSvc(
  discipline?: ExitDisciplineConfig,
  news?: { cfg?: NewsEventsConfig; events?: unknown; watch?: NewsWatchBook },
  rejudge?: RejudgeConfig,
  futile?: { cfg?: FutileRejudgeConfig; reader?: ExitAttemptReader },
  gate?: JudgeGateConfig,
  alerts?: OwnerAlertPort,
) {
  const build = jest.fn().mockResolvedValue([]);
  const evaluate = jest.fn().mockReturnValue({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' as const });
  const buildPacket = jest.fn();
  const ensureFor = jest.fn().mockResolvedValue(inferredThesis());
  const judge = jest.fn();
  const record = jest.fn().mockResolvedValue({});
  const recentForTracker = jest.fn().mockResolvedValue([]);
  const captureAndCompare = jest.fn().mockResolvedValue({ now: null, prev: null });
  const tickFor = jest.fn().mockResolvedValue(tick());

  buildPacket.mockImplementation((_entry, t) =>
    Promise.resolve({
      position: {},
      money: {
        netPnl: 42,
        greenFloorPrice: 101.5,
        // Mirrors the real packet: the latch wins over the per-tick reading.
        greenFloorArmed: t.greenFloorArmedLatched,
      },
    }),
  );
  judge.mockResolvedValue({
    verdict: 'HOLD',
    confidence: 'high',
    thesisStatus: 'INTACT',
    recoveryAvailable: true,
    reason: 'ok',
    evidence: ['money.netPnl'],
    invalidationPoint: 'x',
    reviewIn: 300,
  });

  const svc = new SentinelCycleService(
    { build } as never,
    { evaluate } as never,
    { build: buildPacket } as never,
    { ensureFor } as never,
    { judge, promptVersion: 'sentinel-v3' } as never,
    { record, recentForTracker } as never,
    { captureAndCompare } as never,
    { tickFor } as never,
    undefined,
    discipline,
    news?.watch,
    news?.cfg,
    news?.events as never,
    rejudge,
    futile?.cfg,
    futile?.reader,
    gate,
    alerts,
  );

  return {
    svc,
    build,
    evaluate,
    buildPacket,
    ensureFor,
    judge,
    record,
    recentForTracker,
    captureAndCompare,
    tickFor,
  };
}

/** The TripwireInput the cycle handed the sensors on the nth position. */
const tripwireInput = (evaluate: jest.Mock, n = 0) => evaluate.mock.calls[n][0];

describe('SentinelCycleService — roster gating', () => {
  it('never evaluates an unwatched entry, and does no work for it at all', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1', { watched: false, reason: 'over capacity' })]);

    const report = await t.svc.runForUser(USER);

    expect(t.judge).not.toHaveBeenCalled();
    // An unwatched entry must not even cost a tick fetch or an OI snapshot write:
    // the cap exists to bound work, not merely to bound verdicts.
    expect(t.tickFor).not.toHaveBeenCalled();
    expect(t.captureAndCompare).not.toHaveBeenCalled();
    expect(report).toEqual({ evaluated: 0, skipped: 0, failed: 0, unwatched: 1 });
  });

  it('skips a watched entry when no sensor fired and no heartbeat is due', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue({ fires: [], heartbeat: false, shouldEvaluate: false, trigger: null });

    const report = await t.svc.runForUser(USER);

    expect(t.judge).not.toHaveBeenCalled();
    expect(t.ensureFor).not.toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();
    expect(report).toEqual({ evaluated: 0, skipped: 1, failed: 0, unwatched: 0 });
  });

  it('still captures the OI walls on a skipped tick — the series is independent of the verdict', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }));
    t.evaluate.mockReturnValue({ fires: [], heartbeat: false, shouldEvaluate: false, trigger: null });

    await t.svc.runForUser(USER);

    expect(t.captureAndCompare).toHaveBeenCalledTimes(1);
  });

  it('reports an empty roster as an empty cycle rather than throwing', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([]);

    await expect(t.svc.runForUser(USER)).resolves.toEqual({
      evaluated: 0,
      skipped: 0,
      failed: 0,
      unwatched: 0,
    });
    expect(t.tickFor).not.toHaveBeenCalled();
  });

  it('evaluates an OBSERVE_ONLY position, and makes the verdict attributable to it', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([
      watched('t1', { kind: 'HOLDING', ownership: 'OBSERVE_ONLY', reason: 'holding — observed, never closed' }),
    ]);

    const report = await t.svc.runForUser(USER);

    // Deliberate: Stage 0 measures judgement quality, and dropping the verdicts
    // on every holding would measure it on a biased sample.
    expect(report.evaluated).toBe(1);
    expect(t.record).toHaveBeenCalledTimes(1);
    // But it must be separable afterwards — Task 13 scores these apart, and a
    // Stage 1 executor must key off ownership rather than off `watched`.
    expect(t.buildPacket.mock.calls[0][0].ownership).toBe('OBSERVE_ONLY');
  });

  it('reports one bucket per entry — the four counts always account for the whole roster', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([
      watched('t1'),
      watched('t2'),
      watched('t3', { watched: false }),
      watched('t4'),
    ]);
    t.evaluate
      .mockReturnValueOnce({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' as const })
      .mockReturnValueOnce({ fires: [], heartbeat: false, shouldEvaluate: false, trigger: null })
      .mockReturnValueOnce({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' as const });
    t.judge.mockRejectedValueOnce(new Error('agent refused'));

    const report = await t.svc.runForUser(USER);

    expect(report).toEqual({ evaluated: 1, skipped: 1, failed: 1, unwatched: 1 });
    expect(report.evaluated + report.skipped + report.failed + report.unwatched).toBe(4);
  });
});

describe('SentinelCycleService — recording a verdict', () => {
  it('records the verdict, the packet, the prompt version and what woke it', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue({
      fires: [{ name: 'level-break', detail: 'lost 100' }],
      heartbeat: false,
      shouldEvaluate: true,
    });

    const report = await t.svc.runForUser(USER);

    expect(t.record).toHaveBeenCalledTimes(1);
    const recorded = t.record.mock.calls[0][0];
    expect(recorded).toMatchObject({
      userId: USER,
      trackerId: 't1',
      symbol: 'T1',
      verdict: 'HOLD',
      confidence: 'high',
      thesisStatus: 'INTACT',
      recoveryAvailable: true,
      reason: 'ok',
      evidence: ['money.netPnl'],
      invalidationPoint: 'x',
      reviewInSec: 300,
      triggeredBy: ['level-break'],
      netPnl: 42,
      greenFloor: 101.5,
    });
    // Stamped from the agent, never a literal — Task 13 attributes a behaviour
    // change to a prompt change by diffing exactly this field.
    expect(recorded.promptVersion).toBe('sentinel-v3');
    // The packet is stored by reference, as the evidence the agent actually saw.
    expect(recorded.packet).toBe(await t.buildPacket.mock.results[0].value);
    expect(report.evaluated).toBe(1);
  });

  it('names every sensor that fired, not just the first', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue({
      fires: [
        { name: 'level-break', detail: 'a' },
        { name: 'volume-anomaly', detail: 'b' },
      ],
      heartbeat: true,
      shouldEvaluate: true,
    });

    await t.svc.runForUser(USER);

    expect(t.record.mock.calls[0][0].triggeredBy).toEqual(['level-break', 'volume-anomaly']);
  });

  it('attributes a sensorless wake to the heartbeat', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' as const });

    await t.svc.runForUser(USER);

    expect(t.record.mock.calls[0][0].triggeredBy).toEqual(['heartbeat']);
  });

  it('takes the tenant from the roster entry, not from the argument', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1', { userId: 'tenant-from-entry' })]);

    await t.svc.runForUser(USER);

    expect(t.record.mock.calls[0][0].userId).toBe('tenant-from-entry');
  });

  it('passes the last verdict time to the heartbeat clock, and null on first sight', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    expect(t.evaluate.mock.calls[0][1]).toBeNull();
    expect(t.evaluate.mock.calls[0][2]).toBe(now);

    const last = verdictRow();
    t.recentForTracker.mockResolvedValue([last]);
    await t.svc.runForUser(USER, now);
    expect(t.evaluate.mock.calls[1][1]).toBe(last.createdAt);
  });
});

describe('SentinelCycleService — failure isolation', () => {
  it.each([
    ['the tick source', (t: ReturnType<typeof makeSvc>) => t.tickFor],
    ['the agent', (t: ReturnType<typeof makeSvc>) => t.judge],
    ['the packet builder', (t: ReturnType<typeof makeSvc>) => t.buildPacket],
    ['the verdict write', (t: ReturnType<typeof makeSvc>) => t.record],
    ['the OI snapshot', (t: ReturnType<typeof makeSvc>) => t.captureAndCompare],
    ['the thesis service', (t: ReturnType<typeof makeSvc>) => t.ensureFor],
  ])('a failure in %s on one position still evaluates the next', async (_label, pick) => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    t.tickFor.mockResolvedValue(tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }));
    pick(t).mockRejectedValueOnce(new Error('boom'));

    const report = await t.svc.runForUser(USER);

    expect(report.failed).toBe(1);
    expect(report.evaluated).toBe(1);
    // Not merely "counted": the survivor was carried all the way to a written
    // verdict. (Filtered rather than counted, because when the write itself is
    // the injected failure the doomed position also reaches `record` — once.)
    const written = t.record.mock.calls.filter((c) => c[0].trackerId === 't2');
    expect(written).toHaveLength(1);
  });

  it('a roster failure fails the whole run rather than reporting a silent empty cycle', async () => {
    const t = makeSvc();
    t.build.mockRejectedValue(new Error('trade-tracker down'));

    await expect(t.svc.runForUser(USER)).rejects.toThrow('trade-tracker down');
  });
});

describe('SentinelCycleService — shadow mode is structural', () => {
  const FORBIDDEN = /execution|order|broker|angel|smart-?api|trade-engine|auto-trade/i;

  /**
   * How an import specifier is recognised while walking the graph. BOTH quote
   * styles — a single-quote-only pattern is a hole the whole guard falls
   * through. One double-quoted import, which a formatter change or a hand edit
   * produces without comment, is invisible to the walk; the edge it hides is
   * never followed, so the entire subgraph beyond it goes unchecked while the
   * suite stays green. The guard would then report the property rather than
   * enforce it, which is precisely what the transitive walk exists to avoid.
   *
   * Extracted and asserted directly below, because the repo happens to contain
   * no double-quoted imports today — so widening the pattern changes no
   * behaviour that any graph-walking test could observe.
   */
  const IMPORT_SPECIFIER = /from\s+['"]([^'"]+)['"]/g;

  it('recognises an import specifier in either quote style', () => {
    const specs = (src: string) => [...src.matchAll(IMPORT_SPECIFIER)].map((m) => m[1]);
    expect(specs("import { a } from './single';")).toEqual(['./single']);
    expect(specs('import { a } from "./double";')).toEqual(['./double']);
    expect(specs('export type { T } from "../far/away";')).toEqual(['../far/away']);
    // And the two together, in the order they appear.
    expect(specs("import a from './x';\nimport b from \"./y\";")).toEqual(['./x', './y']);
  });
  /**
   * Both anchors, because the cycle is the object under test but the RUNNER is
   * what production actually calls.
   *
   * `SentinelRunnerService` is what the scheduler invokes every 30 seconds; the
   * cycle is reached through it. Walking only the cycle would leave the
   * scheduler's own dependency graph unchecked, so an executor injected there —
   * one hop from every tick — would satisfy this test while defeating it
   * entirely. It costs one array element to keep the property attached to the
   * thing that runs.
   *
   * The replay harness is the third anchor. It has no runtime imports today, so
   * this is free — but it is the module's natural place to grow a CLI or an
   * endpoint (nothing invokes it yet), and by the same argument as above a
   * production entry point outside the walk defeats the walk. Anchoring it now
   * costs nothing and cannot be forgotten later.
   */
  const ENTRIES = [
    join(__dirname, 'sentinel-cycle.service.ts'),
    join(__dirname, 'sentinel-runner.service.ts'),
    join(__dirname, '..', 'replay', 'replay-verdicts.ts'),
    // The overnight review is a second scheduler-driven entry point: it judges
    // every open F&O position twice a day, so it is walked exactly like the runner.
    join(__dirname, 'sentinel-overnight.service.ts'),
    // Part B: hub ticks wake the runner. A production entry point, so it is walked.
    join(__dirname, 'tick-tripwire.service.ts'),
    // Exit discipline: the exit-confirm re-look is reached from the cycle.
    join(__dirname, '..', 'tripwires', 'exit-confirm.ts'),
    // News & events v2: index additions wake the runner. A production entry point, so it is walked.
    join(__dirname, 'news-wake.service.ts'),
    // Paper exit shadow stage 2: a second cycle over paper trades, driven by the paper watch.
    join(__dirname, '..', '..', 'paper-sentinel', 'paper-sentinel.service.ts'),
  ];

  /**
   * Every module reachable from the cycle by following relative imports, with
   * the trail that reached it.
   *
   * TRANSITIVE, not first-hop. The earlier version of this test scanned only
   * `sentinel-cycle.service.ts` and passed while `RosterService` ->
   * `TradeTrackerService` -> `angel-one-adapter.service` (placeOrder,
   * modifyOrder, cancelOrder) was reachable at runtime from any live cycle
   * instance, and while `OiWallSnapshotService` -> `OiWallService` ->
   * `OptionsChainService` -> the market feed reached the same adapter by a
   * second, independent route. A first-hop check cannot see either, which makes
   * it a check that reports the property rather than enforcing it.
   *
   * Type-only imports are followed too, even though they are erased at runtime
   * and cannot make anything reachable. That is deliberate over-strictness: a
   * `import type` is one keyword away from a value import, and the cost of the
   * false positive is a port that was going to be worth extracting anyway.
   */
  function reachable(): Array<{ file: string; trail: string[] }> {
    const seen = new Set<string>();
    const out: Array<{ file: string; trail: string[] }> = [];
    const stack: Array<{ file: string; trail: string[] }> = ENTRIES.map((e) => ({
      file: e,
      trail: [e],
    }));

    const resolve = (from: string, spec: string): string | null => {
      if (!spec.startsWith('.')) return null; // package import; not part of our graph
      const base = join(dirname(from), spec);
      for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) {
        if (existsSync(candidate)) return candidate;
      }
      return null;
    };

    while (stack.length > 0) {
      const node = stack.pop() as { file: string; trail: string[] };
      if (seen.has(node.file)) continue;
      seen.add(node.file);
      out.push(node);
      for (const m of readFileSync(node.file, 'utf8').matchAll(IMPORT_SPECIFIER)) {
        const spec = m[1];
        // The specifier itself is checked even when it does not resolve to a
        // file in this repo, so a package like `smartapi-javascript` is caught.
        if (FORBIDDEN.test(spec)) {
          out.push({ file: spec, trail: [...node.trail, spec] });
          continue;
        }
        const next = resolve(node.file, spec);
        if (next && !seen.has(next)) stack.push({ file: next, trail: [...node.trail, next] });
      }
    }
    return out;
  }

  it('every entry point exists, so the walk cannot start from nothing', () => {
    for (const entry of ENTRIES) expect(existsSync(entry)).toBe(true);
  });

  it('cannot reach anything that places an order, however many hops away', () => {
    const graph = reachable();
    // Guard against the walker silently resolving nothing and passing vacuously.
    expect(graph.length).toBeGreaterThan(10);
    // Both anchors were actually walked. Named LITERALLY rather than iterated
    // over ENTRIES: an assertion driven by the same array it is checking passes
    // happily after someone deletes an entry from it, which is precisely the
    // regression worth catching — the runner is what the scheduler calls, and
    // dropping it from the walk would silently unguard the production entry
    // point while every test stayed green.
    const files = graph.map((n) => n.file);
    expect(files).toContain(join(__dirname, 'sentinel-cycle.service.ts'));
    expect(files).toContain(join(__dirname, 'sentinel-runner.service.ts'));
    expect(files).toContain(join(__dirname, '..', 'replay', 'replay-verdicts.ts'));
    expect(files).toContain(join(__dirname, 'sentinel-overnight.service.ts'));

    const offenders = graph
      .filter((n) => FORBIDDEN.test(n.file))
      .map((n) => n.trail.map((t) => t.replace(/^.*[\\/]src[\\/]/, 'src/')).join('\n    -> '));

    expect(offenders).toEqual([]);
  });

  it('the guard is live — it catches a reintroduced path', () => {
    // The property is only as good as the walker. Prove the walker actually
    // follows edges by running it from a file that IS on such a path: if this
    // returns nothing, the test above is vacuous and would keep passing after
    // someone re-points the roster at TradeTrackerService.
    const withRealPath = join(
      __dirname,
      '..',
      '..',
      'trade-tracker',
      'services',
      'trade-tracker.service.ts',
    );
    expect(existsSync(withRealPath)).toBe(true);
    const specs = [...readFileSync(withRealPath, 'utf8').matchAll(/from\s+'([^']+)'/g)].map(
      (m) => m[1],
    );
    expect(specs.some((s) => FORBIDDEN.test(s))).toBe(true);
  });

  it('exposes no method through which an order could be placed', () => {
    const t = makeSvc();
    const surface = [
      ...Object.getOwnPropertyNames(t.svc),
      ...Object.getOwnPropertyNames(SentinelCycleService.prototype),
    ];
    for (const name of surface) {
      expect(name).not.toMatch(/execute|placeOrder|squareOff|exitPosition|closePosition|submit/i);
    }
  });

  it('injects nothing that could place an order', () => {
    // Read off the constructor's emitted paramtypes rather than a hand-kept list,
    // so ADDING an order-placing collaborator fails this test rather than needing
    // someone to remember to extend it.
    const injected: unknown[] =
      (Reflect as { getMetadata?: (k: string, t: unknown) => unknown[] }).getMetadata?.(
        'design:paramtypes',
        SentinelCycleService,
      ) ?? [];
    // 13: the eighth is the TickSource; the ninth the optional TickSensorBook (Part B,
    // memory only); the tenth the exit-discipline CONFIG (a plain parsed value object);
    // the 11th–13th news & events v2: NewsWatchBook (memory only), its CONFIG (a plain
    // parsed value object) and the MARKET_EVENTS port (a synchronous peek, type-only);
    // the 14th the re-judge suppression CONFIG (a plain parsed value object).
    // The 15th the futile re-judge CONFIG (a plain parsed value object); the 16th the
    // EXIT_ATTEMPTS port (a READ-ONLY ai_exit_executions view, type-only); the 17th the
    // judge-gate CONFIG (a plain parsed value object); the 18th the OWNER_ALERTS port
    // (ports/owner-alerts.port.ts, type-only: a Telegram message, bound in the module).
    // The 19th the LADDER_PLANS port (ports/ladder-plans.port.ts, type-only: a READ-ONLY view of
    // signal_orders and sentinel_verdicts for the target ladder, bound in the module).
    // The 20th the CLOSE_PRODUCTS port (ports/close-products.port.ts, type-only: a synchronous
    // in-memory product cache for the intraday close decision, bound in the module; 2026-11-04).
    // The 21st the MANAGER_TRACKERS port (ports/manager-trackers.port.ts, type-only: a READ-ONLY view of
    // signal_orders.source for the desk manager's hard-loss exemption; 2026-11-26).
    // The 22nd–24th the trade agent exit authority ports (exit-authority.tokens.ts, type-only, 2026-11-27):
    // TRADE_ALARMS (writes a trade_alarms row and wakes the agent — it REPLACES a rule EXIT_NOW, never places
    // an order), AUTHORITY_STATE (one boolean) and TRADE_BRIEFS (a text read). The 25th ALARM_CHART_READER
    // (services/alarm-chart.ts, type-only: a READ-ONLY candles_1m read of the underlying's closed bars).
    // The 26th ZoneWatchService (zones/, 2026-12-04): reads candles and OI, sends the owner a Telegram message.
    expect(injected).toHaveLength(26);
    // `TickSource` is an interface, so paramtypes emits Object for it and Nest
    // cannot resolve it by type. Without an explicit token Task 12 could not
    // register an adapter without editing this file.
    const byToken: Array<{ index: number; param: unknown }> =
      (Reflect as { getMetadata?: (k: string, t: unknown) => unknown }).getMetadata?.(
        'self:paramtypes',
        SentinelCycleService,
      ) as never;
    expect(byToken).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ index: 7, param: TICK_SOURCE }),
        expect.objectContaining({ index: 9, param: EXIT_DISCIPLINE_CONFIG }),
        expect.objectContaining({ index: 11, param: NEWS_EVENTS_CONFIG }),
        expect.objectContaining({ index: 12, param: MARKET_EVENTS }),
        expect.objectContaining({ index: 13, param: REJUDGE_CONFIG }),
        expect.objectContaining({ index: 14, param: FUTILE_REJUDGE_CONFIG }),
        expect.objectContaining({ index: 15, param: EXIT_ATTEMPTS }),
        expect.objectContaining({ index: 16, param: JUDGE_GATE_CONFIG }),
        expect.objectContaining({ index: 17, param: OWNER_ALERTS }),
        expect.objectContaining({ index: 18, param: LADDER_PLANS }),
        expect.objectContaining({ index: 20, param: MANAGER_TRACKERS }),
        expect.objectContaining({ index: 21, param: TRADE_ALARMS }),
        expect.objectContaining({ index: 22, param: AUTHORITY_STATE }),
        expect.objectContaining({ index: 23, param: TRADE_BRIEFS }),
        expect.objectContaining({ index: 24, param: ALARM_CHART_READER }),
      ]),
    );

    for (const dep of injected) {
      if (typeof dep !== 'function') continue; // `TickSource` is an interface: emitted as Object.
      const name = (dep as { name: string }).name;
      expect(name).not.toMatch(/execution|order|broker|trade-?engine|auto-?trade/i);
      for (const method of Object.getOwnPropertyNames((dep as { prototype: object }).prototype)) {
        expect(method).not.toMatch(/^(execute|placeOrder|squareOff|cancelOrder|modifyOrder)$/i);
      }
    }
  });
});

describe('previousFactorValues', () => {
  it('is empty with no previous verdict — nothing can have flipped on first sight', () => {
    expect(previousFactorValues(undefined)).toEqual({});
    expect(previousFactorValues(null)).toEqual({});
  });

  it('is empty when the previous packet stated the factors were unavailable', () => {
    expect(
      previousFactorValues({ packet: { macro: { realFactors: { available: false, reason: 'x' } } } }),
    ).toEqual({});
  });

  it('returns the finite readings the agent last saw', () => {
    expect(
      previousFactorValues({
        packet: { macro: { realFactors: { available: true, value: { mtfTrend: 0.4, iv: -0.2 } } } },
      }),
    ).toEqual({ mtfTrend: 0.4, iv: -0.2 });
  });

  it('drops non-finite and non-numeric readings — a NaN baseline manufactures a flip', () => {
    expect(
      previousFactorValues({
        packet: {
          macro: {
            realFactors: {
              available: true,
              value: { good: 0.5, nan: NaN, inf: Infinity, text: '0.5', nil: null },
            },
          },
        },
      }),
    ).toEqual({ good: 0.5 });
  });

  it.each([
    ['a null packet', { packet: null }],
    ['a string packet', { packet: 'corrupt' }],
    ['a packet with no macro', { packet: {} }],
    ['an array-valued factor block', { packet: { macro: { realFactors: { available: true, value: [1, 2] } } } }],
    ['a null-valued factor block', { packet: { macro: { realFactors: { available: true, value: null } } } }],
  ])('degrades %s to no baseline rather than throwing', (_label, last) => {
    expect(previousFactorValues(last)).toEqual({});
  });

  it('is actually wired: the sensors receive the previous packet as their baseline', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.recentForTracker.mockResolvedValue([
      verdictRow({
        packet: {
          money: { greenFloorArmed: false },
          macro: { realFactors: { available: true, value: { mtfTrend: 0.8 } } },
        },
      }),
    ]);
    t.tickFor.mockResolvedValue(tick({ factorValues: { mtfTrend: -0.8 } }));

    await t.svc.runForUser(USER);

    // The bug this guards: an earlier draft hardcoded `prevFactorValues: {}`, so
    // contextFactorFlip could never fire no matter what the factors did.
    expect(tripwireInput(t.evaluate).prevFactorValues).toEqual({ mtfTrend: 0.8 });
    expect(tripwireInput(t.evaluate).factorValues).toEqual({ mtfTrend: -0.8 });
  });
});

describe('SentinelCycleService — the green-floor latch', () => {
  /** entry 100 x 10 at ltp 120 nets ~₹193, well clear of the ₹150 margin. */
  const ARMED_LTP = 120;

  it('does not claim a floor that has never armed', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ ltp: 100 }));

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(false);
  });

  it('arms on the tick that clears the margin', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ ltp: ARMED_LTP }));

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);
  });

  it('stays armed through a pullback back into the red', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);

    t.tickFor.mockResolvedValue(tick({ ltp: ARMED_LTP }));
    await t.svc.runForUser(USER);

    // The position gives it all back and is now LOSING. The floor must not un-arm.
    t.tickFor.mockResolvedValue(tick({ ltp: 90 }));
    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[1][1].greenFloorArmedLatched).toBe(true);
  });

  it('latches an arming that happened on a tick no verdict was written for', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);

    // Tick 1: armed, but every sensor quiet and the heartbeat not due — no verdict
    // row exists to carry the latch, so only the in-process ratchet can hold it.
    t.evaluate.mockReturnValue({ fires: [], heartbeat: false, shouldEvaluate: false, trigger: null });
    t.tickFor.mockResolvedValue(tick({ ltp: ARMED_LTP }));
    await t.svc.runForUser(USER);
    expect(t.buildPacket).not.toHaveBeenCalled();

    // Tick 2: pulled back below the margin, heartbeat due.
    t.evaluate.mockReturnValue({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' as const });
    t.tickFor.mockResolvedValue(tick({ ltp: 101 }));
    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);
  });

  it('recovers the latch from the last stored packet after a restart', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    // Fresh instance: no in-process state at all. A LOSING position whose floor
    // armed before the restart.
    t.tickFor.mockResolvedValue(tick({ ltp: 90 }));
    t.recentForTracker.mockResolvedValue([
      verdictRow({ packet: { money: { greenFloorArmed: true } } }),
    ]);

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);
  });

  describe('a latch armed against a DIFFERENT entry price is void', () => {
    // Prod 2026-10-13: an overnight option tracked at entry 0 armed a green
    // floor (its whole premium read as profit). Once the tracker's entry is
    // repaired, a latch armed from the bogus basis must not survive.
    it('drops the in-process latch when the entry price changes', async () => {
      const t = makeSvc();
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({ entryPrice: 0, ltp: ARMED_LTP }));
      await t.svc.runForUser(USER);
      expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);

      t.tickFor.mockResolvedValue(tick({ entryPrice: 100, ltp: 101 }));
      await t.svc.runForUser(USER);
      expect(t.buildPacket.mock.calls[1][1].greenFloorArmedLatched).toBe(false);
    });

    it('ignores a stored armed packet written at another entry price', async () => {
      const t = makeSvc();
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({ entryPrice: 100, ltp: 90 }));
      t.recentForTracker.mockResolvedValue([
        verdictRow({ packet: { position: { entryPrice: 0 }, money: { greenFloorArmed: true } } }),
      ]);

      await t.svc.runForUser(USER);

      expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(false);
    });

    it('still honours a stored armed packet at the same entry price', async () => {
      const t = makeSvc();
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({ entryPrice: 100, ltp: 90 }));
      t.recentForTracker.mockResolvedValue([
        verdictRow({ packet: { position: { entryPrice: 100 }, money: { greenFloorArmed: true } } }),
      ]);

      await t.svc.runForUser(USER);

      expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);
    });
  });

  it('does not invent a latch from an unreadable stored packet', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ ltp: 100 }));
    t.recentForTracker.mockResolvedValue([verdictRow({ packet: 'corrupt' })]);

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(false);
  });

  it('does not leak one position’s latch onto another', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    t.tickFor.mockImplementation((id: string) =>
      Promise.resolve(tick({ ltp: id === 't1' ? ARMED_LTP : 100 })),
    );

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].greenFloorArmedLatched).toBe(true);
    expect(t.buildPacket.mock.calls[1][1].greenFloorArmedLatched).toBe(false);
  });

  it('forgets a tracker once it leaves the roster, so a reused id starts clean', async () => {
    const t = makeSvc();
    t.tickFor.mockResolvedValue(tick({ ltp: ARMED_LTP }));
    t.build.mockResolvedValue([watched('t1')]);
    await t.svc.runForUser(USER);

    // Position closed — off the roster entirely.
    t.build.mockResolvedValue([]);
    await t.svc.runForUser(USER);

    // A new position on the same tracker id, unarmed and with no verdict history.
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ ltp: 100 }));
    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[1][1].greenFloorArmedLatched).toBe(false);
  });

  it('keeps another tenant’s state when pruning this one', async () => {
    const t = makeSvc();
    t.tickFor.mockResolvedValue(tick({ ltp: ARMED_LTP }));
    t.build.mockResolvedValue([watched('t9', { userId: 'other' })]);
    await t.svc.runForUser('other');

    // A run for a different tenant must not sweep 'other's tracker out.
    t.build.mockResolvedValue([]);
    await t.svc.runForUser(USER);

    t.build.mockResolvedValue([watched('t9', { userId: 'other' })]);
    t.tickFor.mockResolvedValue(tick({ ltp: 90 }));
    await t.svc.runForUser('other');

    expect(t.buildPacket.mock.calls[1][1].greenFloorArmedLatched).toBe(true);
  });
});

describe('SentinelCycleService — exit discipline: the noise-aware floor', () => {
  const ON = parseExitDisciplineConfig({});
  const noise = (n: number) => ({ contract: { n, method: 'atr14-1m' as const, bars: 20, at: '2026-10-14T11:00:00.000Z' }, underlying1m: null, reason: null });
  /** OPT 521.9 x 100: the fixed ₹150 floor arms near 524; the noise floor (N 4.5) only once the peak is ~6.75 beyond breakeven. */
  const opt = (over: Partial<TickReading> = {}) =>
    tick({ segment: 'OPT', entryPrice: 521.9, qty: 100, ltp: 523, holdingHigh: 539.5, holdingLow: 518, noise: noise(4.5), ...over });

  it('a peak beyond the arm threshold ⇒ the packet gets an armed noise floor and the cadence reads it', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(opt());

    await t.svc.runForUser(USER);

    const packetTick = t.buildPacket.mock.calls[0][1];
    expect(packetTick.noiseFloor).toMatchObject({ basis: 'noise', armed: true });
    expect(packetTick.noiseFloor.level).toBeCloseTo(539.5 - 9, 2);
    // ltp 523 nets < ₹150: the fixed latch is NOT armed, yet the cadence follows the noise floor.
    expect(packetTick.greenFloorArmedLatched).toBe(false);
    expect(t.evaluate.mock.calls[0][3]).toMatchObject({ greenFloorArmed: true, current: { greenFloorArmed: true } });
  });

  it('the fixed latch never arms the noise floor: a ₹150 profit inside one swing stays unarmed', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(opt({ ltp: 535, holdingHigh: 535, noise: noise(10) }));

    await t.svc.runForUser(USER);

    const packetTick = t.buildPacket.mock.calls[0][1];
    expect(packetTick.greenFloorArmedLatched).toBe(true);
    expect(packetTick.noiseFloor).toMatchObject({ basis: 'noise', armed: false });
    expect(t.evaluate.mock.calls[0][3]).toMatchObject({ greenFloorArmed: false, current: { greenFloorArmed: false } });
  });

  it('tighten-only across ticks: a pullback and a wider N later never lower the level', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(opt());
    await t.svc.runForUser(USER);
    const first = t.buildPacket.mock.calls[0][1].noiseFloor.level;

    t.tickFor.mockResolvedValue(opt({ ltp: 531, noise: noise(6) }));
    await t.svc.runForUser(USER);
    expect(t.buildPacket.mock.calls[1][1].noiseFloor).toMatchObject({ armed: true, level: first });
  });

  it('no EXIT_DISCIPLINE_CONFIG (constructor param omitted) ⇒ no noise floor, cadence = the fixed latch, exactly today', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(opt());

    await t.svc.runForUser(USER);

    const packetTick = t.buildPacket.mock.calls[0][1];
    expect(packetTick.noiseFloor ?? null).toBeNull();
    expect(t.evaluate.mock.calls[0][3]).toMatchObject({ greenFloorArmed: false, current: { greenFloorArmed: false } });
  });

  it('EXIT_DISCIPLINE_ENABLED=false ⇒ same as absent', async () => {
    const t = makeSvc(parseExitDisciplineConfig({ EXIT_DISCIPLINE_ENABLED: 'false' }));
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(opt());

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].noiseFloor ?? null).toBeNull();
    expect(t.evaluate.mock.calls[0][3]).toMatchObject({ greenFloorArmed: false });
  });
});

describe('SentinelCycleService — exit discipline: noise giveback and the exit-confirm re-look', () => {
  const ON = parseExitDisciplineConfig({});
  const OFF = parseExitDisciplineConfig({ EXIT_DISCIPLINE_ENABLED: 'false' });
  const NOW = new Date('2026-10-14T11:03:00.000Z');
  const QUIET = { fires: [], heartbeat: false, shouldEvaluate: false, trigger: null };
  const noisy = () =>
    tick({ segment: 'OPT', entryPrice: 521.9, qty: 100, ltp: 528, holdingHigh: 534.6, holdingLow: 518,
      noise: { contract: { n: 4.5, method: 'atr14-1m', bars: 20, at: '2026-10-14T11:02:00.000Z' }, underlying1m: null, reason: null } });
  const exitNowAgo = (sec: number) => verdictRow({ verdict: 'EXIT_NOW', createdAt: new Date(NOW.getTime() - sec * 1000) });

  it('(a) enabled + a contract noise unit ⇒ the sensors get the noise rule inputs', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(noisy());
    await t.svc.runForUser(USER, NOW);
    expect(tripwireInput(t.evaluate).noise).toEqual({ n: 4.5, armN: 1.5, givebackN: 1.5 });
  });

  it('(b) latest live verdict EXIT_NOW 130 s ago and nothing else fires ⇒ judged with an exit-confirm FIRE', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(noisy());
    t.evaluate.mockReturnValue(QUIET);
    t.recentForTracker.mockResolvedValue([exitNowAgo(130), verdictRow({ verdict: 'HOLD', createdAt: new Date(NOW.getTime() - 900_000) })]);

    await t.svc.runForUser(USER, NOW);

    expect(t.recentForTracker).toHaveBeenCalledWith('t1', Math.max(EXIT_CONFIRM_MAX_RELOOKS + 1, RECENT_LOOK_WINDOW), { liveOnly: true });
    expect(t.buildPacket).toHaveBeenCalledTimes(1);
    expect(t.buildPacket.mock.calls[0][3]).toEqual([expect.objectContaining({ name: 'exit-confirm' })]);
    expect(t.judge.mock.calls[0][1]).toBe('FIRE');
  });

  it('(b) too soon after the EXIT_NOW ⇒ no re-look yet', async () => {
    const t = makeSvc(ON);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(noisy());
    t.evaluate.mockReturnValue(QUIET);
    t.recentForTracker.mockResolvedValue([exitNowAgo(60)]);
    await t.svc.runForUser(USER, NOW);
    expect(t.buildPacket).not.toHaveBeenCalled();
  });

  it.each([['absent', undefined], ['EXIT_DISCIPLINE_ENABLED=false', OFF]])('(c) discipline %s ⇒ no noise input, no re-look, the agent-look window read', async (_l, cfg) => {
    const t = makeSvc(cfg);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(noisy());
    t.evaluate.mockReturnValue(QUIET);
    t.recentForTracker.mockResolvedValue([exitNowAgo(130)]);

    await t.svc.runForUser(USER, NOW);

    expect(tripwireInput(t.evaluate).noise ?? null).toBeNull();
    expect(t.recentForTracker).toHaveBeenCalledWith('t1', RECENT_LOOK_WINDOW, { liveOnly: true });
    expect(t.buildPacket).not.toHaveBeenCalled();
  });
});

describe('storedFloorArmed', () => {
  it.each([
    ['no verdict', undefined, false],
    ['an armed packet', { packet: { money: { greenFloorArmed: true } } }, true],
    ['an unarmed packet', { packet: { money: { greenFloorArmed: false } } }, false],
    ['a missing money block', { packet: {} }, false],
    ['a truthy non-boolean', { packet: { money: { greenFloorArmed: 'yes' } } }, false],
    ['a corrupt packet', { packet: 7 }, false],
  ])('reads %s as %s', (_label, last, expected) => {
    expect(storedFloorArmed(last as { packet?: unknown } | undefined)).toBe(expected);
  });

  it.each([
    ['the same entry', { position: { entryPrice: 1.4 }, money: { greenFloorArmed: true } }, true],
    ['a different entry (armed off a zero basis)', { position: { entryPrice: 0 }, money: { greenFloorArmed: true } }, false],
    ['no recorded entry (older packets)', { money: { greenFloorArmed: true } }, true],
  ])('given the current entry price, reads a packet at %s as %s', (_label, packet, expected) => {
    expect(storedFloorArmed({ packet }, 1.4)).toBe(expected);
  });

  it.each([
    ['a noise-basis armed packet (the NOISE floor armed, not the ₹150 latch)', { money: { greenFloorArmed: true, floorBasis: 'noise' } }, false],
    ['a fixed-basis armed packet', { money: { greenFloorArmed: true, floorBasis: 'fixed' } }, true],
  ])('exit discipline: reads %s as %s — the fixed latch never inherits the noise floor’s arming', (_label, packet, expected) => {
    // Otherwise a noise floor armed early (1.5 N < ₹150) and a later N gap would show the
    // FIXED floor armed at breakeven + ₹150 — a price the trade never reached, already breached.
    expect(storedFloorArmed({ packet }, 1.4)).toBe(expected);
  });
});

describe('withCashUnderlying', () => {
  it.each(['EQ_DELIVERY', 'EQ_INTRADAY'] as const)(
    'gives a %s tick an underlying equal to its own ltp',
    (segment) => {
      const out = withCashUnderlying(tick({ segment, ltp: 1450, underlyingLtp: null }));
      expect(out.underlyingLtp).toBe(1450);
    },
  );

  it.each(['OPT', 'FUT'] as const)(
    'leaves a %s tick without an underlying — the premium is not the spot',
    (segment) => {
      const out = withCashUnderlying(tick({ segment, ltp: 120, underlyingLtp: null }));
      expect(out.underlyingLtp).toBeNull();
    },
  );

  it('does not overwrite an underlying the source already resolved', () => {
    const out = withCashUnderlying(tick({ segment: 'EQ_INTRADAY', ltp: 1450, underlyingLtp: 1449 }));
    expect(out.underlyingLtp).toBe(1449);
  });

  it('repairs a NaN underlying, which is not a reading either', () => {
    const out = withCashUnderlying(tick({ segment: 'EQ_INTRADAY', ltp: 1450, underlyingLtp: NaN }));
    expect(out.underlyingLtp).toBe(1450);
  });

  it('is wired: an equity position reaches the sensors with a comparable underlying', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'EQ_INTRADAY', ltp: 1450, underlyingLtp: null, nearestSupport: 1440 }),
    );

    await t.svc.runForUser(USER);

    // Without this, levelBreak is silent on EVERY equity position and it looks
    // exactly like the level was never touched.
    expect(tripwireInput(t.evaluate).underlyingLtp).toBe(1450);
  });

  it('does not repair silently — a tick source that omits it is reported, once', async () => {
    const t = makeSvc();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({ segment: 'EQ_INTRADAY', underlyingLtp: null }));

      await t.svc.runForUser(USER);
      await t.svc.runForUser(USER);

      // A repair that logs nothing lets a broken Task 12 adapter look permanently
      // healthy. Once per tracker, not per tick — the same warn-once discipline
      // OiWallSnapshotService already uses in this module.
      const hits = warn.mock.calls.filter((c) => /underlyingLtp/.test(String(c[0])));
      expect(hits).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('says nothing when the tick source did its job', async () => {
    const t = makeSvc();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({ segment: 'EQ_INTRADAY', ltp: 1450, underlyingLtp: 1450 }));

      await t.svc.runForUser(USER);

      expect(warn.mock.calls.filter((c) => /underlyingLtp/.test(String(c[0])))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('SentinelCycleService — the tripwire input', () => {
  it('delivers every field to the sensors, with nothing dropped or crossed over', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    // Every value distinct, so a field copied from the wrong source is visible
    // rather than accidentally equal to the right one.
    t.tickFor.mockResolvedValue(
      tick({
        segment: 'FUT',
        side: 'SHORT',
        entryPrice: 24011,
        qty: 75,
        ltp: 24022,
        underlyingLtp: 24033,
        holdingHigh: 24044,
        holdingLow: 24055,
        nearestSupport: 24066,
        nearestResistance: 24077,
        volumeRatio: 1.88,
        freshNewsCount: 9,
        factorValues: { mtfTrend: 0.11 },
        expiry: '2026-08-27',
      }),
    );
    t.recentForTracker.mockResolvedValue([
      verdictRow({
        packet: {
          money: { greenFloorArmed: false },
          macro: { realFactors: { available: true, value: { mtfTrend: -0.22 } } },
        },
      }),
    ]);
    const walls = { now: { callWall: 24200, putWall: 23800 }, prev: { callWall: 24500, putWall: 23700 } };
    t.captureAndCompare.mockResolvedValue(walls);

    await t.svc.runForUser(USER);

    // toEqual on the WHOLE object, not toMatchObject: the input is an 18-field
    // hand-copied literal, and dropping any one field makes a sensor go silent in
    // exactly the way `types.ts` says a sensor must go silent when it cannot see
    // — indistinguishable from "nothing happened". An extra field fails too,
    // which is what forces this test to be updated deliberately.
    expect(tripwireInput(t.evaluate)).toEqual({
      trackerId: 't1',
      symbol: 'T1',
      segment: 'FUT',
      side: 'SHORT',
      entryPrice: 24011,
      qty: 75,
      ltp: 24022,
      underlyingLtp: 24033,
      holdingHigh: 24044,
      holdingLow: 24055,
      nearestSupport: 24066,
      nearestResistance: 24077,
      volumeRatio: 1.88,
      oiWallNow: walls.now,
      oiWallPrev: walls.prev,
      freshNewsCount: 9,
      factorValues: { mtfTrend: 0.11 },
      prevFactorValues: { mtfTrend: -0.22 },
    });
  });
});

describe('SentinelCycleService — OI walls', () => {
  it('does not snapshot a symbol with no expiry', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ expiry: null }));

    await t.svc.runForUser(USER);

    expect(t.captureAndCompare).not.toHaveBeenCalled();
    expect(tripwireInput(t.evaluate).oiWallNow).toBeNull();
  });

  it('passes the symbol, the expiry and the UNDERLYING spot — never the premium', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', ltp: 120, underlyingLtp: 24000, expiry: '2026-08-27' }),
    );

    await t.svc.runForUser(USER);

    // Three required arguments. A premium here would keep ITM strikes and write a
    // mis-sided wall that poisons the next comparison.
    expect(t.captureAndCompare).toHaveBeenCalledWith('T1', '2026-08-27', 24000);
  });

  it('passes a null spot through as null rather than substituting the premium', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', ltp: 120, underlyingLtp: null, expiry: '2026-08-27' }),
    );

    await t.svc.runForUser(USER);

    expect(t.captureAndCompare).toHaveBeenCalledWith('T1', '2026-08-27', null);
  });

  it('captures on its own cadence, not on the poll rate', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }),
    );
    const now = new Date('2026-08-14T06:00:00.000Z');

    // A 5-second poll. Capturing on every one of these would pin oiWallPrev to
    // the reading 5s ago — the window would be NARROWER, not wider, and a wall
    // flapping between two adjacent strikes (one Nifty step at 24000 is 0.208%,
    // just over the sensor's 0.2% threshold) would wake the agent continuously.
    for (let i = 0; i < 6; i += 1) {
      await t.svc.runForUser(USER, new Date(now.getTime() + i * 5_000));
    }
    expect(t.captureAndCompare).toHaveBeenCalledTimes(1);

    await t.svc.runForUser(USER, new Date(now.getTime() + OI_CAPTURE_INTERVAL_MS));
    expect(t.captureAndCompare).toHaveBeenCalledTimes(2);
  });

  it('serves the last captured walls between captures — never a hole', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }),
    );
    const walls = { now: { callWall: 24200, putWall: 23800 }, prev: null };
    t.captureAndCompare.mockResolvedValue(walls);
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));

    // A null pair here would make oiWallShift watch the walls blink in and out,
    // and the packet would report "no options chain" for a symbol that has one.
    expect(tripwireInput(t.evaluate, 1).oiWallNow).toBe(walls.now);
    expect(t.buildPacket.mock.calls[1][1].oiWallNow).toBe(walls.now);
  });

  it('captures per position, not per cycle', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }),
    );

    await t.svc.runForUser(USER, new Date('2026-08-14T06:00:00.000Z'));

    expect(t.captureAndCompare).toHaveBeenCalledTimes(2);
  });

  it('feeds the captured walls to both the sensors and the packet', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', underlyingLtp: 24000, expiry: '2026-08-27' }),
    );
    const now = { callWall: 24200, putWall: 23800 };
    const prev = { callWall: 24500, putWall: 23800 };
    t.captureAndCompare.mockResolvedValue({ now, prev });

    await t.svc.runForUser(USER);

    expect(tripwireInput(t.evaluate).oiWallNow).toBe(now);
    expect(tripwireInput(t.evaluate).oiWallPrev).toBe(prev);
    // The packet must see the same walls the sensor fired on, not the tick's stale nulls.
    expect(t.buildPacket.mock.calls[0][1].oiWallNow).toBe(now);
    expect(t.buildPacket.mock.calls[0][1].oiWallPrev).toBe(prev);
  });
});

describe('wallKey / suppressRepeatWallShift', () => {
  const pair = (c: number | null, p: number | null) => ({ callWall: c, putWall: p });
  const decision = (names: string[], heartbeat = false): TripwireResult => ({
    fires: names.map((name) => ({ name, detail: 'd' })),
    heartbeat,
    shouldEvaluate: names.length > 0 || heartbeat,
    // Mirrors the service: a fire outranks the heartbeat, and the trigger is
    // null only when nothing wakes the agent at all.
    trigger: names.length > 0 ? 'FIRE' : heartbeat ? 'HEARTBEAT' : null,
  });

  it('distinguishes a moved wall from an unmoved one', () => {
    const a = wallKey({ now: pair(24200, 23800), prev: pair(24500, 23800) });
    expect(wallKey({ now: pair(24200, 23800), prev: pair(24500, 23800) })).toBe(a);
    expect(wallKey({ now: pair(24300, 23800), prev: pair(24500, 23800) })).not.toBe(a);
    // The PREVIOUS side matters too: same walls now, different transition.
    expect(wallKey({ now: pair(24200, 23800), prev: pair(24100, 23800) })).not.toBe(a);
  });

  it('never produces a key for absent walls, so absence cannot suppress', () => {
    expect(wallKey({ now: null, prev: null })).toBeNull();
    expect(wallKey({ now: null, prev: pair(1, 2) })).toBeNull();
  });

  it('drops a repeated wall-shift fire and re-decides whether to wake', () => {
    const out = suppressRepeatWallShift(decision(['oi-wall-shift']), 'k', 'k');
    expect(out.fires).toEqual([]);
    expect(out.shouldEvaluate).toBe(false);
  });

  it('keeps the fire when the transition is a new one', () => {
    const out = suppressRepeatWallShift(decision(['oi-wall-shift']), 'k2', 'k1');
    expect(out.fires).toHaveLength(1);
    expect(out.shouldEvaluate).toBe(true);
  });

  it('still wakes when another sensor fired alongside it', () => {
    const out = suppressRepeatWallShift(decision(['oi-wall-shift', 'level-break']), 'k', 'k');
    expect(out.fires.map((f) => f.name)).toEqual(['level-break']);
    expect(out.shouldEvaluate).toBe(true);
  });

  it('never suppresses the heartbeat', () => {
    const out = suppressRepeatWallShift(decision(['oi-wall-shift'], true), 'k', 'k');
    expect(out.fires).toEqual([]);
    // The scheduled look exists to catch what the sensors miss; a de-duplication
    // that cancelled it would make a quiet position invisible.
    expect(out.shouldEvaluate).toBe(true);
  });

  it('leaves other sensors alone — they read inputs that move on their own', () => {
    const d = decision(['volume-anomaly']);
    expect(suppressRepeatWallShift(d, 'k', 'k')).toBe(d);
  });
});

describe('SentinelCycleService — a wall shift wakes the agent once, not every tick', () => {
  const optTick = () =>
    tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 });

  function shifting() {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(optTick());
    t.captureAndCompare.mockResolvedValue({
      now: { callWall: 24200, putWall: 23800 },
      prev: { callWall: 24500, putWall: 23800 },
    });
    t.evaluate.mockReturnValue({
      fires: [{ name: 'oi-wall-shift', detail: 'call wall 24500 -> 24200' }],
      heartbeat: false,
      shouldEvaluate: true,
    });
    return t;
  }

  it('does not re-judge the same transition while the pair is being reused', async () => {
    const t = shifting();
    const now = new Date('2026-08-14T06:00:00.000Z');

    // A 5s poll across the 60s reuse window. The sensors are pure and the served
    // pair is identical, so without de-duplication this is ~12 agent calls for
    // one shift — which would eat most of the saving the cadence change bought.
    for (let i = 0; i < 12; i += 1) {
      await t.svc.runForUser(USER, new Date(now.getTime() + i * 5_000));
    }

    expect(t.judge).toHaveBeenCalledTimes(1);
    expect(t.captureAndCompare).toHaveBeenCalledTimes(1);
  });

  it('wakes again as soon as the walls actually move', async () => {
    const t = shifting();
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));
    expect(t.judge).toHaveBeenCalledTimes(1);

    // Next capture window, and the walls have moved again.
    t.captureAndCompare.mockResolvedValue({
      now: { callWall: 24100, putWall: 23800 },
      prev: { callWall: 24200, putWall: 23800 },
    });
    await t.svc.runForUser(USER, new Date(now.getTime() + OI_CAPTURE_INTERVAL_MS));

    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('still lets the heartbeat through on a repeated transition', async () => {
    const t = shifting();
    const now = new Date('2026-08-14T06:00:00.000Z');
    await t.svc.runForUser(USER, now);

    t.evaluate.mockReturnValue({
      fires: [{ name: 'oi-wall-shift', detail: 'same' }],
      heartbeat: true,
      shouldEvaluate: true,
    });
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));

    expect(t.judge).toHaveBeenCalledTimes(2);
    // Attributed to the heartbeat, since the suppressed fire is no longer a cause.
    expect(t.record.mock.calls[1][0].triggeredBy).toEqual(['heartbeat']);
  });

  it('de-duplicates per position', async () => {
    const t = shifting();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));

    expect(t.judge).toHaveBeenCalledTimes(2); // one each on the first run only
  });
});

describe('SentinelCycleService — OI provenance', () => {
  it('stamps the walls with when they were CAPTURED, not when the packet was built', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000 }),
    );
    t.captureAndCompare.mockResolvedValue({ now: { callWall: 24200, putWall: 23800 }, prev: null });
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    expect(t.buildPacket.mock.calls[0][1].oiWallsAt).toBe(now.toISOString());

    // 45s later the pair is being reused. Reporting THIS tick's time would tell
    // the agent a 45-second-old reading is current, on the one block in the
    // packet that is not.
    await t.svc.runForUser(USER, new Date(now.getTime() + 45_000));
    expect(t.buildPacket.mock.calls[1][1].oiWallsAt).toBe(now.toISOString());

    // A fresh capture carries its own time.
    await t.svc.runForUser(USER, new Date(now.getTime() + OI_CAPTURE_INTERVAL_MS));
    expect(t.buildPacket.mock.calls[2][1].oiWallsAt).toBe(
      new Date(now.getTime() + OI_CAPTURE_INTERVAL_MS).toISOString(),
    );
  });

  it('carries no wall time when the symbol has no chain', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ expiry: null }));

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][1].oiWallsAt).toBeNull();
  });
});

describe('SentinelCycleService — thesis', () => {
  it('calls ensureFor with the entry and the tick — the userId argument is gone', async () => {
    const t = makeSvc();
    const entry = watched('t1');
    t.build.mockResolvedValue([entry]);

    await t.svc.runForUser(USER);

    expect(t.ensureFor).toHaveBeenCalledTimes(1);
    expect(t.ensureFor.mock.calls[0]).toHaveLength(2);
    expect(t.ensureFor.mock.calls[0][0]).toBe(entry);
    expect(t.ensureFor.mock.calls[0][1]).toMatchObject({ side: 'LONG', entryPrice: 100, qty: 10 });
  });

  it('hands the thesis to the packet builder, keeping the disagreement flag', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const ensured = { ...inferredThesis(), modelDirectionDisagreed: true as const };
    t.ensureFor.mockResolvedValue(ensured);

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][2]).toBe(ensured);
    expect(t.buildPacket.mock.calls[0][2].modelDirectionDisagreed).toBe(true);
  });

  it('hands the fires to the packet builder as the trigger', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const fires = [{ name: 'news-hit', detail: '3 headlines' }];
    t.evaluate.mockReturnValue({ fires, heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' as const });

    await t.svc.runForUser(USER);

    expect(t.buildPacket.mock.calls[0][3]).toBe(fires);
  });

  it('re-asks on every look while the thesis is real, so a user correction lands at once', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 1000));

    expect(t.ensureFor).toHaveBeenCalledTimes(2);
  });

  it('does not re-infer a placeholder thesis at tick cadence', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.ensureFor.mockResolvedValue(placeholderThesis());
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    // Ten seconds later, and again a minute later. ensureFor re-infers on EVERY
    // call while the stored thesis is the placeholder, with no cooldown of its
    // own — the cadence has to be held here.
    await t.svc.runForUser(USER, new Date(now.getTime() + 10_000));
    await t.svc.runForUser(USER, new Date(now.getTime() + 60_000));

    expect(t.ensureFor).toHaveBeenCalledTimes(1);
    // The held-back look still gets a thesis — a stale placeholder, never nothing.
    expect(t.buildPacket).toHaveBeenCalledTimes(3);
    expect(t.buildPacket.mock.calls[2][2].reason).toMatch(/^thesis could not be inferred/);
  });

  it('tries again once the cooldown has elapsed', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.ensureFor.mockResolvedValue(placeholderThesis());
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + THESIS_RETRY_COOLDOWN_MS));

    expect(t.ensureFor).toHaveBeenCalledTimes(2);
  });

  it('resumes asking as soon as inference succeeds', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const now = new Date('2026-08-14T06:00:00.000Z');

    t.ensureFor.mockResolvedValueOnce(placeholderThesis());
    await t.svc.runForUser(USER, now);

    // Held back...
    await t.svc.runForUser(USER, new Date(now.getTime() + 1000));
    expect(t.ensureFor).toHaveBeenCalledTimes(1);

    // ...until the cooldown lapses and a real thesis comes back, after which
    // there is nothing left to hold back.
    t.ensureFor.mockResolvedValue(inferredThesis());
    await t.svc.runForUser(USER, new Date(now.getTime() + THESIS_RETRY_COOLDOWN_MS));
    await t.svc.runForUser(USER, new Date(now.getTime() + THESIS_RETRY_COOLDOWN_MS + 1000));
    expect(t.ensureFor).toHaveBeenCalledTimes(3);
  });

  // NAME PINS THE ACTUAL PROPERTY: an ALREADY-corrected thesis is never cooled
  // down. That is weaker than "a correction lands at once" — for the case this
  // does NOT cover, see 'does not see a correction made while a placeholder is
  // cooling down' below.
  it('does not cool down a thesis the user has already corrected', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.ensureFor.mockResolvedValue({ ...placeholderThesis(), source: 'USER' });
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 1000));

    expect(t.ensureFor).toHaveBeenCalledTimes(2);
  });

  it('cools down each position independently', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    t.ensureFor.mockResolvedValueOnce(placeholderThesis()).mockResolvedValue(inferredThesis());
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 1000));

    // t1 held back, t2 re-asked: 2 on the first run, 1 on the second.
    expect(t.ensureFor).toHaveBeenCalledTimes(3);
    expect(t.ensureFor.mock.calls[2][0].trackerId).toBe('t2');
  });

  it('is never faster than the heartbeat, whatever the heartbeat becomes', () => {
    // One-sided on purpose. Equality would let someone dropping the heartbeat to
    // one minute drag the retry cooldown down with it and 15x the cost of an
    // outage — a test that enforces the harmful direction of a coupling.
    expect(THESIS_RETRY_COOLDOWN_MS).toBeGreaterThanOrEqual(HEARTBEAT_INTERVAL_MS);
  });

  it('does not see a correction made while a placeholder is cooling down', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.ensureFor.mockResolvedValue(placeholderThesis());
    const now = new Date('2026-08-14T06:00:00.000Z');
    await t.svc.runForUser(USER, now);

    // The user corrects the thesis here. The gate reads the CACHED value, which
    // is still the placeholder, so the row is not re-read and the correction is
    // not seen. This is the documented staleness bound on TrackerState.thesis —
    // pinned so that anyone changing it changes a failing test, not a comment.
    t.ensureFor.mockResolvedValue(inferredThesis({ source: 'USER', reason: 'bought the gap fill' }));
    await t.svc.runForUser(USER, new Date(now.getTime() + 60_000));
    expect(t.buildPacket.mock.calls[1][2].reason).toMatch(/^thesis could not be inferred/);

    // ...and it does land once the bound elapses.
    await t.svc.runForUser(USER, new Date(now.getTime() + THESIS_RETRY_COOLDOWN_MS));
    expect(t.buildPacket.mock.calls[2][2].reason).toBe('bought the gap fill');
  });
});

describe('SentinelCycleService — the agent-failure backoff', () => {
  it('doubles from the base and stops at the cap', () => {
    expect(agentBackoffMs(0)).toBe(0);
    expect(agentBackoffMs(1)).toBe(AGENT_RETRY_BASE_MS);
    expect(agentBackoffMs(2)).toBe(AGENT_RETRY_BASE_MS * 2);
    expect(agentBackoffMs(3)).toBe(AGENT_RETRY_BASE_MS * 4);
    expect(agentBackoffMs(6)).toBe(AGENT_RETRY_MAX_MS);
    // No overflow to Infinity, which would take the position offline for good.
    expect(agentBackoffMs(2000)).toBe(AGENT_RETRY_MAX_MS);
  });

  it('does not re-call the agent on the very next tick after a failure', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.judge.mockRejectedValue(new Error('the model refused this packet'));
    const now = new Date('2026-08-14T06:00:00.000Z');

    // A refusal writes NO verdict row, so lastVerdictAt stays null and the
    // heartbeat is permanently due. Without a backoff this is an unbounded
    // hot loop against the most expensive call in the cycle.
    const first = await t.svc.runForUser(USER, now);
    expect(first.failed).toBe(1);

    const second = await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));

    expect(t.judge).toHaveBeenCalledTimes(1);
    expect(second).toEqual({ evaluated: 0, skipped: 1, failed: 0, unwatched: 0 });
    // The whole expensive tail is suppressed, not just the agent call.
    expect(t.buildPacket).toHaveBeenCalledTimes(1);
    expect(t.ensureFor).toHaveBeenCalledTimes(1);
  });

  it('keeps the sensors, the ratchet and the OI series running while it backs off', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000, ltp: 100 }),
    );
    t.judge.mockRejectedValue(new Error('boom'));
    const now = new Date('2026-08-14T06:00:00.000Z');
    const at = (ms: number) => new Date(now.getTime() + ms);

    // Three failures walk the backoff out to two minutes, which is longer than
    // the OI capture interval — so the window below is genuinely "inside the
    // agent backoff, past the OI cadence", which no single failure can produce.
    await t.svc.runForUser(USER, at(0)); // fail 1 -> retry at 30s. OI captured.
    await t.svc.runForUser(USER, at(30_000)); // fail 2 -> retry at 90s.
    await t.svc.runForUser(USER, at(90_000)); // fail 3 -> retry at 210s. OI captured.
    expect(t.judge).toHaveBeenCalledTimes(3);

    // Deep inside the backoff, and the floor arms here.
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000, ltp: 120 }),
    );
    await t.svc.runForUser(USER, at(150_000));

    expect(t.judge).toHaveBeenCalledTimes(3);
    expect(t.evaluate).toHaveBeenCalledTimes(4);
    expect(t.captureAndCompare).toHaveBeenCalledTimes(3);
    // The three failing runs each built a packet before `judge` threw; the
    // backed-off fourth built none. That is the expensive tail being suppressed.
    expect(t.buildPacket).toHaveBeenCalledTimes(3);

    // And the ratchet kept moving underneath: the floor armed during the outage,
    // so the first packet built after recovery must already show it latched.
    t.judge.mockResolvedValue({
      verdict: 'HOLD',
      confidence: 'high',
      thesisStatus: 'INTACT',
      recoveryAvailable: true,
      reason: 'ok',
      evidence: ['money.netPnl'],
      invalidationPoint: 'x',
      reviewIn: 300,
    });
    t.tickFor.mockResolvedValue(
      tick({ segment: 'OPT', expiry: '2026-08-27', underlyingLtp: 24000, ltp: 90 }),
    );
    await t.svc.runForUser(USER, at(210_000));
    expect(t.buildPacket).toHaveBeenCalledTimes(4);
    expect(t.buildPacket.mock.calls[3][1].greenFloorArmedLatched).toBe(true);
  });

  it('retries once the backoff elapses, and lengthens it on each further failure', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.judge.mockRejectedValue(new Error('boom'));
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS));
    expect(t.judge).toHaveBeenCalledTimes(2);

    // Second failure: the window is now 2x the base, so 1x is too early.
    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS * 2));
    expect(t.judge).toHaveBeenCalledTimes(2);

    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS * 3));
    expect(t.judge).toHaveBeenCalledTimes(3);
  });

  it('clears the backoff as soon as a verdict comes back', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const now = new Date('2026-08-14T06:00:00.000Z');

    t.judge.mockRejectedValueOnce(new Error('boom'));
    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS));
    expect(t.judge).toHaveBeenCalledTimes(2);

    // Recovered — the next tick must not still be serving the old window.
    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS + 1000));
    expect(t.judge).toHaveBeenCalledTimes(3);
  });

  it('counts CONSECUTIVE failures, not cumulative ones', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const now = new Date('2026-08-14T06:00:00.000Z');
    const at = (ms: number) => new Date(now.getTime() + ms);

    t.judge.mockRejectedValueOnce(new Error('boom')); // failure 1
    await t.svc.runForUser(USER, at(0));
    await t.svc.runForUser(USER, at(AGENT_RETRY_BASE_MS)); // recovers
    expect(t.judge).toHaveBeenCalledTimes(2);

    // A later, unrelated failure must start the backoff from the BASE again. If
    // the counter merely accumulated, an occasional bad reply over a long session
    // would eventually silence a perfectly healthy position for 15 minutes at a
    // time. (This is what the success-path reset of `agentFailures` buys, and
    // nothing else in this file observes it.)
    t.judge.mockRejectedValueOnce(new Error('boom')); // failure 2, non-consecutive
    await t.svc.runForUser(USER, at(AGENT_RETRY_BASE_MS * 2));
    await t.svc.runForUser(USER, at(AGENT_RETRY_BASE_MS * 3));

    expect(t.judge).toHaveBeenCalledTimes(4);
  });

  it('announces the backoff once per window, not once per suppressed tick', async () => {
    const t = makeSvc();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      t.build.mockResolvedValue([watched('t1')]);
      t.judge.mockRejectedValue(new Error('boom'));
      const now = new Date('2026-08-14T06:00:00.000Z');

      await t.svc.runForUser(USER, now);
      for (let i = 1; i <= 5; i += 1) {
        await t.svc.runForUser(USER, new Date(now.getTime() + i * 5_000));
      }

      // A line per suppressed tick is ~720/hour/position through an outage, and
      // it buries the one line that says what actually broke.
      const hits = warn.mock.calls.filter((c) => /backing off/.test(String(c[0])));
      expect(hits).toHaveLength(1);
      expect(String(hits[0][0])).toMatch(/1 consecutive; backing off 30s/);
    } finally {
      warn.mockRestore();
    }
  });

  it('backs a position off after a database write failure too', async () => {
    // Reversed deliberately. Once judgements were detached and slots became
    // scarce, a write failure that opened no backoff left the position with no
    // verdict row — so it sorted as "never judged", won a slot every tick and
    // starved every other position. Any failed judgement now backs off.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.record.mockRejectedValueOnce(new Error('connection terminated'));
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));
    expect(t.judge).toHaveBeenCalledTimes(1);

    await t.svc.runForUser(USER, new Date(now.getTime() + AGENT_RETRY_BASE_MS));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('backs off each position independently', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    t.judge.mockRejectedValueOnce(new Error('boom'));
    const now = new Date('2026-08-14T06:00:00.000Z');

    await t.svc.runForUser(USER, now);
    await t.svc.runForUser(USER, new Date(now.getTime() + 5_000));

    // t1 cooling down, t2 unaffected: 2 calls on the first run, 1 on the second.
    expect(t.judge).toHaveBeenCalledTimes(3);
    expect(t.record.mock.calls.every((c) => c[0].trackerId === 't2')).toBe(true);
  });
});

describe('SentinelCycleService — a rejected verdict is never a quiet outage', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs the agent’s REASON at error, not just that something failed', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    // `judge` REJECTS a malformed verdict rather than recording it — a refusal,
    // an unparseable reply, evidence citing a field that is not in the packet.
    // No verdict row is written on any of those paths, so without a loud log a
    // prompt regression looks exactly like the sentinel going quiet: verdicts
    // simply stop appearing and nothing says why.
    t.judge.mockRejectedValue(
      new Error('verdict cited evidence not present in the packet: money.rsi'),
    );

    const report = await t.svc.runForUser(USER);

    expect(report.failed).toBe(1);
    expect(t.record).not.toHaveBeenCalled();
    const logged = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('money.rsi');
    // And which position it was about, or the line cannot be acted on.
    expect(logged).toContain('T1');
  });
});

/**
 * WHICH SYMBOL REACHES THE OI WALL CAPTURE.
 *
 * The fourth and worst of the four sites that passed the broker tradingsymbol
 * into a lookup keyed by the UNDERLYING. `OptionsChainService.getExpiries`
 * matches `optionChainSnapshot.underlying` exactly and
 * `instrument.symbol CONTAINS underlying`, so `NIFTY28AUG2524000CE` matches
 * neither and `walls()` returns `[]`.
 *
 * Worse than the other three because `wallsFor` early-returns without an
 * expiry — so it runs ONLY for derivatives, and the mistake therefore affected
 * 100% of the positions it was ever invoked for rather than a subset. And the
 * empty result is reported with an explicitly ambiguous cause ("cash stock, no
 * chain / fetch failed / service not wired"), so it read as a fact about the
 * instrument rather than as a bug.
 *
 * All four survived earlier review because nothing pinned the ARGUMENT.
 */
describe('SentinelCycleService — the OI capture is keyed by the underlying', () => {
  const OPTION = 'NIFTY28AUG2524000CE';

  const optionEntry = () => watched('t1', { symbol: OPTION });
  const optionTick = (over = {}) =>
    tick({
      segment: 'OPT',
      ltp: 120,
      underlyingLtp: 24000,
      expiry: '2026-08-27',
      structureSymbol: 'NIFTY',
      ...over,
    });

  it('captures under the UNDERLYING, never under the tradingsymbol', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([optionEntry()]);
    t.tickFor.mockResolvedValue(optionTick());

    await t.svc.runForUser(USER);

    expect(t.captureAndCompare).toHaveBeenCalledWith('NIFTY', '2026-08-27', 24000);
    expect(t.captureAndCompare).not.toHaveBeenCalledWith(
      OPTION,
      expect.anything(),
      expect.anything(),
    );
  });

  it('does not capture at all when the underlying is unresolvable', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([optionEntry()]);
    t.tickFor.mockResolvedValue(optionTick({ structureSymbol: null }));

    await t.svc.runForUser(USER);

    // No fallback: the call would miss, and the miss is reported with an
    // ambiguous cause that reads as "this instrument has no chain".
    expect(t.captureAndCompare).not.toHaveBeenCalled();
  });

  it('still evaluates the position with the walls stated as absent', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([optionEntry()]);
    t.tickFor.mockResolvedValue(optionTick({ structureSymbol: null }));

    const report = await t.svc.runForUser(USER);

    // An unavailable OI chain must not cost the position its whole evaluation —
    // the packet reports the walls absent and the agent judges on the rest.
    expect(report.evaluated).toBe(1);
    expect(report.failed).toBe(0);
    const packetTick = t.buildPacket.mock.calls[0][1];
    expect(packetTick.oiWallNow).toBeNull();
    expect(packetTick.oiWallPrev).toBeNull();
    expect(packetTick.oiWallsAt).toBeNull();
  });

  it('still skips the capture entirely for a cash position', async () => {
    // The expiry guard, unchanged: cash has none, so nothing is captured
    // regardless of how good the symbol is.
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1', { symbol: 'SUZLON-EQ' })]);
    t.tickFor.mockResolvedValue(
      tick({ segment: 'EQ_INTRADAY', expiry: null, structureSymbol: 'SUZLON-EQ' }),
    );

    await t.svc.runForUser(USER);

    expect(t.captureAndCompare).not.toHaveBeenCalled();
  });
});

describe('SentinelCycleService — judgements are detached from the per-tick pass', () => {
  const HOLD = {
    verdict: 'HOLD',
    confidence: 'high',
    thesisStatus: 'INTACT',
    recoveryAvailable: true,
    reason: 'ok',
    evidence: ['money.netPnl'],
    invalidationPoint: 'x',
    reviewIn: 300,
  };

  /** A judge call held open until the test releases it — a `claude` CLI run taking minutes. */
  function held() {
    let resolve!: (v: typeof HOLD) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<typeof HOLD>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const T0 = new Date('2026-10-09T16:24:30.000Z'); // 21:54:30 IST
  const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

  afterEach(() => jest.restoreAllMocks());

  it('a slow judge on one position does not stop the next tick’s sensor pass for the others', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2')]);
    const slow = held();
    // t1's judge hangs; t2's returns at once.
    t.judge.mockImplementation((packet: { _id?: string }) =>
      packet?._id === 't1' ? slow.promise : Promise.resolve(HOLD),
    );
    t.buildPacket.mockImplementation((entry: RosterEntry, tk: { greenFloorArmedLatched: boolean }) =>
      Promise.resolve({ _id: entry.trackerId, position: {}, money: { netPnl: 1, greenFloorPrice: 1, greenFloorArmed: tk.greenFloorArmedLatched } }),
    );

    const first = await t.svc.startForUser(USER, at(0));
    // The sensor pass is done although t1's judgement is still running.
    expect(first.pending).toBe(2);
    expect(t.tickFor).toHaveBeenCalledTimes(2);

    // Twelve more ticks while t1's judge is still out: every one of them reads
    // both positions and runs the sensors — the 2026-10-09 cycle did none.
    for (let i = 1; i <= 12; i += 1) {
      const pass = await t.svc.startForUser(USER, at(30 * i));
      await pass.settled.catch(() => undefined);
    }
    expect(t.tickFor).toHaveBeenCalledTimes(26);
    expect(t.evaluate).toHaveBeenCalledTimes(26);
    // t2 kept being judged; t1 was never asked twice.
    const judgedIds = t.judge.mock.calls.map((c) => (c[0] as { _id: string })._id);
    expect(judgedIds.filter((id) => id === 't1')).toHaveLength(1);
    expect(judgedIds.filter((id) => id === 't2').length).toBeGreaterThan(1);

    // The slow verdict is recorded when it arrives, and counted in its own pass.
    slow.resolve(HOLD);
    await expect(first.settled).resolves.toEqual({ evaluated: 2, skipped: 0, failed: 0, unwatched: 0 });
    expect(t.record.mock.calls.filter((c) => c[0].trackerId === 't1')).toHaveLength(1);
  });

  it('never has more than one judge in flight for a position, and asks again once it lands', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);

    const first = await t.svc.startForUser(USER, at(0));
    const second = await t.svc.startForUser(USER, at(30));
    const third = await t.svc.startForUser(USER, at(60));

    expect(t.judge).toHaveBeenCalledTimes(1);
    expect(t.buildPacket).toHaveBeenCalledTimes(1);
    expect(second.report).toEqual({ evaluated: 0, skipped: 1, failed: 0, unwatched: 0 });
    expect(third.pending).toBe(0);

    slow.resolve(HOLD);
    await first.settled;
    expect(t.record).toHaveBeenCalledTimes(1);

    await t.svc.runForUser(USER, at(90));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('caps judgements in flight across positions at JUDGE_CONCURRENCY, skipping (not queueing) the rest', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2'), watched('t3')]);
    const holds = [held(), held()];
    t.judge.mockReturnValueOnce(holds[0].promise).mockReturnValueOnce(holds[1].promise);

    const pass = await t.svc.startForUser(USER, at(0));

    expect(JUDGE_CONCURRENCY).toBe(2);
    expect(pass.pending).toBe(2);
    // Dispatched jobs reach `judge` after their thesis read; let them get there.
    await new Promise((r) => setImmediate(r));
    expect(t.judge).toHaveBeenCalledTimes(2);
    expect(pass.report.skipped).toBe(1);
    // The skipped position still had its tick and sensors.
    expect(t.tickFor).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/cap 2/);

    holds.forEach((h) => h.resolve(HOLD));
    await pass.settled;
    // A freed slot lets the skipped position be judged on the next tick.
    await t.svc.runForUser(USER, at(30));
    expect(t.judge.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('a detached judge failure still opens the backoff from the dispatching tick, and counts as failed', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);

    const pass = await t.svc.startForUser(USER, at(0));
    slow.reject(new Error('claude CLI timed out'));
    await expect(pass.settled).resolves.toEqual({ evaluated: 0, skipped: 0, failed: 1, unwatched: 0 });
    expect(t.record).not.toHaveBeenCalled();

    // Inside the 30s window opened at the DISPATCH tick: gated.
    await t.svc.runForUser(USER, at(29));
    expect(t.judge).toHaveBeenCalledTimes(1);
    // At the window's end: asked again.
    await t.svc.runForUser(USER, new Date(at(0).getTime() + AGENT_RETRY_BASE_MS));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('the sensor pass keeps the green-floor latch moving while a judgement is out', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);
    t.tickFor.mockResolvedValueOnce(tick({ ltp: 100 })).mockResolvedValue(tick({ ltp: 200 }));

    const first = await t.svc.startForUser(USER, at(0));
    await t.svc.startForUser(USER, at(30));

    // The second tick's sensors were handed the LATCHED floor (armed by ltp 200).
    const lastCall = t.evaluate.mock.calls[t.evaluate.mock.calls.length - 1];
    expect(lastCall[3].greenFloorArmed).toBe(true);

    slow.resolve(HOLD);
    await first.settled;
  });
});

describe('SentinelCycleService — fix round: failure-time backoff, fair slots, carried fires', () => {
  const HOLD = {
    verdict: 'HOLD',
    confidence: 'high',
    thesisStatus: 'INTACT',
    recoveryAvailable: true,
    reason: 'ok',
    evidence: ['money.netPnl'],
    invalidationPoint: 'x',
    reviewIn: 300,
  };
  function held() {
    let resolve!: (v: typeof HOLD) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<typeof HOLD>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }
  const T0 = new Date('2026-10-09T16:24:30.000Z');
  const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
  const flush = () => new Promise((r) => setImmediate(r));

  afterEach(() => jest.restoreAllMocks());

  it('measures the backoff from when the judge FAILED, not from when it was dispatched', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let wall = 5_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => wall);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);

    const pass = await t.svc.startForUser(USER, at(0));
    // The CLI call runs three minutes, then fails.
    wall += 180_000;
    slow.reject(new Error('claude CLI timed out'));
    await pass.settled;

    // Dispatch-relative backoff would have reopened at 0:30 — straight back into
    // another three-minute call. Failure-relative: closed until 3:00 + 30 s.
    await t.svc.runForUser(USER, at(30));
    await t.svc.runForUser(USER, at(180 + 29));
    expect(t.judge).toHaveBeenCalledTimes(1);
    await t.svc.runForUser(USER, at(180 + 30));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('gives a freed slot to the position that has waited longest, not to roster order', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1'), watched('t2'), watched('t3')]);
    const judgedAt = new Map<string, Date>();
    t.recentForTracker.mockImplementation(async (id: string) =>
      judgedAt.has(id) ? [verdictRow({ createdAt: judgedAt.get(id) })] : [],
    );
    t.record.mockImplementation(async (row: { trackerId: string }) => {
      judgedAt.set(row.trackerId, at(0));
      return {};
    });
    t.buildPacket.mockImplementation((entry: RosterEntry, tk: { greenFloorArmedLatched: boolean }) =>
      Promise.resolve({ _id: entry.trackerId, position: {}, money: { netPnl: 1, greenFloorPrice: 1, greenFloorArmed: tk.greenFloorArmedLatched } }),
    );
    const slowT1 = held();
    t.judge.mockImplementation((packet: { _id: string }) =>
      packet._id === 't1' ? slowT1.promise : Promise.resolve(HOLD),
    );

    // Tick 0: all three due, cap 2 — t1 and t2 go, t3 waits.
    const first = await t.svc.startForUser(USER, at(0));
    expect(first.pending).toBe(2);
    await flush();
    expect(judgedAt.has('t2')).toBe(true);

    // Tick 1: t1 still out, ONE slot free. t2 was just judged; t3 never was.
    await t.svc.startForUser(USER, at(30));
    await flush();
    const ids = t.judge.mock.calls.map((c) => (c[0] as { _id: string })._id);
    expect(ids).toEqual(['t1', 't2', 't3']);

    slowT1.resolve(HOLD);
    await first.settled;
    warn.mockRestore();
  });

  it('carries a fire dropped while the position’s judge was in flight into its next judgement', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);
    const A = { name: 'level-break', detail: 'lost 100' };
    const B = { name: 'news-hit', detail: '2 fresh headlines' };
    t.evaluate
      .mockReturnValueOnce({ fires: [A], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' })
      .mockReturnValueOnce({ fires: [A, B], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' })
      .mockReturnValue({ fires: [], heartbeat: false, shouldEvaluate: false, trigger: null });

    const first = await t.svc.startForUser(USER, at(0));
    // B fires while A's judgement is still out: dropped for now, not lost.
    await t.svc.startForUser(USER, at(30));
    slow.resolve(HOLD);
    await first.settled;

    // Sensors are quiet now, but B was never judged — so it is judged next.
    const report = await t.svc.runForUser(USER, at(60));
    expect(report.evaluated).toBe(1);
    expect(t.judge).toHaveBeenCalledTimes(2);
    expect(t.buildPacket.mock.calls[1][3]).toEqual([B]);
    expect(t.record.mock.calls[1][0].triggeredBy).toEqual(['news-hit']);

    // Once judged, it is not carried again.
    await t.svc.runForUser(USER, at(90));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });
});

describe('SentinelCycleService — final round: every job failure backs off, FIREs first, release paths', () => {
  const HOLD = {
    verdict: 'HOLD',
    confidence: 'high',
    thesisStatus: 'INTACT',
    recoveryAvailable: true,
    reason: 'ok',
    evidence: ['money.netPnl'],
    invalidationPoint: 'x',
    reviewIn: 300,
  };
  function held() {
    let resolve!: (v: typeof HOLD) => void;
    const promise = new Promise<typeof HOLD>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }
  const T0 = new Date('2026-10-09T16:24:30.000Z');
  const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
  const flush = () => new Promise((r) => setImmediate(r));
  const idOf = (c: unknown[]) => (c[0] as { _id: string })._id;

  function withIds(t: ReturnType<typeof makeSvc>) {
    t.buildPacket.mockImplementation((entry: RosterEntry, tk: { greenFloorArmedLatched: boolean }) =>
      Promise.resolve({ _id: entry.trackerId, position: {}, money: { netPnl: 1, greenFloorPrice: 1, greenFloorArmed: tk.greenFloorArmedLatched } }),
    );
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('a job whose verdict write throws is not re-dispatched before its backoff ends, and the slot goes to another due position', async () => {
    const t = makeSvc();
    withIds(t);
    t.build.mockResolvedValue([watched('t1'), watched('t2'), watched('t3')]);
    const slowT2 = held();
    t.judge.mockImplementation((p: { _id: string }) => (p._id === 't2' ? slowT2.promise : Promise.resolve(HOLD)));
    t.record.mockImplementation(async (row: { trackerId: string }) => {
      if (row.trackerId === 't1') throw new Error('connection terminated');
      return {};
    });

    const first = await t.svc.startForUser(USER, at(0));
    await flush();
    // t1 failed its write (no verdict row) — it must NOT win the free slot as "never judged".
    await t.svc.startForUser(USER, at(5));
    await flush();
    expect(t.judge.mock.calls.map(idOf)).toEqual(['t1', 't2', 't3']);

    await t.svc.startForUser(USER, at(29));
    await flush();
    expect(t.judge.mock.calls.map(idOf).filter((id) => id === 't1')).toHaveLength(1);

    slowT2.resolve(HOLD);
    await first.settled;
    await t.svc.runForUser(USER, at(30));
    expect(t.judge.mock.calls.map(idOf).filter((id) => id === 't1')).toHaveLength(2);
  });

  it('a FIRE judged 5 minutes ago beats two heartbeat-only positions with older verdicts', async () => {
    const t = makeSvc();
    withIds(t);
    t.build.mockResolvedValue([watched('hb1'), watched('hb2'), watched('fire')]);
    const judgedAgo: Record<string, number> = { hb1: 20 * 60, hb2: 10 * 60, fire: 5 * 60 };
    t.recentForTracker.mockImplementation(async (id: string) => [verdictRow({ createdAt: at(-judgedAgo[id]) })]);
    t.evaluate.mockImplementation((input: { trackerId: string }) =>
      input.trackerId === 'fire'
        ? { fires: [{ name: 'level-break', detail: 'lost 100' }], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' }
        : { fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'HEARTBEAT' },
    );
    const holds = [held(), held()];
    t.judge.mockReturnValueOnce(holds[0].promise).mockReturnValueOnce(holds[1].promise);

    const pass = await t.svc.startForUser(USER, at(0));
    await flush();

    // FIRE group first; inside the heartbeat group, the oldest verdict.
    expect(t.judge.mock.calls.map(idOf)).toEqual(['fire', 'hb1']);
    holds.forEach((h) => h.resolve(HOLD));
    await pass.settled;
  });

  it('a packet build that throws releases the slot, counts as failed and backs off', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.buildPacket.mockRejectedValueOnce(new Error('packet exploded'));

    await expect(t.svc.runForUser(USER, at(0))).resolves.toEqual({ evaluated: 0, skipped: 0, failed: 1, unwatched: 0 });
    await t.svc.runForUser(USER, at(5)); // backed off
    expect(t.buildPacket).toHaveBeenCalledTimes(1);
    // The slot was released: after the backoff it is dispatched again and succeeds.
    await expect(t.svc.runForUser(USER, at(30))).resolves.toEqual({ evaluated: 1, skipped: 0, failed: 0, unwatched: 0 });
  });

  it('a position pruned while its judge is in flight still records that verdict and frees its slot', async () => {
    // INTENDED: the packet was built while the position was open, so the verdict
    // is a true record of what the agent saw then — Task 13 scores it like any
    // other, and in shadow mode nothing acts on it. What must NOT happen is the
    // slot leaking: the next positions are dispatched as soon as the job settles.
    const t = makeSvc();
    withIds(t);
    t.build.mockResolvedValue([watched('t1')]);
    const slow = held();
    t.judge.mockReturnValueOnce(slow.promise);

    const first = await t.svc.startForUser(USER, at(0));
    t.build.mockResolvedValue([]); // t1 closed
    await t.svc.startForUser(USER, at(30));

    slow.resolve(HOLD);
    await expect(first.settled).resolves.toMatchObject({ evaluated: 1 });
    expect(t.record).toHaveBeenCalledTimes(1);

    t.build.mockResolvedValue([watched('t2'), watched('t3')]);
    const pass = await t.svc.startForUser(USER, at(60));
    expect(pass.pending).toBe(2); // both slots free again
    await pass.settled;
  });
});

describe('SentinelCycleService — exitTrigger persistence (price triggers)', () => {
  it('persists the proposal with the underlying the tick priced', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({
      ltp: 212.5, underlyingLtp: 8951, underlyingLtpAt: '2026-10-13T16:59:58.000Z',
      underlyingRef: { exchange: 'MCX', token: '472789', symbol: 'CRUDEOIL19NOV26FUT' },
    }));
    t.judge.mockResolvedValue({
      verdict: 'EXIT_ARMED', confidence: 'medium', thesisStatus: 'WEAKENING', recoveryAvailable: true,
      reason: 'r', evidence: ['money.netPnl'], invalidationPoint: 'loses 8930', reviewIn: 120,
      exitTrigger: { instrument: 'UNDERLYING', op: 'BELOW', price: 8930 },
    });

    await t.svc.runForUser(USER);

    expect(t.record.mock.calls[0][0].exitTrigger).toEqual(STORED_TRIGGER_FIXTURE);
  });

  it('a verdict without a trigger writes no exitTrigger key', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    await t.svc.runForUser(USER);
    expect('exitTrigger' in t.record.mock.calls[0][0]).toBe(false);
  });

  it('EXIT_NOW never persists a trigger', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    t.judge.mockResolvedValue({
      verdict: 'EXIT_NOW', confidence: 'high', thesisStatus: 'BROKEN', recoveryAvailable: false,
      reason: 'r', evidence: ['money.netPnl'], invalidationPoint: 'x', reviewIn: 60,
      exitTrigger: { instrument: 'PREMIUM', op: 'BELOW', price: 1 },
    });
    await t.svc.runForUser(USER);
    expect('exitTrigger' in t.record.mock.calls[0][0]).toBe(false);
  });
});

describe('SentinelCycleService — publishes tick-sensor context (Part B)', () => {
  it('every evaluated position is published to the TickSensorBook; a closed one is pruned', async () => {
    const t = makeSvc();
    const book = new TickSensorBook();
    const svc = new SentinelCycleService(
      { build: t.build } as never, { evaluate: t.evaluate } as never, { build: t.buildPacket } as never,
      { ensureFor: t.ensureFor } as never, { judge: t.judge, promptVersion: 'v' } as never,
      { record: t.record, recentForTracker: t.recentForTracker } as never, { captureAndCompare: t.captureAndCompare } as never,
      { tickFor: t.tickFor } as never, book,
    );
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ contractRef: { exchange: 'NFO', token: '1', symbol: 'S' }, underlyingRef: { exchange: 'NSE', token: '99926000', symbol: 'NIFTY' } }));
    await svc.runForUser(USER);
    expect(book.forKey('NFO:1').map((c) => c.trackerId)).toEqual(['t1']);
    t.build.mockResolvedValue([]);
    await svc.runForUser(USER);
    expect(book.forKey('NFO:1')).toEqual([]);
  });

  it('exit discipline on: the published context carries the giveback noise input; off: it does not', async () => {
    for (const [cfg, expected] of [[parseExitDisciplineConfig({}), { n: 4.5, armN: 1.5, givebackN: 1.5 }], [undefined, undefined]] as const) {
      const t = makeSvc();
      const book = new TickSensorBook();
      const svc = new SentinelCycleService(
        { build: t.build } as never, { evaluate: t.evaluate } as never, { build: t.buildPacket } as never,
        { ensureFor: t.ensureFor } as never, { judge: t.judge, promptVersion: 'v' } as never,
        { record: t.record, recentForTracker: t.recentForTracker } as never, { captureAndCompare: t.captureAndCompare } as never,
        { tickFor: t.tickFor } as never, book, cfg,
      );
      t.build.mockResolvedValue([watched('t1')]);
      t.tickFor.mockResolvedValue(tick({
        contractRef: { exchange: 'NFO', token: '1', symbol: 'S' }, underlyingRef: { exchange: 'NSE', token: '99926000', symbol: 'NIFTY' },
        noise: { contract: { n: 4.5, method: 'atr14-1m', bars: 20, at: '2026-10-14T11:00:00.000Z' }, underlying1m: null, reason: null },
      }));
      await svc.runForUser(USER);
      expect(book.forKey('NFO:1')[0].noise).toEqual(expected);
    }
  });

  it('a position that drops to UNWATCHED is pruned too — its ticks must not wake passes it is skipped in', async () => {
    const t = makeSvc();
    const book = new TickSensorBook();
    const svc = new SentinelCycleService(
      { build: t.build } as never, { evaluate: t.evaluate } as never, { build: t.buildPacket } as never,
      { ensureFor: t.ensureFor } as never, { judge: t.judge, promptVersion: 'v' } as never,
      { record: t.record, recentForTracker: t.recentForTracker } as never, { captureAndCompare: t.captureAndCompare } as never,
      { tickFor: t.tickFor } as never, book,
    );
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ contractRef: { exchange: 'NFO', token: '1', symbol: 'S' }, underlyingRef: { exchange: 'NSE', token: '99926000', symbol: 'NIFTY' } }));
    await svc.runForUser(USER);
    expect(book.size()).toBe(1);
    t.build.mockResolvedValue([watched('t1', { watched: false, reason: 'over capacity' })]);
    await svc.runForUser(USER);
    expect(book.size()).toBe(0);
    expect(book.forKey('NSE:99926000')).toEqual([]);
  });
});

describe('news & events v2 observe — the shadow is stored beside the verdict, never in it', () => {
  const shadow = {
    news: { headlines: { available: false, reason: 'x' }, freshCount: { available: true, value: 0, source: 's', at: 'a' }, asOf: { available: false, reason: 'x' } },
    events: { upcoming: { available: false, reason: 'y' }, minutesToNextHighImpact: { available: false, reason: 'y' } },
  };

  it('records newsShadow when the packet service returns one, and logs one [news-shadow] line', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    const log = jest.spyOn((t.svc as unknown as { logger: { log: (m: string) => void } }).logger, 'log').mockImplementation(() => undefined);
    (t.svc as unknown as { packets: Record<string, unknown> }).packets.shadowNewsEvents = jest.fn().mockReturnValue(shadow);
    await t.svc.runForUser(USER);
    expect(t.record.mock.calls[0][0].newsShadow).toEqual(shadow);
    expect(t.judge.mock.calls[0][0]).not.toHaveProperty('newsShadow');
    expect(log.mock.calls.filter((c) => String(c[0]).startsWith('[news-shadow] T1 HOLD: headlines absent'))).toHaveLength(1);
  });

  it('flag off: the record carries no newsShadow key at all', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    (t.svc as unknown as { packets: Record<string, unknown> }).packets.shadowNewsEvents = jest.fn().mockReturnValue(null);
    await t.svc.runForUser(USER);
    expect('newsShadow' in t.record.mock.calls[0][0]).toBe(false);
  });

  it('a packets double without shadowNewsEvents is "off"', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    await t.svc.runForUser(USER);
    expect('newsShadow' in t.record.mock.calls[0][0]).toBe(false);
  });

  it('a throwing shadow never costs the verdict: recorded without newsShadow', async () => {
    const t = makeSvc();
    t.build.mockResolvedValue([watched('t1')]);
    jest.spyOn((t.svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    (t.svc as unknown as { packets: Record<string, unknown> }).packets.shadowNewsEvents = jest.fn(() => {
      throw new Error('boom');
    });
    await t.svc.runForUser(USER);
    expect(t.record).toHaveBeenCalledTimes(1);
    expect('newsShadow' in t.record.mock.calls[0][0]).toBe(false);
  });
});

describe('news & events v2 in the sensor pass', () => {
  const cfg = (mode: string) => parseNewsEventsConfig({ NEWS_EVENTS_V2_ENABLED: mode });
  const near = (minutesAway: number, over: Record<string, unknown> = {}) => ({
    status: 'ok',
    events: [{ id: 'eia1', kind: 'eia_petroleum', scope: 'commodity', title: 'EIA weekly petroleum status report', atIst: 'x', minutesAway, impact: 'high', source: 's', allDay: false, ...over }],
    minutesToNextHighImpact: minutesAway,
    noHighImpactReason: null,
    notes: [],
    fetchedAt: null,
  });
  const fresh = [{ id: 'a', title: 'A' }];

  it.each([undefined, 'false'])('%s: the sensor input has neither key (byte-for-byte the old input), nothing peeked', async (mode) => {
    const peek = jest.fn(() => near(10));
    const watch = new NewsWatchBook();
    const t = makeSvc(undefined, { cfg: mode === undefined ? undefined : cfg(mode), events: { peek }, watch });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ freshNews: fresh }));
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate)).not.toHaveProperty('newsUnseen');
    expect(tripwireInput(t.evaluate)).not.toHaveProperty('eventNear');
    expect(peek).not.toHaveBeenCalled();
    expect(watch.size()).toBe(0);
  });

  it('observe: the same headline fires news-hit once, not on every pass (prod 2026-10-19: 45 calls in 25 min)', async () => {
    const t = makeSvc(undefined, { cfg: cfg('observe') });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ freshNews: fresh }));
    t.evaluate.mockReturnValueOnce({ fires: [{ name: 'news-hit', detail: 'x' }], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' });
    const t0 = new Date('2026-10-16T05:00:00Z');
    await t.svc.runForUser(USER, t0);
    expect(tripwireInput(t.evaluate, 0).newsUnseen).toEqual(fresh);
    for (const [i, min] of [[1, 6], [2, 12], [3, 20]] as const) {
      await t.svc.runForUser(USER, new Date(t0.getTime() + min * 60_000));
      expect(tripwireInput(t.evaluate, i).newsUnseen).toEqual([]); // already fired on 'a', even after the cooldown
    }
  });

  it('true: unseen ids go in; after a news-hit fire they are seen; the next fire waits out the 5-min cooldown', async () => {
    const t = makeSvc(undefined, { cfg: cfg('true') });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ freshNews: fresh }));
    t.evaluate.mockReturnValueOnce({ fires: [{ name: 'news-hit', detail: 'x' }], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' });
    const t0 = new Date('2026-10-16T05:00:00Z');
    await t.svc.runForUser(USER, t0);
    expect(tripwireInput(t.evaluate, 0).newsUnseen).toEqual(fresh);
    t.tickFor.mockResolvedValue(tick({ freshNews: [...fresh, { id: 'b', title: 'B' }] }));
    await t.svc.runForUser(USER, new Date(t0.getTime() + 60_000));
    expect(tripwireInput(t.evaluate, 1).newsUnseen).toEqual([]); // b is new but inside the cooldown
    await t.svc.runForUser(USER, new Date(t0.getTime() + 5 * 60_000));
    expect(tripwireInput(t.evaluate, 2).newsUnseen).toEqual([{ id: 'b', title: 'B' }]);
  });

  it('true: a news-hit / event-near fire swallowed by the agent backoff is NOT spent — it fires again once the backoff ends', async () => {
    const peek = jest.fn().mockReturnValue(near(12));
    const t = makeSvc(undefined, { cfg: cfg('true'), events: { peek } });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ structureSymbol: 'INFY', freshNews: fresh }));
    const t0 = new Date('2026-10-16T05:00:00Z');
    const state = (t.svc as unknown as { stateFor: (e: unknown) => { agentRetryAt: number } }).stateFor(watched('t1'));
    state.agentRetryAt = t0.getTime() + 120_000; // the judge is in its failure backoff
    t.evaluate.mockReturnValueOnce({
      fires: [{ name: 'news-hit', detail: 'x' }, { name: 'event-near', detail: 'y' }], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE',
    });
    await t.svc.runForUser(USER, t0);
    expect(t.judge).not.toHaveBeenCalled();
    await t.svc.runForUser(USER, new Date(t0.getTime() + 180_000));
    expect(tripwireInput(t.evaluate, 1).newsUnseen).toEqual(fresh);
    expect(tripwireInput(t.evaluate, 1).eventNear).toMatchObject({ id: 'eia1' });
  });

  it('true: unseen ids that did NOT fire (sensor silent) stay unseen', async () => {
    const t = makeSvc(undefined, { cfg: cfg('true') });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ freshNews: fresh }));
    await t.svc.runForUser(USER);
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 1).newsUnseen).toEqual(fresh);
  });

  it('true: a timed high-impact event ≤ 15 min away is passed once per (tracker, event); all-day and > 15 min never', async () => {
    const peek = jest.fn().mockReturnValue(near(12));
    const t = makeSvc(undefined, { cfg: cfg('true'), events: { peek } });
    t.build.mockResolvedValue([watched('t1', { exchange: 'MCX' })]);
    t.tickFor.mockResolvedValue(tick({ structureSymbol: 'CRUDEOILM', expiry: '2026-11-19' }));
    t.evaluate.mockReturnValueOnce({ fires: [{ name: 'event-near', detail: 'x' }], heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' });
    await t.svc.runForUser(USER);
    expect(peek.mock.calls[0][0]).toMatchObject({ kind: 'COMMODITY', key: 'CRUDEOIL' });
    expect(tripwireInput(t.evaluate, 0).eventNear).toEqual({ id: 'eia1', title: 'EIA weekly petroleum status report', minutesAway: 12 });
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 1).eventNear).toBeNull();
    peek.mockReturnValue(near(20, { id: 'eia2' }));
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 2).eventNear).toBeNull();
    peek.mockReturnValue(near(5, { id: 'res', allDay: true }));
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 3).eventNear).toBeNull();
  });

  it('true: a throwing events peek is no event, never a failed pass', async () => {
    const peek = jest.fn(() => {
      throw new Error('boom');
    });
    const t = makeSvc(undefined, { cfg: cfg('true'), events: { peek } });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ structureSymbol: 'INFY' }));
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 0).eventNear).toBeNull();
    expect(t.record).toHaveBeenCalledTimes(1);
  });

  it('observe: no eventNear input (not rendered), but news-hit stays edge-triggered; a would-fire line for the event, once', async () => {
    const t = makeSvc(undefined, { cfg: cfg('observe'), events: { peek: jest.fn().mockReturnValue(near(12)) } });
    const log = jest.spyOn((t.svc as unknown as { logger: { log: (m: string) => void } }).logger, 'log').mockImplementation(() => undefined);
    t.build.mockResolvedValue([watched('t1', { exchange: 'MCX' })]);
    t.tickFor.mockResolvedValue(tick({ structureSymbol: 'CRUDEOILM', expiry: '2026-11-19', freshNews: fresh }));
    await t.svc.runForUser(USER);
    await t.svc.runForUser(USER);
    expect(tripwireInput(t.evaluate, 0)).not.toHaveProperty('eventNear');
    // prod 2026-10-19: in observe the legacy sensor re-fired every pass while a headline was fresh
    expect(tripwireInput(t.evaluate, 0)).toHaveProperty('newsUnseen');
    expect(log.mock.calls.filter((c) => String(c[0]).startsWith('[news-wake] observe: would fire event-near'))).toHaveLength(1);
  });

  it('feeds the news watch book for the wake service (computing modes only), and prunes it with the roster', async () => {
    const watch = new NewsWatchBook();
    const t = makeSvc(undefined, { cfg: cfg('observe'), watch });
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(tick({ structureSymbol: 'INFY' }));
    await t.svc.runForUser(USER);
    expect(watch.matching(['I:INFY']).map((w) => w.trackerId)).toEqual(['t1']);
    t.build.mockResolvedValue([]);
    await t.svc.runForUser(USER);
    expect(watch.size()).toBe(0);
  });
});

describe('SentinelCycleService — re-judge suppression of level-triggered repeats', () => {
  const T0 = new Date('2026-08-14T06:00:00.000Z');
  const at = (ms: number) => new Date(T0.getTime() + ms);
  const givebackTick = (over: Partial<TickReading> = {}) => tick({ entryPrice: 100, holdingHigh: 120, ltp: 110, ...over });
  const fire = (...names: string[]) => ({
    fires: names.map((name) => ({ name, detail: name })),
    heartbeat: false,
    shouldEvaluate: true,
    trigger: 'FIRE' as const,
  });

  /** `null` ⇒ no config bound at all (a module without the provider). */
  function setup(cfg: RejudgeConfig | null = parseRejudgeConfig({})) {
    const t = makeSvc(undefined, undefined, cfg ?? undefined);
    t.build.mockResolvedValue([watched('t1')]);
    t.tickFor.mockResolvedValue(givebackTick());
    t.evaluate.mockReturnValue(fire('giveback-off-peak'));
    return t;
  }

  afterEach(() => jest.restoreAllMocks());

  it('judges a giveback once, then suppresses unchanged repeats inside the cooldown (one aggregated log line per pass)', async () => {
    const t = setup();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await t.svc.runForUser(USER, T0);
    for (let i = 1; i <= 10; i += 1) await t.svc.runForUser(USER, at(i * 30_000));
    expect(t.judge).toHaveBeenCalledTimes(1);
    const lines = log.mock.calls.filter((c) => String(c[0]).startsWith('[rejudge]'));
    expect(lines).toHaveLength(10);
    expect(lines[0][0]).toContain('giveback-off-peak=1');
  });

  it('re-judges once the cooldown elapses', async () => {
    const t = setup();
    await t.svc.runForUser(USER, T0);
    await t.svc.runForUser(USER, at(10 * 60_000));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('re-judges when the giveback deepens materially', async () => {
    const t = setup();
    await t.svc.runForUser(USER, T0);
    // excursion 20, 10 % ⇒ a 2-point deepening (a < 2 % price move) is material
    t.tickFor.mockResolvedValue(givebackTick({ ltp: 107.9 }));
    await t.svc.runForUser(USER, at(30_000));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('never suppresses when a level break fires alongside', async () => {
    const t = setup();
    await t.svc.runForUser(USER, T0);
    t.evaluate.mockReturnValue(fire('giveback-off-peak', 'level-break'));
    await t.svc.runForUser(USER, at(30_000));
    expect(t.judge).toHaveBeenCalledTimes(2);
    expect(t.record.mock.calls[1][0].triggeredBy).toEqual(['giveback-off-peak', 'level-break']);
  });

  it('a failed judgement sets no baseline — the repeat wakes the judge after the backoff', async () => {
    const t = setup();
    t.judge.mockRejectedValueOnce(new Error('cli down'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await t.svc.runForUser(USER, T0);
    await t.svc.runForUser(USER, at(5 * 60_000)); // past the first backoff step
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('suppresses an unchanged volume-anomaly repeat until a new bar closes', async () => {
    const t = setup();
    t.evaluate.mockReturnValue(fire('volume-anomaly'));
    t.tickFor.mockResolvedValue(givebackTick({ volumeRatio: 2.4 }));
    await t.svc.runForUser(USER, T0);
    await t.svc.runForUser(USER, at(30_000));
    expect(t.judge).toHaveBeenCalledTimes(1);
    t.tickFor.mockResolvedValue(givebackTick({ volumeRatio: 2.1 }));
    await t.svc.runForUser(USER, at(60_000));
    expect(t.judge).toHaveBeenCalledTimes(2);
  });

  it('SENTINEL_REJUDGE_SUPPRESSION=false (or no config bound) re-judges every repeat, as before', async () => {
    for (const cfg of [parseRejudgeConfig({ SENTINEL_REJUDGE_SUPPRESSION: 'false' }), null]) {
      const t = setup(cfg);
      await t.svc.runForUser(USER, T0);
      await t.svc.runForUser(USER, at(30_000));
      expect(t.judge).toHaveBeenCalledTimes(2);
    }
  });
});

describe('SentinelCycleService — futile re-judge suppression (held positions, exits that cannot run)', () => {
  const NOW = new Date('2026-10-19T06:00:00.000Z');
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const fire = (...names: string[]) => ({
    fires: names.map((name) => ({ name, detail: name })),
    heartbeat: false,
    shouldEvaluate: true,
    trigger: 'FIRE' as const,
  });
  const QUIET = { fires: [], heartbeat: false, shouldEvaluate: false, trigger: null };
  const attempt = (over: Partial<ExitAttempt> = {}): ExitAttempt => ({
    id: 'x1', trackerId: 't1', status: 'FAILED', reason: 'BROKER_AUTH', createdAt: ago(2 * 60_000), ...over,
  });
  const reader = (rows: ExitAttempt[] = []) => {
    const latestSince = jest.fn().mockResolvedValue(new Map(rows.map((r) => [r.trackerId, r])));
    return { latestSince } as ExitAttemptReader & { latestSince: jest.Mock };
  };
  const recentVerdict = (msAgo: number, verdict = 'EXIT_NOW') => verdictRow({ verdict, createdAt: ago(msAgo) });

  function setup(env: Record<string, string> = {}, rows: ExitAttempt[] = [], cfg: FutileRejudgeConfig | null = parseFutileRejudgeConfig(env)) {
    const r = reader(rows);
    const t = makeSvc(undefined, undefined, undefined, cfg ? { cfg, reader: r } : undefined);
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue(fire('giveback-off-peak', 'context-factor-flip'));
    // Judged 1 min ago: no heartbeat due on any cadence.
    t.recentForTracker.mockResolvedValue([recentVerdict(60_000)]);
    // An option, which the executor can act on: the held / exit-blocked rules are about F&O exits.
    // (The default fixture is cash, which is now observe-only on EXIT_NOW — see that describe.)
    t.tickFor.mockResolvedValue(tick({ segment: 'OPT', expiry: '2026-10-30', underlyingLtp: 24000 }));
    return { ...t, reader: r };
  }

  afterEach(() => jest.restoreAllMocks());

  describe('observe-only (cash equity on EXIT_NOW, 2026-10-29)', () => {
    const cash = (segment: string) => (t: ReturnType<typeof setup>) => t.tickFor.mockResolvedValue(tick({ segment: segment as never }));

    it('drops the fires on a cash position whose last verdict is EXIT_NOW — nothing can execute it', async () => {
      const t = setup();
      cash('EQ_INTRADAY')(t);
      for (let i = 0; i < 4; i += 1) await t.svc.runForUser(USER, at(i * 30_000));
      expect(t.judge).not.toHaveBeenCalled();
    });

    it('a NEW-risk fire still reaches the judge', async () => {
      const t = setup();
      cash('EQ_INTRADAY')(t);
      t.evaluate.mockReturnValue(fire('level-break'));
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('lifts once the last verdict is not EXIT_NOW, and never applies to F&O or to paper positions', async () => {
      const hold = setup();
      cash('EQ_INTRADAY')(hold);
      hold.recentForTracker.mockResolvedValue([recentVerdict(60_000, 'HOLD')]);
      await hold.svc.runForUser(USER, NOW);
      expect(hold.judge).toHaveBeenCalledTimes(1);

      const fno = setup();
      fno.tickFor.mockResolvedValue(tick({ segment: 'OPT', expiry: '2026-10-30', underlyingLtp: 24000 }));
      await fno.svc.runForUser(USER, NOW);
      expect(fno.judge).toHaveBeenCalledTimes(1);

      const paper = setup();
      cash('EQ_INTRADAY')(paper);
      paper.build.mockResolvedValue([watched('paper:T1')]);
      await paper.svc.runForUser(USER, NOW);
      expect(paper.judge).toHaveBeenCalledTimes(1);
    });
  });

  describe('held (AI_AUTO_EXIT_HOLD)', () => {
    it('drops FIRE-triggered judgements on a held symbol, logging one line per position per 30 min', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'T1' });
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      for (let i = 0; i < 5; i += 1) await t.svc.runForUser(USER, at(i * 30_000));
      expect(t.judge).not.toHaveBeenCalled();
      const held = () => log.mock.calls.filter((c) => String(c[0]).startsWith('[rejudge] held position — fires suppressed'));
      expect(held()).toHaveLength(1);
      expect(held()[0][0]).toContain('T1');
      await t.svc.runForUser(USER, at(30 * 60_000));
      expect(held()).toHaveLength(2);
      expect(log.mock.calls.some((c) => String(c[0]).includes('futile wake(s)') && String(c[0]).includes('held=1'))).toBe(true);
    });

    it('matches the tracker id too, case-insensitively', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: ' nifty , t1 ' });
      t.build.mockResolvedValue([watched('t1', { symbol: 'SOMETHING' })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
    });

    it('keeps the heartbeat at its normal cadence: a fire on a long-unjudged held position becomes a HEARTBEAT', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'T1' });
      t.recentForTracker.mockResolvedValue([recentVerdict(2 * 60 * 60_000)]); // past HEARTBEAT_MAX_MS
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(t.judge.mock.calls[0][1]).toBe('HEARTBEAT');
      expect(t.buildPacket.mock.calls[0][3]).toEqual([]);
    });

    it('drops the exit-confirm re-look on a held position too', async () => {
      const r = reader();
      const t = makeSvc(parseExitDisciplineConfig({}), undefined, undefined, { cfg: parseFutileRejudgeConfig({ AI_AUTO_EXIT_HOLD: 'T1' }), reader: r });
      t.build.mockResolvedValue([watched('t1')]);
      t.evaluate.mockReturnValue(QUIET);
      t.recentForTracker.mockResolvedValue([recentVerdict(130_000)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
    });

    it.each(['level-break', 'news-hit', 'event-near', 'oi-wall-shift'])('a %s fire still reaches the judge, whole', async (name) => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'T1' });
      t.evaluate.mockReturnValue(fire('giveback-off-peak', name));
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(t.judge.mock.calls[0][1]).toBe('FIRE');
      expect(t.buildPacket.mock.calls[0][3].map((f: { name: string }) => f.name)).toEqual(['giveback-off-peak', name]);
    });

    it('an unheld position is judged as today', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'BANKNIFTY' });
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
    });
  });

  describe('exit blocked (last attempt FAILED BROKER_AUTH/BROKER_READ or SKIPPED OWNER_HOLD)', () => {
    it.each([
      ['FAILED', 'BROKER_AUTH'],
      ['FAILED', 'BROKER_READ'],
      ['SKIPPED', 'OWNER_HOLD'],
    ])('%s %s within the cooldown ⇒ fires dropped', async (status, reason) => {
      const t = setup({}, [attempt({ status, reason })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
    });

    it.each([
      ['FAILED', 'BROKER_REJECT'],
      ['SKIPPED', 'STALE_VERDICT'],
      ['SKIPPED', 'AWAITING_CONFIRMATION'],
      ['FILLED', null],
    ])('%s %s ⇒ judged as today', async (status, reason) => {
      const t = setup({}, [attempt({ status, reason })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('drops the exit-confirm re-look while the exit cannot run', async () => {
      const r = reader([attempt()]);
      const t = makeSvc(parseExitDisciplineConfig({}), undefined, undefined, { cfg: parseFutileRejudgeConfig({}), reader: r });
      t.build.mockResolvedValue([watched('t1')]);
      t.evaluate.mockReturnValue(QUIET);
      t.recentForTracker.mockResolvedValue([recentVerdict(130_000)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
    });

    it('lifts once the cooldown (SENTINEL_FUTILE_REJUDGE_COOLDOWN_MIN) has passed', async () => {
      const t = setup({ SENTINEL_FUTILE_REJUDGE_COOLDOWN_MIN: '5' }, [attempt({ createdAt: ago(2 * 60_000) })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
      await t.svc.runForUser(USER, at(3 * 60_000));
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('lifts when the position quantity changes', async () => {
      const t = setup({}, [attempt()]);
      t.tickFor.mockResolvedValue(tick({ qty: 100, segment: 'OPT', expiry: '2026-10-30', underlyingLtp: 24000 }));
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
      t.tickFor.mockResolvedValue(tick({ qty: 50, segment: 'OPT', expiry: '2026-10-30', underlyingLtp: 24000 }));
      await t.svc.runForUser(USER, at(30_000));
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('never drops a NEW-risk fire', async () => {
      const t = setup({}, [attempt()]);
      t.evaluate.mockReturnValue(fire('level-break'));
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('reads the executions ONCE per pass for all open trackers, since now − cooldown', async () => {
      const t = setup({}, [attempt()]);
      t.build.mockResolvedValue([watched('t1'), watched('t2', { userId: 'u2' }), watched('t3', { watched: false, reason: 'cap' })]);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await t.svc.runForUser(USER, NOW);
      expect(t.reader.latestSince).toHaveBeenCalledTimes(1);
      expect(t.reader.latestSince).toHaveBeenCalledWith([USER, 'u2'], ['t1', 't2'], ago(15 * 60_000));
      expect(t.judge).toHaveBeenCalledTimes(1); // t2 only
    });

    it('fails OPEN when the read throws', async () => {
      const t = setup({}, [attempt()]);
      t.reader.latestSince.mockRejectedValue(new Error('db down'));
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
    });
  });

  describe('rollback', () => {
    it('SENTINEL_FUTILE_REJUDGE_SUPPRESSION=false (or no config bound) judges every wake as today, without reading executions', async () => {
      for (const cfg of [parseFutileRejudgeConfig({ SENTINEL_FUTILE_REJUDGE_SUPPRESSION: 'false', AI_AUTO_EXIT_HOLD: 'T1' }), null]) {
        const t = setup({}, [attempt()], cfg);
        await t.svc.runForUser(USER, NOW);
        await t.svc.runForUser(USER, at(30_000));
        expect(t.judge).toHaveBeenCalledTimes(2);
        expect(t.reader.latestSince).not.toHaveBeenCalled();
      }
    });
  });
});

describe('SentinelCycleService — judge gate (held heartbeat-only, 15-min cap + bypasses, tiering, packet delta)', () => {
  // Monday 2026-10-12 11:30 IST: an NSE session, far from the close.
  const NOW = new Date('2026-10-12T06:00:00.000Z');
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  const MIN = 60_000;
  const fire = (...names: string[]) => ({
    fires: names.map((name) => ({ name, detail: name })),
    heartbeat: false,
    shouldEvaluate: true,
    trigger: 'FIRE' as const,
  });
  const QUIET = { fires: [], heartbeat: false, shouldEvaluate: false, trigger: null };
  const HEARTBEAT = { fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'HEARTBEAT' as const };
  const row = (msAgo: number, over: Record<string, unknown> = {}, from: Date = NOW) =>
    verdictRow({
      createdAt: new Date(from.getTime() - msAgo),
      reviewInSec: 300,
      netPnl: 40,
      triggeredBy: ['heartbeat'],
      packet: {
        position: { ltp: 100, qty: 10, entryPrice: 100, underlyingLtp: { available: true, value: 100 } },
        money: { greenFloorArmed: false },
        macro: { realFactors: { available: false } },
      },
      ...over,
    });

  function setup(env: Record<string, string> = {}, discipline?: ExitDisciplineConfig) {
    const t = makeSvc(
      discipline,
      undefined,
      parseRejudgeConfig({}),
      { cfg: parseFutileRejudgeConfig(env), reader: { latestSince: jest.fn().mockResolvedValue(new Map()) } },
      // The 10-min live-gap look (2026-11-28) is off here: these tests isolate the cap / held / tier rules
      // (sentinel-cycle.held-cadence.spec covers it).
      parseJudgeGateConfig({ SENTINEL_LIVE_MAX_GAP_MIN: '0', ...env }),
    );
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue(fire('context-factor-flip'));
    return t;
  }

  const names = (call: unknown[]) => (call[3] as Array<{ name: string }>).map((f) => f.name);

  afterEach(() => jest.restoreAllMocks());

  describe('the rate cap (SENTINEL_MIN_JUDGE_INTERVAL_SEC, default 900)', () => {
    it('a material fire 5 min after the last verdict waits; at 15 min it is judged; the summary line counts it', async () => {
      const t = setup();
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      t.recentForTracker.mockResolvedValue([row(5 * MIN)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
      expect(log.mock.calls.some((c) => String(c[0]).startsWith('[rejudge] suppressed') && String(c[0]).includes('rate-cap=1'))).toBe(true);
      expect(debug.mock.calls.some((c) => String(c[0]).startsWith('[judge-gate] cap — T1'))).toBe(true);
      t.recentForTracker.mockResolvedValue([row(15 * MIN, {}, at(10 * MIN))]);
      await t.svc.runForUser(USER, at(10 * MIN));
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('SENTINEL_MIN_JUDGE_INTERVAL_SEC is read; SENTINEL_JUDGE_GATE=false rolls the whole gate back', async () => {
      const short = setup({ SENTINEL_MIN_JUDGE_INTERVAL_SEC: '120' });
      short.recentForTracker.mockResolvedValue([row(5 * MIN)]);
      await short.svc.runForUser(USER, NOW);
      expect(short.judge).toHaveBeenCalledTimes(1);
      const off = setup({ SENTINEL_JUDGE_GATE: 'false' });
      off.recentForTracker.mockResolvedValue([row(1 * MIN)]);
      await off.svc.runForUser(USER, NOW);
      expect(off.judge).toHaveBeenCalledTimes(1);
      expect(off.buildPacket.mock.calls[0]).toHaveLength(4); // no review argument: the build call is as before
    });

    it('a capped edge-triggered fire (event-near) is carried and judged once the cap lifts', async () => {
      const t = setup();
      t.evaluate.mockReturnValue(fire('event-near'));
      t.recentForTracker.mockResolvedValue([row(5 * MIN)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
      t.evaluate.mockReturnValue(QUIET);
      t.recentForTracker.mockResolvedValue([row(16 * MIN, {}, at(11 * MIN))]);
      await t.svc.runForUser(USER, at(11 * MIN));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(names(t.buildPacket.mock.calls[0])).toEqual(['event-near']);
    });

    describe('bypasses (safety beats savings)', () => {
      it('the first judgement of a new position', async () => {
        const t = setup();
        t.recentForTracker.mockResolvedValue([]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
      });

      it('the exit-confirm re-look (exit discipline: CONSECUTIVE needs it inside PERSIST_WINDOW_SEC)', async () => {
        const t = setup({}, parseExitDisciplineConfig({}));
        t.evaluate.mockReturnValue(QUIET);
        // An option: on cash, an EXIT_NOW is observe-only and the re-look is futile (futile-rejudge rule 3).
        t.tickFor.mockResolvedValue(tick({ segment: 'OPT', expiry: '2026-10-30', underlyingLtp: 24000 }));
        t.recentForTracker.mockResolvedValue([row(130_000, { verdict: 'EXIT_NOW' })]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
        expect(t.judge.mock.calls[0][1]).toBe('FIRE');
        expect(names(t.buildPacket.mock.calls[0])).toEqual(['exit-confirm']);
      });

      it('an exit candidate (latest verdict EXIT_ARMED)', async () => {
        const t = setup();
        t.recentForTracker.mockResolvedValue([row(3 * MIN, { verdict: 'EXIT_ARMED' })]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
      });

      it('an armed green floor breached by ltp', async () => {
        const t = setup();
        t.tickFor.mockResolvedValue(tick({ ltp: 110 })); // the fixed floor for entry 100 x 10 sits above 110
        t.recentForTracker.mockResolvedValue([
          row(3 * MIN, { packet: { position: { ltp: 112, qty: 10, entryPrice: 100 }, money: { greenFloorArmed: true }, macro: { realFactors: { available: false } } } }),
        ]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
      });

      it('the price beyond the latest verdict exitTrigger (and not before it)', async () => {
        const trigger = { v: 1, instrument: 'PREMIUM', op: 'BELOW', price: 99.5 };
        const t = setup();
        t.tickFor.mockResolvedValue(tick({ ltp: 99 }));
        t.recentForTracker.mockResolvedValue([row(3 * MIN, { exitTrigger: trigger })]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
        const u = setup();
        u.tickFor.mockResolvedValue(tick({ ltp: 99.6 }));
        u.recentForTracker.mockResolvedValue([row(3 * MIN, { exitTrigger: trigger })]);
        await u.svc.runForUser(USER, NOW);
        expect(u.judge).not.toHaveBeenCalled();
      });

      it('a hard-risk window: the last minutes of the session', async () => {
        const t = setup();
        const nearClose = new Date('2026-10-12T09:52:00.000Z'); // 15:22 IST
        t.recentForTracker.mockResolvedValue([row(3 * MIN, {}, nearClose)]);
        await t.svc.runForUser(USER, nearClose);
        expect(t.judge).toHaveBeenCalledTimes(1);
      });

      it('an adverse move of >= 4 % since the last judgement while losing', async () => {
        const t = setup();
        t.tickFor.mockResolvedValue(tick({ entryPrice: 105, ltp: 100 }));
        t.recentForTracker.mockResolvedValue([
          row(3 * MIN, { packet: { position: { ltp: 105, qty: 10 }, money: { greenFloorArmed: false }, macro: { realFactors: { available: false } } } }),
        ]);
        await t.svc.runForUser(USER, NOW);
        expect(t.judge).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('held positions (AI_AUTO_EXIT_HOLD): heartbeat only, at most every 60 min, marked held', () => {
    it('no tripwire judgement at all, not even a news-hit (a new-risk fire the futile rule lets through)', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'T1' });
      t.evaluate.mockReturnValue(fire('news-hit', 'level-break'));
      t.recentForTracker.mockResolvedValue([row(20 * MIN)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
    });

    it('a due heartbeat waits for 60 min since the last verdict (was 30), then goes out on the routine tier marked held', async () => {
      const t = setup({ AI_AUTO_EXIT_HOLD: 'T1' });
      t.evaluate.mockReturnValue(HEARTBEAT);
      t.recentForTracker.mockResolvedValue([row(31 * MIN, { verdict: 'EXIT_NOW' })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).not.toHaveBeenCalled();
      t.recentForTracker.mockResolvedValue([row(61 * MIN, { verdict: 'EXIT_NOW' })]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(t.judge.mock.calls[0][1]).toBe('HEARTBEAT'); // held: never upgraded, even after an EXIT_NOW
      expect(t.buildPacket.mock.calls[0][3]).toEqual([]);
      expect(t.buildPacket.mock.calls[0][4]).toMatchObject({ held: true });
    });
  });

  describe('model tier: routine for "nothing material changed", strong for exit candidates and risk', () => {
    it('a heartbeat after a HOLD stays routine; after an EXIT_ARMED it is raised to the strong tier', async () => {
      const t = setup();
      t.evaluate.mockReturnValue(HEARTBEAT);
      t.recentForTracker.mockResolvedValue([row(20 * MIN)]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge.mock.calls[0][1]).toBe('HEARTBEAT');
      const u = setup();
      u.evaluate.mockReturnValue(HEARTBEAT);
      u.recentForTracker.mockResolvedValue([row(20 * MIN, { verdict: 'EXIT_ARMED' })]);
      await u.svc.runForUser(USER, NOW);
      expect(u.judge.mock.calls[0][1]).toBe('FIRE');
    });

    it('a giveback repeat let through only by the verdict review time is routine; the review time replaces the 10-min cooldown', async () => {
      const t = setup();
      t.evaluate.mockReturnValue(fire('giveback-off-peak'));
      t.tickFor.mockResolvedValue(tick({ entryPrice: 100, holdingHigh: 120, ltp: 110 }));
      t.recentForTracker.mockResolvedValue([]);
      await t.svc.runForUser(USER, NOW); // first look: judged, baseline set
      expect(t.judge).toHaveBeenCalledTimes(1);
      // 16 min later, unchanged, the verdict asked for an hour: no call (the old 10-min cooldown re-asked).
      t.recentForTracker.mockResolvedValue([row(16 * MIN, { reviewInSec: 3600 }, at(16 * MIN))]);
      await t.svc.runForUser(USER, at(16 * MIN));
      expect(t.judge).toHaveBeenCalledTimes(1);
      // Its review time has passed: asked again, on the routine tier.
      t.recentForTracker.mockResolvedValue([row(16 * MIN, { reviewInSec: 600 }, at(16 * MIN))]);
      await t.svc.runForUser(USER, at(16 * MIN + 30_000));
      expect(t.judge).toHaveBeenCalledTimes(2);
      expect(t.judge.mock.calls[1][1]).toBe('HEARTBEAT');
    });
  });

  describe('news dedup per headline id (legacy news path)', () => {
    it('the same headline does not re-wake the judge; a new id does, and the delta names it', async () => {
      const t = setup();
      t.evaluate.mockReturnValue(fire('news-hit'));
      t.tickFor.mockResolvedValue(tick({ freshNewsCount: 1, freshNewsItems: [{ id: 'a', title: 'Old news' }] }));
      t.recentForTracker.mockResolvedValue([]);
      await t.svc.runForUser(USER, NOW);
      expect(t.judge).toHaveBeenCalledTimes(1);
      // Past the cap, review not due: the same id is not new.
      t.recentForTracker.mockResolvedValue([row(16 * MIN, { reviewInSec: 3600, triggeredBy: ['news-hit'] }, at(16 * MIN))]);
      await t.svc.runForUser(USER, at(16 * MIN));
      expect(t.judge).toHaveBeenCalledTimes(1);
      t.tickFor.mockResolvedValue(
        tick({ freshNewsCount: 2, freshNewsItems: [{ id: 'b', title: 'Fresh news' }, { id: 'a', title: 'Old news' }] }),
      );
      await t.svc.runForUser(USER, at(16 * MIN + 30_000));
      expect(t.judge).toHaveBeenCalledTimes(2);
      expect(t.judge.mock.calls[1][1]).toBe('FIRE');
      expect(t.buildPacket.mock.calls[1][4].since).toMatchObject({
        verdict: 'HOLD',
        reviewInSec: 3600,
        ltp: 100,
        underlyingLtp: 100,
        netPnl: 40,
        triggersThen: ['news-hit'],
        newHeadlines: ['Fresh news'],
      });
    });
  });
});

describe('SentinelCycleService — the deadline look, owner alerts and green-to-red (prod failures 2026-10-29)', () => {
  // Monday 2026-10-12 (an NSE session). IST wall clock -> Date.
  const istAt = (h: number, m: number, s = 0) => new Date(Date.UTC(2026, 9, 12, h, m, s) - 5.5 * 3_600_000);
  const MIN = 60_000;
  const fire = (...names: string[]) => ({
    fires: names.map((name) => ({ name, detail: name })),
    heartbeat: false,
    shouldEvaluate: true,
    trigger: 'FIRE' as const,
  });
  const QUIET = { fires: [], heartbeat: false, shouldEvaluate: false, trigger: null };
  const OPT = { segment: 'OPT' as const, expiry: '2026-10-29', underlyingLtp: 24000 };
  const row = (at: Date, over: Record<string, unknown> = {}) =>
    verdictRow({
      createdAt: at,
      reviewInSec: 3600,
      netPnl: 0,
      triggeredBy: ['heartbeat'],
      packet: {
        position: { ltp: 100, qty: 10, entryPrice: 100, underlyingLtp: { available: true, value: 100 } },
        money: { greenFloorArmed: false },
        macro: { realFactors: { available: false } },
      },
      ...over,
    });
  const names = (call: unknown[]) => (call[3] as Array<{ name: string }>).map((f) => f.name);
  const review = (call: unknown[]) => call[4] as { deadline?: { look: string; deadline: string; deadlineIst: string; minutesLeft: number } } | undefined;

  // The 10-min live-gap look is off here (these tests isolate the deadline look / alerts / green-to-red).
  function setup(env: Record<string, string> = {}, alerts?: OwnerAlertPort, gate: JudgeGateConfig | undefined = parseJudgeGateConfig({ SENTINEL_LIVE_MAX_GAP_MIN: '0', ...env })) {
    const t = makeSvc(
      undefined,
      undefined,
      parseRejudgeConfig({}),
      { cfg: parseFutileRejudgeConfig(env), reader: { latestSince: jest.fn().mockResolvedValue(new Map()) } },
      gate,
      alerts,
    );
    t.build.mockResolvedValue([watched('t1')]);
    t.evaluate.mockReturnValue(QUIET);
    return t;
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  afterEach(() => jest.restoreAllMocks());

  describe('the deadline look (square-off-look.ts) — JPL-EQ: looks at 13:43 and 14:44, then none before the 15:15 square-off', () => {
    it('intraday cash: a quiet tape at 15:05 still gets ONE judgement, framed as the square-off decision', async () => {
      const t = setup();
      t.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
      await t.svc.runForUser(USER, istAt(15, 4, 30));
      expect(t.judge).not.toHaveBeenCalled();

      await t.svc.runForUser(USER, istAt(15, 5, 10));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(t.judge.mock.calls[0][1]).toBe('FIRE');
      expect(names(t.buildPacket.mock.calls[0])).toEqual(['square-off-due']);
      expect(review(t.buildPacket.mock.calls[0])?.deadline).toMatchObject({ deadline: 'BROKER_SQUARE_OFF', deadlineIst: '15:15', minutesLeft: 10, look: 'FIRST' });
      expect(t.record.mock.calls[0][0].triggeredBy).toEqual(['square-off-due']);

      // Once that verdict is on record, no second deadline look — until the one final re-look at 15:10.
      t.recentForTracker.mockResolvedValue([row(istAt(15, 5, 20))]);
      await t.svc.runForUser(USER, istAt(15, 7));
      expect(t.judge).toHaveBeenCalledTimes(1);
      await t.svc.runForUser(USER, istAt(15, 10, 5));
      expect(t.judge).toHaveBeenCalledTimes(2);
      expect(review(t.buildPacket.mock.calls[1])?.deadline?.look).toBe('FINAL');
      t.recentForTracker.mockResolvedValue([row(istAt(15, 10, 20))]);
      await t.svc.runForUser(USER, istAt(15, 12));
      expect(t.judge).toHaveBeenCalledTimes(2);
    });

    it('is not dropped by the observe-only rule (cash EXIT_NOW) nor by the 15-min cap', async () => {
      const t = setup();
      // EXIT_NOW 4 min before the window: observe-only drops ordinary fires, the cap would hold anything else.
      t.recentForTracker.mockResolvedValue([row(istAt(15, 1), { verdict: 'EXIT_NOW' })]);
      t.evaluate.mockReturnValue(fire('giveback-off-peak'));
      await t.svc.runForUser(USER, istAt(15, 5, 10));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(names(t.buildPacket.mock.calls[0])).toEqual(['giveback-off-peak', 'square-off-due']);
    });

    it('F&O (an option): the session-close guard at 15:20, framed as hold-through-the-close', async () => {
      const t = setup();
      t.tickFor.mockResolvedValue(tick(OPT));
      t.recentForTracker.mockResolvedValue([row(istAt(15, 12))]);
      await t.svc.runForUser(USER, istAt(15, 19, 30));
      expect(t.judge).not.toHaveBeenCalled();
      await t.svc.runForUser(USER, istAt(15, 20, 10));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(names(t.buildPacket.mock.calls[0])).toEqual(['square-off-due']);
      expect(review(t.buildPacket.mock.calls[0])?.deadline).toMatchObject({ deadline: 'SESSION_CLOSE', deadlineIst: '15:30', look: 'FIRST' });
    });

    it('works with the cap rolled back (SENTINEL_JUDGE_GATE=false); SENTINEL_SQUARE_OFF_LOOK=false restores the old silence', async () => {
      const capOff = setup({ SENTINEL_JUDGE_GATE: 'false' });
      capOff.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
      await capOff.svc.runForUser(USER, istAt(15, 6));
      expect(capOff.judge).toHaveBeenCalledTimes(1);
      expect(review(capOff.buildPacket.mock.calls[0])?.deadline?.look).toBe('FIRST');

      const off = setup({ SENTINEL_SQUARE_OFF_LOOK: 'false' });
      off.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
      await off.svc.runForUser(USER, istAt(15, 6));
      expect(off.judge).not.toHaveBeenCalled();
    });

    it('takes the first free judge slot ahead of other fired positions that were judged longer ago', async () => {
      const t = setup();
      // a and b: MCX options (their close is 23:30) with a fresh fire, judged at 13:00; c: an NFO option inside its window.
      t.build.mockResolvedValue([watched('a', { exchange: 'MCX' }), watched('b', { exchange: 'MCX' }), watched('c', { exchange: 'NFO' })]);
      t.tickFor.mockResolvedValue(tick(OPT));
      t.recentForTracker.mockImplementation((id: string) => Promise.resolve([row(id === 'c' ? istAt(15, 12) : istAt(13, 0))]));
      t.evaluate.mockImplementation((input: { trackerId: string }) => (input.trackerId === 'c' ? QUIET : fire('volume-anomaly')));
      await t.svc.runForUser(USER, istAt(15, 20, 10));
      const judged = t.record.mock.calls.map((c) => c[0].trackerId);
      expect(judged).toHaveLength(JUDGE_CONCURRENCY);
      expect(judged).toContain('c');
    });
  });

  describe('owner alerts (SENTINEL_OWNER_ALERTS) — live cash only, fire-and-forget', () => {
    const port = () => ({ send: jest.fn().mockResolvedValue(undefined) });

    it('the square-off decision is sent with symbol, side/qty, LTP, P&L, the verdict and the minutes left', async () => {
      const alerts = port();
      const t = setup({}, alerts);
      t.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
      await t.svc.runForUser(USER, istAt(15, 5, 10));
      expect(alerts.send).toHaveBeenCalledTimes(1);
      expect(alerts.send.mock.calls[0][0]).toMatchObject({
        kind: 'square-off-decision', symbol: 'T1', exchange: 'NSE', side: 'LONG', qty: 10, ltp: 100, netPnl: 42,
        verdict: 'HOLD', confidence: 'high', reason: 'ok', minutesToSquareOff: 10, deadlineIst: '15:15',
      });
    });

    it('a live observe-only EXIT_NOW is sent at most once per position per 30 min; F&O never', async () => {
      const alerts = port();
      const t = setup({}, alerts, undefined); // no cap: every pass is judged
      t.evaluate.mockReturnValue(fire('level-break'));
      t.judge.mockResolvedValue({
        verdict: 'EXIT_NOW', confidence: 'high', thesisStatus: 'BROKEN', recoveryAvailable: false,
        reason: 'support gone\nsecond line', evidence: ['money.netPnl'], invalidationPoint: 'x', reviewIn: 60,
      });
      await t.svc.runForUser(USER, istAt(11, 0));
      await t.svc.runForUser(USER, istAt(11, 2));
      expect(alerts.send).toHaveBeenCalledTimes(1);
      expect(alerts.send.mock.calls[0][0]).toMatchObject({ kind: 'observe-only-exit', verdict: 'EXIT_NOW', reason: 'support gone' });
      await t.svc.runForUser(USER, istAt(11, 31));
      expect(alerts.send).toHaveBeenCalledTimes(2);

      const fnoAlerts = port();
      const f = setup({}, fnoAlerts, undefined);
      f.tickFor.mockResolvedValue(tick(OPT));
      f.evaluate.mockReturnValue(fire('level-break'));
      f.judge.mockResolvedValue({
        verdict: 'EXIT_NOW', confidence: 'high', thesisStatus: 'BROKEN', recoveryAvailable: false,
        reason: 'x', evidence: ['money.netPnl'], invalidationPoint: 'x', reviewIn: 60,
      });
      await f.svc.runForUser(USER, istAt(11, 0));
      expect(f.judge).toHaveBeenCalledTimes(1);
      expect(fnoAlerts.send).not.toHaveBeenCalled();
    });

    it('a throwing or rejecting alert never fails the cycle: the verdict is recorded and the failure logged', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      for (const send of [
        jest.fn(() => {
          throw new Error('boom');
        }),
        jest.fn().mockRejectedValue(new Error('telegram down')),
      ]) {
        const t = setup({}, { send });
        t.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
        const report = await t.svc.runForUser(USER, istAt(15, 5, 10));
        await flush();
        expect(report).toMatchObject({ evaluated: 1, failed: 0 });
        expect(t.record).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledTimes(1);
      }
      expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('[owner-alert] T1')).length).toBe(2);
    });

    it('paper positions get the deadline look but never an alert', async () => {
      const alerts = port();
      const t = setup({}, alerts);
      t.build.mockResolvedValue([watched('paper:T1')]);
      t.recentForTracker.mockResolvedValue([row(istAt(14, 44))]);
      await t.svc.runForUser(USER, istAt(15, 5, 10));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(names(t.buildPacket.mock.calls[0])).toEqual(['square-off-due']);
      expect(alerts.send).not.toHaveBeenCalled();
    });
  });

  describe('green-to-red (paper CRUDEOIL 2026-10-29: peaked +₹791, the giveback was capped at 14:23, closed −₹1,439)', () => {
    // An option, mid-session: entry 100 x 50, a net-green peak at 110.
    const opt = (over: Partial<TickReading> = {}) => tick({ ...OPT, qty: 50, holdingHigh: 110, holdingLow: 98, ...over });
    const optRow = (at: Date) =>
      row(at, { packet: { position: { ltp: 101, qty: 50, entryPrice: 100, underlyingLtp: { available: true, value: 24000 } }, money: { greenFloorArmed: false }, macro: { realFactors: { available: false } } } });

    it('a position that peaked net-green and is now at or below breakeven passes the cap ONCE, and says so in the log', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const t = setup();
      t.tickFor.mockResolvedValue(opt({ ltp: 99.5 }));
      t.evaluate.mockReturnValue(fire('context-factor-flip'));
      t.recentForTracker.mockResolvedValue([optRow(istAt(11, 0))]);
      await t.svc.runForUser(USER, istAt(11, 5));
      expect(t.judge).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).startsWith('[judge-gate] bypass green-to-red — T1') && String(c[0]).includes('greenToRed'))).toBe(true);

      // Judged on it: the next wake on the same peak is capped as usual — no judge-every-pass loop.
      t.recentForTracker.mockResolvedValue([optRow(istAt(11, 5))]);
      await t.svc.runForUser(USER, istAt(11, 6));
      await t.svc.runForUser(USER, istAt(11, 7));
      expect(t.judge).toHaveBeenCalledTimes(1);

      // A new peak is a new episode: green again at 112, then red again ⇒ one more pass.
      t.tickFor.mockResolvedValue(opt({ ltp: 99.5, holdingHigh: 112 }));
      await t.svc.runForUser(USER, istAt(11, 8));
      expect(t.judge).toHaveBeenCalledTimes(2);
    });

    it('a giveback-off-peak fire on a net-green peak passes the cap once even while still green', async () => {
      const t = setup();
      t.tickFor.mockResolvedValue(opt({ ltp: 104 }));
      t.evaluate.mockReturnValue(fire('giveback-off-peak', 'news-hit'));
      t.recentForTracker.mockResolvedValue([optRow(istAt(11, 0))]);
      await t.svc.runForUser(USER, istAt(11, 5));
      expect(t.judge).toHaveBeenCalledTimes(1);
      t.recentForTracker.mockResolvedValue([optRow(istAt(11, 5))]);
      t.tickFor.mockResolvedValue(opt({ ltp: 103 }));
      await t.svc.runForUser(USER, istAt(11, 6));
      expect(t.judge).toHaveBeenCalledTimes(1);
    });

    it('never-green peaks and SENTINEL_GREEN_TO_RED_BYPASS=false keep the cap', async () => {
      const never = setup();
      // A peak of 100.2 on entry 100 never cleared the charges.
      never.tickFor.mockResolvedValue(opt({ ltp: 99.5, holdingHigh: 100.2 }));
      never.evaluate.mockReturnValue(fire('giveback-off-peak'));
      never.recentForTracker.mockResolvedValue([optRow(istAt(11, 0))]);
      await never.svc.runForUser(USER, istAt(11, 5));
      expect(never.judge).not.toHaveBeenCalled();

      const off = setup({ SENTINEL_GREEN_TO_RED_BYPASS: 'false' });
      off.tickFor.mockResolvedValue(opt({ ltp: 99.5 }));
      off.evaluate.mockReturnValue(fire('giveback-off-peak'));
      off.recentForTracker.mockResolvedValue([optRow(istAt(11, 0))]);
      await off.svc.runForUser(USER, istAt(11, 5));
      expect(off.judge).not.toHaveBeenCalled();
    });
  });
});
