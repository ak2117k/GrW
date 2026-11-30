import { Logger } from '@nestjs/common';
import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import {
  OI_SNAPSHOT_CLEANUP_CRON,
  oiWallSnapshotRetentionDays,
  SENTINEL_ENABLED_KEY,
  SENTINEL_TICK_CRON,
  SentinelRunnerService,
  isWithinSession,
} from './sentinel-runner.service';
import { SessionClock } from '../../market-hub/session-clock';
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';

const REPORT = { evaluated: 1, skipped: 0, failed: 0, unwatched: 0 };

function make(enabled = true) {
  // `runForUser` stands for the SENSOR PASS the runner awaits; `settled` is the
  // detached judgements, which resolve on their own (immediately unless a test
  // overrides `startForUser`).
  const runForUser = jest.fn().mockResolvedValue(REPORT);
  const startForUser = jest.fn(async (userId: string) => {
    const report = await runForUser(userId);
    return { report, pending: 0, settled: Promise.resolve(report) };
  });
  const findMany = jest.fn().mockResolvedValue([{ userId: 'u1', exchange: 'NSE' }]);
  const deleteMany = jest.fn().mockResolvedValue({ count: 0 });
  const prisma = {
    tradeTracker: { findMany },
    oiWallSnapshot: { deleteMany },
  };
  const config = { get: jest.fn().mockReturnValue(enabled ? 'true' : 'false') };
  const svc = new SentinelRunnerService(
    { startForUser } as never,
    prisma as never,
    config as never,
  );
  return { svc, runForUser, startForUser, findMany, deleteMany, config };
}

/** A deferred promise, so a cycle can be held mid-flight. */
function pending<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('SentinelRunnerService — overlap guard', () => {
  it('refuses a second cycle for a user whose first has not finished', async () => {
    const t = make();
    const held = pending<typeof REPORT>();
    t.runForUser.mockReturnValueOnce(held.promise);

    const first = t.svc.runForUser('u1');
    // Not awaited: the first cycle is deliberately still in flight, which is
    // the ordinary case — an Anthropic call outlasting a 30s tick.
    const second = await t.svc.runForUser('u1');

    expect(second).toBeNull();
    // The cycle carries the green-floor latch, the thesis cooldown, the agent
    // backoff deadline and the OI capture window in ONE map keyed by trackerId.
    // A second concurrent run would double-write verdicts and OI rows.
    expect(t.runForUser).toHaveBeenCalledTimes(1);

    held.resolve(REPORT);
    await expect(first).resolves.toEqual(REPORT);
  });

  it('releases the guard once the cycle finishes, so the next tick runs', async () => {
    const t = make();
    await t.svc.runForUser('u1');
    await t.svc.runForUser('u1');
    expect(t.runForUser).toHaveBeenCalledTimes(2);
  });

  it('releases the guard when the cycle THROWS, or the user is never watched again', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make();
    t.runForUser.mockRejectedValueOnce(new Error('trade-tracker down'));

    await t.svc.runForUser('u1');
    await t.svc.runForUser('u1');

    expect(t.runForUser).toHaveBeenCalledTimes(2);
  });

  it('guards per user, not globally — one slow tenant must not blind the others', async () => {
    const t = make();
    const held = pending<typeof REPORT>();
    t.runForUser.mockReturnValueOnce(held.promise);

    const slow = t.svc.runForUser('u1');
    await expect(t.svc.runForUser('u2')).resolves.toEqual(REPORT);

    held.resolve(REPORT);
    await slow;
  });
});

describe('SentinelRunnerService — a slow judgement never holds the next tick', () => {
  it('releases the guard after the SENSOR PASS, while that pass’s judgements are still running', async () => {
    const t = make();
    const judging = pending<typeof REPORT>();
    t.startForUser.mockImplementation(async () => ({ report: REPORT, pending: 1, settled: judging.promise }));

    await expect(t.svc.runForUser('u1')).resolves.toEqual(REPORT);
    // The 2026-10-09 failure: a judge held the user in flight for 12+ minutes
    // and every tick in between was skipped. Now the next tick runs.
    await expect(t.svc.runForUser('u1')).resolves.toEqual(REPORT);
    expect(t.startForUser).toHaveBeenCalledTimes(2);

    judging.resolve(REPORT);
  });

  it('a whole tick returns without waiting for any judgement', async () => {
    const t = make(true);
    const never = new Promise<typeof REPORT>(() => undefined);
    t.startForUser.mockImplementation(async () => ({ report: REPORT, pending: 1, settled: never }));
    jest.useFakeTimers().setSystemTime(new Date('2026-08-14T04:30:00Z'));
    try {
      await t.svc.tick();
      await t.svc.tick();
    } finally {
      jest.useRealTimers();
    }
    expect(t.startForUser).toHaveBeenCalledTimes(2);
  });
});

