import type { ReadingStoredEvent } from '../../message-reader/services/message-reader.service';
import { parseDeskManagerConfig } from '../desk-manager.config';
import { DeskWakeListener } from './desk-wake.listener';

const T0 = new Date('2026-12-23T05:00:00Z'); // 10:30 IST

function make(env: Record<string, string> = {}, open: string[] = ['TCS'], stored: unknown[] = []) {
  const cfg = parseDeskManagerConfig({ DESK_MANAGER: 'live', HUB_OWNER_USER_ID: 'owner', ...env });
  const runner = { wake: jest.fn() };
  const positions = { openPositions: jest.fn(async () => open.map((underlying) => ({ underlying }))) };
  let onChange: ((u: string, c: { opened: number; closed: number }) => void) | null = null;
  const off = jest.fn();
  const trackers = { onOpenSetChanged: jest.fn((fn: typeof onChange) => ((onChange = fn), off)) };
  const events = { record: jest.fn(), restore: jest.fn(async () => stored) };
  const l = new DeskWakeListener(runner as never, cfg, positions as never, trackers as never, events as never);
  let now = T0;
  l.now = () => now;
  l.onModuleInit();
  return {
    l, runner, positions, off, events,
    reasons: () => runner.wake.mock.calls.map((c) => c[0]),
    setNow: (d: Date) => void (now = d),
    openSet: (u: string, c: { opened: number; closed: number }) => onChange?.(u, c),
  };
}
const verdict = (over: Record<string, unknown> = {}) => ({ userId: 'owner', trackerId: 't1', symbol: 'TCS', verdict: 'EXIT_NOW', netPnl: -500, ...over });
const reading = (over: Partial<ReadingStoredEvent> = {}, claim: Record<string, unknown> = {}) =>
  ({
    messageId: 'm1', channelId: 'c1', postedAt: T0, readAt: T0, status: 'READ', kind: 'INFO', scope: null, summary: null, postText: '',
    claims: [{ text: 'x', subject: 'TCS', bias: 'BEAR', horizon: 'TODAY', verdict: 'CONFIRMED', evidence: [], claimType: 'DIRECTION', ...claim }],
    ...over,
  }) as unknown as ReadingStoredEvent;

