import { readFileSync } from 'fs';
import { join } from 'path';
import type { EventRiskShadowFilter, EventRiskShadowInput, EventRiskShadowRow } from '../domain/news-engine.types';
import type { RiskEvent } from './event-risk';
import {
  EventRiskShadowService,
  PrismaEventRiskSource,
  type EventRiskEntry,
  type EventRiskOutcome,
  type EventRiskSource,
} from './event-risk-shadow.service';

const ist = (s: string) => new Date(`${s}:00+05:30`);
const MPC: RiskEvent = { id: 'mpc', kind: 'rbi_mpc', scope: 'market', key: 'IN', title: 'RBI MPC', startsAt: ist('2026-12-04T10:00'), allDay: false, impact: 'high' };
const NOW = ist('2026-12-03T14:00');

class FakeRepo {
  rows: EventRiskShadowRow[] = [];
  async recordEventRiskShadow(i: EventRiskShadowInput): Promise<EventRiskShadowRow> {
    const hit = this.rows.find((r) => r.decisionRef === i.decisionRef && r.underlying === i.underlying);
    if (hit) return hit;
    const row: EventRiskShadowRow = { id: `s${this.rows.length + 1}`, at: i.at, underlying: i.underlying, eventId: i.eventId ?? null, decisionRef: i.decisionRef, wouldBlock: i.wouldBlock, outcomePnl: null, outcomeAt: null };
    this.rows.push(row);
    return row;
  }
  async listEventRiskShadow(f: EventRiskShadowFilter = {}): Promise<EventRiskShadowRow[]> {
    return this.rows.filter((r) => (!f.since || r.at >= f.since) && (!f.pendingOutcome || r.outcomeAt === null));
  }
  async setEventRiskOutcome(id: string, pnl: number | null, at: Date): Promise<EventRiskShadowRow> {
    const r = this.rows.find((x) => x.id === id)!;
    r.outcomePnl = pnl;
    r.outcomeAt = at;
    return r;
  }
}

class FakeSource implements EventRiskSource {
  entries: EventRiskEntry[] = [];
  events: RiskEvent[] = [MPC];
  outcomes = new Map<string, EventRiskOutcome>();
  calls = 0;
  async entriesSince(): Promise<EventRiskEntry[]> {
    this.calls++;
    return this.entries;
  }
  async highImpactEvents(): Promise<RiskEvent[]> {
    this.calls++;
    return this.events;
  }
  async outcomeOf(ref: string): Promise<EventRiskOutcome> {
    this.calls++;
    return this.outcomes.get(ref) ?? { status: 'pending' };
  }
}

const make = (mode: 'off' | 'shadow' | 'on', source = new FakeSource(), repo = new FakeRepo()) => ({
  svc: new EventRiskShadowService(mode, repo as never, source, () => NOW),
  source,
  repo,
});