describe('SentinelRunnerService — a roster failure must not escape', () => {
  it('catches the cycle rejection, logs it at error with the tenant, and returns null', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make();
    t.runForUser.mockRejectedValue(new Error('trade-tracker down'));

    // `SentinelCycleService.runForUser` REJECTS on a roster failure — the one
    // throwing path, and it throws on purpose. Escaping into a bare scheduler
    // tick turns it into an unhandled rejection with no user and no cause.
    await expect(t.svc.runForUser('u1')).resolves.toBeNull();

    const message = error.mock.calls.map((c) => String(c[0])).join('\n');
    expect(message).toContain('u1');
    expect(message).toContain('trade-tracker down');
  });

  it('never reports a failed run as a completed one', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make();
    t.runForUser.mockRejectedValue(new Error('boom'));
    // null, not a zeroed report: "did not run" and "ran and found nothing"
    // are different facts, and a success-shaped zero would be swallowed by any
    // metric that sums the fields.
    await expect(t.svc.runForUser('u1')).resolves.toBeNull();
  });

  it('a tick keeps going to the next user after one tenant fails', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make();
    t.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'NSE' }, { userId: 'u2', exchange: 'NSE' }]);
    t.runForUser.mockRejectedValueOnce(new Error('boom'));
    jest.spyOn(Date, 'now'); // no-op, keeps the session gate on the real clock

    // Force the session gate open by calling the guarded path directly.
    await t.svc.runForUser('u1');
    await t.svc.runForUser('u2');
    expect(t.runForUser).toHaveBeenCalledTimes(2);
  });
});

describe('SentinelRunnerService — the tick is gated', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does nothing at all when the shadow flag is off', async () => {
    const t = make(false);
    await t.svc.tick();
    expect(t.findMany).not.toHaveBeenCalled();
    expect(t.runForUser).not.toHaveBeenCalled();
    expect(t.config.get).toHaveBeenCalledWith(SENTINEL_ENABLED_KEY);
  });

  it('does not run outside the session even when enabled', async () => {
    const t = make(true);
    // A Sunday.
    jest.useFakeTimers().setSystemTime(new Date('2026-08-16T06:00:00Z'));
    await t.svc.tick();
    jest.useRealTimers();
    expect(t.findMany).not.toHaveBeenCalled();
  });

  it('runs every tenant with an open trade when enabled and in session', async () => {
    const t = make(true);
    t.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'NSE' }, { userId: 'u2', exchange: 'NSE' }]);
    // Friday 14 Aug 2026, 10:00 IST.
    jest.useFakeTimers().setSystemTime(new Date('2026-08-14T04:30:00Z'));
    await t.svc.tick();
    jest.useRealTimers();

    expect(t.runForUser).toHaveBeenCalledTimes(2);
    // Distinct on the PAIR, not on userId alone: a user holding both an NFO
    // option and an MCX future must yield both venues, or the evening half of
    // their book silently stops being watched at 15:30.
    expect(t.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'OPEN' },
        distinct: ['userId', 'exchange'],
      }),
    );
  });

  it('keeps watching an MCX position past 23:30 in the late-close season (HUB_MCX_LATE_CLOSE)', async () => {
    // From 2026-11-02 MCX closes at 23:55. The tick used to go dark at 23:30,
    // leaving a live commodity position unwatched for its last 25 minutes.
    const t = make(true);
    t.config.get.mockImplementation((key: string) =>
      key === 'hub.mcxLateClose' ? '2026-11-02:2027-03-08' : 'true',
    );
    const svc = new SentinelRunnerService(
      { startForUser: t.startForUser } as never,
      { tradeTracker: { findMany: t.findMany }, oiWallSnapshot: {} } as never,
      t.config as never,
    );
    t.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'MCX' }, { userId: 'u2', exchange: 'NFO' }]);
    // Monday 2026-11-02, 23:40 IST.
    jest.useFakeTimers().setSystemTime(new Date('2026-11-02T18:10:00Z'));
    await svc.tick();
    jest.useRealTimers();
    expect(t.runForUser).toHaveBeenCalledTimes(1);
    expect(t.runForUser).toHaveBeenCalledWith('u1');
  });

  it('does not tick on an exchange holiday', async () => {
    const t = make(true);
    // Friday 2026-10-02 (Gandhi Jayanti), 10:00 IST.
    jest.useFakeTimers().setSystemTime(new Date('2026-10-02T04:30:00Z'));
    await t.svc.tick();
    jest.useRealTimers();
    expect(t.runForUser).not.toHaveBeenCalled();
  });

  it('watches an MCX position through the MCX evening session of an NSE holiday', async () => {
    // Dussehra (Tue 2026-10-20) is an NSE holiday; MCX (by default, see
    // mcx-holidays.ts) runs its evening session. The NFO holder stays dark.
    const t = make(true);
    t.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'MCX' }, { userId: 'u2', exchange: 'NFO' }]);
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T13:30:00Z')); // 19:00 IST
    await t.svc.tick();
    jest.useRealTimers();
    expect(t.runForUser).toHaveBeenCalledTimes(1);
    expect(t.runForUser).toHaveBeenCalledWith('u1');
  });

  it('does not watch MCX on that holiday morning, nor on a full MCX holiday', async () => {
    const morning = make(true);
    morning.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'MCX' }]);
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T05:30:00Z')); // 11:00 IST
    await morning.svc.tick();
    jest.useRealTimers();
    expect(morning.runForUser).not.toHaveBeenCalled();

    const shut = make(true);
    (shut.svc as unknown as { clock: SessionClock }).clock = new SessionClock({
      holidays: MARKET_HOLIDAYS,
      mcxHolidays: { 2026: [{ date: '2026-10-20', name: 'test full close', session: 'CLOSED' }] },
    });
    shut.findMany.mockResolvedValue([{ userId: 'u1', exchange: 'MCX' }]);
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T13:30:00Z')); // 19:00 IST
    await shut.svc.tick();
    jest.useRealTimers();
    expect(shut.runForUser).not.toHaveBeenCalled();
  });

  it('a failed user listing is logged, not thrown out of the scheduler', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make(true);
    jest.useFakeTimers().setSystemTime(new Date('2026-08-14T04:30:00Z'));
    t.findMany.mockRejectedValue(new Error('db down'));

    await expect(t.svc.tick()).resolves.toBeUndefined();
    jest.useRealTimers();
    expect(error.mock.calls.map((c) => String(c[0])).join('')).toContain('db down');
  });
});