describe('DeskWakeListener', () => {
  it('a trade opening and a trade closing each wake the manager', () => {
    const t = make();
    t.openSet('owner', { opened: 1, closed: 0 });
    t.openSet('owner', { opened: 0, closed: 1 });
    expect(t.reasons()).toEqual(['tracker_opened', 'tracker_closed']);
  });

  it("another user's trades and verdicts never wake the owner's desk", () => {
    const t = make();
    t.openSet('someone', { opened: 1, closed: 1 });
    t.l.onVerdict(verdict({ userId: 'someone' }));
    t.l.onTakeSkipped({ userId: 'someone', decisionId: 'd', reason: 'risk_manager' });
    expect(t.reasons()).toEqual([]);
  });

  it('an AI exit wakes once per trade, not on every repeated EXIT_NOW', () => {
    const t = make();
    for (let i = 0; i < 72; i++) t.l.onVerdict(verdict());
    t.l.onVerdict(verdict({ trackerId: 't2' }));
    expect(t.reasons()).toEqual(['sentinel_exit', 'sentinel_exit']);
  });

  it('a HOLD in loss wakes once per trade; a HOLD in profit does not', () => {
    const t = make();
    t.l.onVerdict(verdict({ verdict: 'HOLD', netPnl: 900 }));
    expect(t.reasons()).toEqual([]);
    t.l.onVerdict(verdict({ verdict: 'HOLD', netPnl: -100 }));
    t.l.onVerdict(verdict({ verdict: 'HOLD', netPnl: -200 }));
    expect(t.reasons()).toEqual(['sentinel_hold_loss']);
  });

  it('a new IST day forgets what already woke the manager', () => {
    const t = make();
    t.l.onVerdict(verdict());
    t.setNow(new Date(T0.getTime() + 24 * 3600_000));
    t.l.onVerdict(verdict());
    expect(t.reasons()).toEqual(['sentinel_exit', 'sentinel_exit']);
  });

  it('an approved signal that was not placed wakes the manager', () => {
    const t = make();
    t.l.onTakeSkipped({ userId: 'owner', decisionId: 'd1', reason: 'risk_manager' });
    expect(t.reasons()).toEqual(['judge_take_skipped']);
  });

  it('a loss limit starting to block wakes once per limit, whatever the numbers', () => {
    const t = make();
    t.l.onGuardBlocked({ userId: 'owner', source: 'signal', reasons: ['day loss ₹8100 ≥ ₹8000'] });
    t.l.onGuardBlocked({ userId: 'owner', source: 'signal', reasons: ['day loss ₹8500 ≥ ₹8000'] });
    t.l.onGuardBlocked({ userId: 'owner', source: 'signal', reasons: ['day loss ₹8500 ≥ ₹8000', '3 losers in a row ≥ 3'] });
    expect(t.reasons()).toEqual(['guard_change', 'guard_change']);
  });

  it("the manager's own blocked open, or a pause already known, does not wake it", () => {
    const t = make();
    t.l.onGuardBlocked({ userId: 'owner', source: 'manager', reasons: ['day loss ₹8100 ≥ ₹8000'] });
    t.l.onGuardBlocked({ userId: 'owner', source: 'signal', reasons: ['paused (all) until 2026-12-23T07:00:00.000Z'] });
    expect(t.reasons()).toEqual([]);
  });

  it('HIGH news wakes once per story', () => {
    const t = make();
    const evt = { clusterId: 'n1' } as never;
    t.l.onHighNews(evt);
    t.l.onHighNews(evt);
    expect(t.reasons()).toEqual(['news_high']);
  });

  it('a checked claim about an open position wakes; one about anything else does not', async () => {
    const t = make();
    await t.l.onReading(reading({}, { subject: 'INFY' }));
    await t.l.onReading(reading({}, { verdict: 'UNCLEAR' }));
    expect(t.reasons()).toEqual([]);
    await t.l.onReading(reading());
    await t.l.onReading(reading({ messageId: 'm2' }));
    expect(t.reasons()).toEqual(['claim_on_open']);
  });

  it('positions are read only for a post with a checked claim on an instrument', async () => {
    const t = make();
    await t.l.onReading(reading({}, { subject: 'MARKET' }));
    await t.l.onReading(reading({ claims: [] }));
    expect(t.positions.openPositions).not.toHaveBeenCalled();
  });

  it('a failed position read never escapes', async () => {
    const t = make();
    t.positions.openPositions.mockRejectedValueOnce(new Error('db down'));
    await expect(t.l.onReading(reading())).resolves.toBeUndefined();
    expect(t.reasons()).toEqual([]);
  });

  it('a CALL still wakes at once and never uses the daily event allowance', async () => {
    const t = make({ DESK_EVENT_WAKES_MAX: '1' });
    for (let i = 0; i < 5; i++) await t.l.onReading(reading({ kind: 'CALL', messageId: `m${i}` }));
    t.l.onVerdict(verdict());
    expect(t.reasons()).toEqual(['reading_call', 'reading_call', 'reading_call', 'reading_call', 'reading_call', 'sentinel_exit']);
  });

  it('event wakes stop at the daily allowance (default 300), claims at a quarter of it', async () => {
    const t = make({}, Array.from({ length: 100 }, (_, i) => `S${i}`));
    for (let i = 0; i < 100; i++) await t.l.onReading(reading({ messageId: `m${i}` }, { subject: `S${i}` }));
    expect(t.reasons()).toHaveLength(75);
    for (let i = 0; i < 400; i++) t.l.onVerdict(verdict({ trackerId: `t${i}` }));
    expect(t.reasons()).toHaveLength(300);
  });

  it('DESK_EVENT_WAKES_MAX=0 switches the event wakes off', () => {
    const t = make({ DESK_EVENT_WAKES_MAX: '0' });
    t.openSet('owner', { opened: 1, closed: 0 });
    t.l.onVerdict(verdict());
    expect(t.reasons()).toEqual([]);
  });

  it('records the facts of an event once, also when the allowance is used up', () => {
    const t = make({ DESK_EVENT_WAKES_MAX: '1' });
    t.l.onVerdict(verdict());
    t.l.onVerdict(verdict());
    t.l.onVerdict(verdict({ trackerId: 't2' }));
    t.l.onVerdict(verdict({ trackerId: 't2' }));
    expect(t.reasons()).toEqual(['sentinel_exit']);
    expect(t.events.record.mock.calls).toEqual([
      ['sentinel_exit', 't1', { symbol: 'TCS', netPnl: -500 }, T0],
      ['sentinel_exit', 't2', { symbol: 'TCS', netPnl: -500 }, T0],
    ]);
  });

  it('after a restart, what already woke the manager today does not wake it again and the allowance continues', async () => {
    const t = make({ DESK_EVENT_WAKES_MAX: '3' }, ['TCS'], [
      { kind: 'sentinel_exit', key: 't1' },
      { kind: 'tracker_opened', key: null },
      { kind: 'reading_call', key: 'm1' },
    ]);
    await new Promise((r) => setImmediate(r));
    t.l.onVerdict(verdict());
    expect(t.reasons()).toEqual([]);
    t.l.onVerdict(verdict({ trackerId: 't2' }));
    t.l.onVerdict(verdict({ trackerId: 't3' }));
    expect(t.reasons()).toEqual(['sentinel_exit']);
  });

  it('unsubscribes from the tracker on shutdown', () => {
    const t = make();
    t.l.onModuleDestroy();
    expect(t.off).toHaveBeenCalled();
  });
});