describe('EventRiskShadowService', () => {
  it('mode off: reads nothing, writes nothing', async () => {
    const { svc, source, repo } = make('off');
    source.entries = [{ ref: 'desk-open:d1', at: ist('2026-12-03T11:00'), underlying: 'NIFTY' }];
    const r = await svc.tick(NOW);
    expect(r).toEqual({ recorded: 0, wouldBlock: 0, outcomes: 0, errors: 0 });
    expect(source.calls).toBe(0);
    expect(repo.rows).toHaveLength(0);
  });

  it('shadow: records every desk OPEN / signal entry with would_block, inside the window or not', async () => {
    const { svc, source, repo } = make('shadow');
    source.entries = [
      { ref: 'desk-open:d1', at: ist('2026-12-03T11:00'), underlying: 'NIFTY' },
      { ref: 'signal-take:s1', at: ist('2026-12-03T12:00'), underlying: 'GOLD' },
      { ref: 'signal-paper:s2', at: ist('2026-12-02T12:00'), underlying: 'BANKNIFTY' },
    ];
    const r = await svc.tick(NOW);
    expect(r.recorded).toBe(3);
    expect(r.wouldBlock).toBe(1);
    expect(repo.rows.map((x) => [x.decisionRef, x.wouldBlock, x.eventId])).toEqual([
      ['desk-open:d1', true, 'mpc'],
      ['signal-take:s1', false, null],
      ['signal-paper:s2', false, null],
    ]);
  });

  it('a second tick does not re-record known refs', async () => {
    const { svc, source, repo } = make('shadow');
    source.entries = [{ ref: 'desk-open:d1', at: ist('2026-12-03T11:00'), underlying: 'NIFTY' }];
    await svc.tick(NOW);
    const r2 = await svc.tick(NOW);
    expect(r2.recorded).toBe(0);
    expect(repo.rows).toHaveLength(1);
  });

  it('fills outcome_pnl from the realised P&L once the trade is closed; pending stays null', async () => {
    const { svc, source, repo } = make('shadow');
    source.entries = [
      { ref: 'desk-open:d1', at: ist('2026-12-03T11:00'), underlying: 'NIFTY' },
      { ref: 'signal-take:s1', at: ist('2026-12-03T11:30'), underlying: 'BANKNIFTY' },
    ];
    await svc.tick(NOW);
    source.outcomes.set('desk-open:d1', { status: 'done', pnl: -1850, at: ist('2026-12-03T15:10') });
    const r = await svc.tick(NOW);
    expect(r.outcomes).toBe(1);
    expect(repo.rows[0]).toMatchObject({ outcomePnl: -1850, outcomeAt: ist('2026-12-03T15:10') });
    expect(repo.rows[1]).toMatchObject({ outcomePnl: null, outcomeAt: null });
  });

  it('never throws: a failing source or repo is counted, not raised (shadow can never block or delay an order)', async () => {
    const source = new FakeSource();
    source.entriesSince = async () => {
      throw new Error('db down');
    };
    source.outcomeOf = async () => {
      throw new Error('db down');
    };
    const repo = new FakeRepo();
    repo.rows.push({ id: 'x', at: ist('2026-12-03T10:00'), underlying: 'NIFTY', eventId: 'mpc', decisionRef: 'desk-open:old', wouldBlock: true, outcomePnl: null, outcomeAt: null });
    const { svc } = make('shadow', source, repo);
    const r = await svc.tick(NOW);
    expect(r.errors).toBeGreaterThanOrEqual(2);
    await expect(svc.onTick()).resolves.toBeUndefined();
  });

  it('has no handle on any order path: the file imports no order/execution code and the source only SELECTs', () => {
    const text = readFileSync(join(__dirname, 'event-risk-shadow.service.ts'), 'utf8');
    expect(text).not.toMatch(/import[^;]*(signal-trader\/services|trade-execution|desk-actions|order|broker)/i);
    const sqlVerbs = text.match(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\s+(INTO|FROM|TABLE)?\s*"?[a-z_]+/gi) ?? [];
    expect(sqlVerbs).toEqual([]);
    expect(text).not.toMatch(/\$executeRaw/);
  });

  it('PrismaEventRiskSource maps refs to outcomes from the closed trade (signal TAKE via tracker, desk refused → no trade)', async () => {
    const queries: string[] = [];
    const answers: unknown[][] = [
      [{ order_status: 'FILLED', order_at: ist('2026-12-03T11:00'), tracker_status: 'CLOSED', pnl: 420.5, exit_at: ist('2026-12-03T13:00') }],
      [{ status: 'REFUSED', updated_at: ist('2026-12-03T11:01'), trade_status: null, trade_pnl: null, trade_exit: null, order_status: null, tracker_status: null, tracker_pnl: null, tracker_exit: null }],
      [],
    ];
    const prisma = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        queries.push(strings.join('?'));
        return answers.shift() ?? [];
      },
    };
    const src = new PrismaEventRiskSource(prisma as never);
    expect(await src.outcomeOf('signal-take:s1')).toEqual({ status: 'done', pnl: 420.5, at: ist('2026-12-03T13:00') });
    expect(await src.outcomeOf('desk-open:d1')).toEqual({ status: 'done', pnl: null, at: ist('2026-12-03T11:01') });
    expect(await src.outcomeOf('signal-paper:s2')).toEqual({ status: 'pending', trade: false });
    expect(await src.outcomeOf('weird:zz')).toEqual({ status: 'done', pnl: null, at: expect.any(Date) });
    expect(queries.every((q) => /^\s*SELECT/i.test(q))).toBe(true);
  });
});

describe('EventRiskShadowService review round 1', () => {
  it('a row with no trade 14 days after the entry is closed with null P&L; one with an open trade stays pending', async () => {
    const source = new FakeSource();
    const repo = new FakeRepo();
    const old = new Date(NOW.getTime() - 15 * 86_400_000);
    repo.rows.push(
      { id: 'a', at: old, underlying: 'NIFTY', eventId: null, decisionRef: 'signal-take:none', wouldBlock: false, outcomePnl: null, outcomeAt: null },
      { id: 'b', at: old, underlying: 'NIFTY', eventId: null, decisionRef: 'signal-take:open', wouldBlock: false, outcomePnl: null, outcomeAt: null },
      { id: 'c', at: new Date(NOW.getTime() - 86_400_000), underlying: 'NIFTY', eventId: null, decisionRef: 'signal-take:young', wouldBlock: false, outcomePnl: null, outcomeAt: null },
    );
    source.outcomes.set('signal-take:none', { status: 'pending', trade: false });
    source.outcomes.set('signal-take:open', { status: 'pending', trade: true });
    source.outcomes.set('signal-take:young', { status: 'pending', trade: false });
    const svc = new EventRiskShadowService('shadow', repo as never, source, () => NOW);
    const r = await svc.tick(NOW);
    expect(r.outcomes).toBe(1);
    expect(repo.rows.find((x) => x.id === 'a')).toMatchObject({ outcomePnl: null, outcomeAt: NOW });
    expect(repo.rows.find((x) => x.id === 'b')!.outcomeAt).toBeNull();
    expect(repo.rows.find((x) => x.id === 'c')!.outcomeAt).toBeNull();
  });
});

describe('EventRiskShadowService review round 2', () => {
  it('chases pending outcomes only for entries of the last 30 days', async () => {
    const source = new FakeSource();
    const repo = new FakeRepo();
    repo.rows.push({ id: 'old', at: new Date(NOW.getTime() - 40 * 86_400_000), underlying: 'NIFTY', eventId: null, decisionRef: 'signal-take:old', wouldBlock: false, outcomePnl: null, outcomeAt: null });
    const asked: string[] = [];
    source.outcomeOf = async (ref: string) => {
      asked.push(ref);
      return { status: 'pending', trade: false };
    };
    await new EventRiskShadowService('shadow', repo as never, source, () => NOW).tick(NOW);
    expect(asked).toEqual([]);
    expect(repo.rows[0].outcomeAt).toBeNull();
  });
});