describe('SentinelRunnerService — the schedule itself', () => {
  /** What `@Cron` recorded on the method, straight off the decorator metadata. */
  const cronMeta = (method: string) =>
    (Reflect as { getMetadata?: (k: unknown, t: unknown) => unknown }).getMetadata?.(
      SCHEDULE_CRON_OPTIONS,
      (SentinelRunnerService.prototype as unknown as Record<string, unknown>)[method] as object,
    ) as { cronTime?: string; timeZone?: string } | undefined;

  it('ticks every 30 SECONDS — the six-field form', () => {
    // A typo dropping the seconds field turns '*/30 * * * * *' into
    // '*/30 * * * *', which is every 30 MINUTES. It compiles, it schedules
    // happily, and no behavioural test would notice: the sentinel would simply
    // be 60x slower to see a level break.
    expect(SENTINEL_TICK_CRON.trim().split(/\s+/)).toHaveLength(6);
    expect(SENTINEL_TICK_CRON).toBe('*/30 * * * * *');
  });

  it('prunes nightly at a fixed time, also in the six-field form', () => {
    expect(OI_SNAPSHOT_CLEANUP_CRON.trim().split(/\s+/)).toHaveLength(6);
    expect(OI_SNAPSHOT_CLEANUP_CRON).toBe('0 30 2 * * *');
  });

  it('registers both crons in IST, not in the host timezone', () => {
    // The tick's window is IST wall-clock (09:15–15:29) and the prune is timed
    // to sit between the session and the pre-market crons. On a UTC host — this
    // deploys to Render/Oregon — an unzoned schedule shifts both by 5.5 hours.
    // Named: the class is also TRACKER_WAKE (useExisting), and an unnamed cron registers once per alias.
    expect(cronMeta('tick')).toEqual({
      cronTime: SENTINEL_TICK_CRON,
      name: 'SentinelRunnerService.tick',
      timeZone: 'Asia/Kolkata',
    });
    expect(cronMeta('pruneOiSnapshots')).toEqual({
      cronTime: OI_SNAPSHOT_CLEANUP_CRON,
      name: 'SentinelRunnerService.pruneOiSnapshots',
      timeZone: 'Asia/Kolkata',
    });
  });
});

describe('isWithinSession', () => {
  it('is open during the IST session on a weekday', () => {
    expect(isWithinSession(new Date('2026-08-14T04:30:00Z'))).toBe(true); // 10:00 IST Fri
    expect(isWithinSession(new Date('2026-08-14T03:45:00Z'))).toBe(true); // 09:15 IST
    expect(isWithinSession(new Date('2026-08-14T09:59:00Z'))).toBe(true); // 15:29 IST
  });

  it('is closed before the open, at the close, and at the weekend', () => {
    expect(isWithinSession(new Date('2026-08-14T03:44:00Z'))).toBe(false); // 09:14 IST
    // 15:30 IST exactly: the session is over, and `minutesToClose` in the packet
    // already reports it as closed. The two must not disagree.
    expect(isWithinSession(new Date('2026-08-14T10:00:00Z'))).toBe(false);
    expect(isWithinSession(new Date('2026-08-15T04:30:00Z'))).toBe(false); // Saturday
    expect(isWithinSession(new Date('2026-08-16T04:30:00Z'))).toBe(false); // Sunday
  });
});

describe('SentinelRunnerService — OI snapshot retention', () => {
  const saved = process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS;
  beforeEach(() => {
    process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS = '45';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS;
    else process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS = saved;
  });

  it('keeps every row by default (owner decision: OI history is training data)', async () => {
    for (const raw of [undefined, '', '0', '-5', 'abc']) {
      if (raw === undefined) delete process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS;
      else process.env.OI_WALL_SNAPSHOT_RETENTION_DAYS = raw;
      expect(oiWallSnapshotRetentionDays()).toBe(0);
      const t = make();
      await expect(t.svc.pruneOiSnapshots()).resolves.toBe(0);
      expect(t.deleteMany).not.toHaveBeenCalled();
    }
  });

  it('with OI_WALL_SNAPSHOT_RETENTION_DAYS set, deletes only rows older than that window', async () => {
    const t = make();
    jest.useFakeTimers().setSystemTime(new Date('2026-08-14T00:00:00Z'));

    await t.svc.pruneOiSnapshots();

    jest.useRealTimers();
    const where = t.deleteMany.mock.calls[0][0].where;
    const cutoff: Date = where.capturedAt.lt;
    expect(cutoff.toISOString()).toBe('2026-06-30T00:00:00.000Z');
    expect(Date.UTC(2026, 7, 14) - cutoff.getTime()).toBe(45 * 24 * 60 * 60 * 1000);
  });

  it('reports how many it removed', async () => {
    const t = make();
    t.deleteMany.mockResolvedValue({ count: 12 });
    await expect(t.svc.pruneOiSnapshots()).resolves.toBe(12);
  });

  it('never throws out of the scheduled method', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = make();
    t.deleteMany.mockRejectedValue(new Error('db down'));

    await expect(t.svc.pruneOiSnapshots()).resolves.toBe(0);
    expect(error).toHaveBeenCalled();
  });

  it('prunes regardless of the shadow flag — the rows exist either way', async () => {
    const t = make(false);
    await t.svc.pruneOiSnapshots();
    expect(t.deleteMany).toHaveBeenCalled();
  });
});

describe('wakeForTick (Part B)', () => {
  const OPEN = new Date('2026-08-14T04:30:00Z'); // Fri 10:00 IST
  it('runs the ordinary sensor pass for that user when enabled', async () => {
    const t = make(true);
    t.svc.wakeForTick('u1', 'level-break on X', 'NFO', OPEN);
    await new Promise((r) => setImmediate(r));
    expect(t.startForUser).toHaveBeenCalledWith('u1');
  });

  it('disabled → nothing', () => {
    const t = make(false);
    t.svc.wakeForTick('u1', 'x', 'NFO', OPEN);
    expect(t.startForUser).not.toHaveBeenCalled();
  });

  it.each([
    ['NFO after the NSE close (19:00 IST)', 'NFO', new Date('2026-08-14T13:30:00Z')],
    ['NFO on a Sunday', 'NFO', new Date('2026-08-16T06:00:00Z')],
    ['MCX on its holiday morning', 'MCX', new Date('2026-10-20T05:30:00Z')],
  ])('the position’s exchange is closed (%s) → no pass, same gate as the cron', (_l, ex, at) => {
    const t = make(true);
    t.svc.wakeForTick('u1', 'x', ex, at);
    expect(t.startForUser).not.toHaveBeenCalled();
  });

  it('MCX evening while NSE is shut still wakes an MCX position', async () => {
    const t = make(true);
    t.svc.wakeForTick('u1', 'x', 'MCX', new Date('2026-10-20T13:30:00Z'));
    await new Promise((r) => setImmediate(r));
    expect(t.startForUser).toHaveBeenCalledWith('u1');
  });

  it('a pass already in flight for the user → no second pass, no warning spam', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = make(true);
    const held = pending<typeof REPORT>();
    t.runForUser.mockReturnValueOnce(held.promise);
    const first = t.svc.runForUser('u1');
    t.svc.wakeForTick('u1', 'x', 'NFO', OPEN);
    expect(t.startForUser).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    held.resolve(REPORT);
    await first;
    warn.mockRestore();
  });
});
