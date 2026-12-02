import 'reflect-metadata';
import { DeskManagerModule } from '../../desk-manager/desk-manager.module';
import { DESK_OPS } from '../../desk-manager/domain/desk.types';
import { DeskStateService } from '../../desk-manager/services/desk-state.service';
import { OpsManagerModule } from '../ops-manager.module';
import { OPS_MODE } from '../ops-manager.tokens';
import { OPS_DESK_NOTE_CAP, OPS_DESK_INCIDENTS_CAP, OpsDeskProvider } from './ops-desk.provider';

const NOW = new Date('2026-12-02T05:30:00.000Z'); // 11:00 IST
const min = (m: number) => new Date(NOW.getTime() - m * 60_000);

type Row = Record<string, any>;

/** In-memory ops_incidents + ops_checks honouring the where/orderBy/take shapes the provider uses. */
function fakePrisma(incidents: Row[], checks: Row[]) {
  const matches = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return (v.in as unknown[]).includes(r[k]);
        if ('lte' in v) return r[k] <= v.lte;
      }
      return r[k] === v;
    });
  const order = (rows: Row[], orderBy?: Row) => {
    if (!orderBy) return rows;
    const [k, dir] = Object.entries(orderBy)[0] as [string, string];
    return [...rows].sort((a, b) => (dir === 'desc' ? b[k] - a[k] : a[k] - b[k]));
  };
  return {
    opsIncident: {
      findMany: jest.fn(async ({ where, orderBy, take }: Row) => order(incidents.filter((r) => matches(r, where)), orderBy).slice(0, take ?? Infinity)),
    },
    opsCheck: {
      findFirst: jest.fn(async ({ where, orderBy }: Row) => order(checks.filter((r) => matches(r, where)), orderBy)[0] ?? null),
    },
  };
}

const inc = (id: string, contractId: string, severity: string, status: string, openedAt: Date): Row => ({ id, contractId, severity, status, openedAt, lastRedAt: openedAt });
const chk = (contractId: string, status: string, at: Date, note: string): Row => ({ contractId, status, at, note });

describe('OpsDeskProvider (DESK_OPS: open TRADING incidents for the Supreme packet, M2 Task 29)', () => {
  it('OPS_MANAGER off → enabled false; openTradingIncidents returns [] with NO DB read', async () => {
    const p = fakePrisma([inc('i1', 'feed-stale', 'TRADING', 'OPEN', min(5))], []);
    const provider = new OpsDeskProvider('off', p as never);
    expect(provider.enabled()).toBe(false);
    await expect(provider.openTradingIncidents(NOW)).resolves.toEqual([]);
    expect(p.opsIncident.findMany).not.toHaveBeenCalled();
    expect(p.opsCheck.findFirst).not.toHaveBeenCalled();
  });

  it('observe and on → enabled true', () => {
    const p = fakePrisma([], []);
    expect(new OpsDeskProvider('observe', p as never).enabled()).toBe(true);
    expect(new OpsDeskProvider('on', p as never).enabled()).toBe(true);
  });

  it('2 open TRADING + 1 DATA + 1 RESOLVED TRADING → 2 incidents, newest first, note = the contract\'s last RED note', async () => {
    const p = fakePrisma(
      [
        inc('i1', 'feed-stale', 'TRADING', 'OPEN', min(30)),
        inc('i2', 'chain-missing', 'TRADING', 'DIAGNOSING', min(10)),
        inc('i3', 'candles-gap', 'DATA', 'OPEN', min(5)),
        inc('i4', 'plan-agent-silent', 'TRADING', 'RESOLVED', min(2)),
      ],
      [
        chk('feed-stale', 'RED', min(29), 'older red'),
        chk('feed-stale', 'RED', min(3), 'NIFTY line 4 min stale'),
        chk('feed-stale', 'GREEN', min(1), 'green note is not a red note'),
        chk('chain-missing', 'RED', min(9), 'no chain rows for BANKNIFTY'),
      ],
    );
    const out = await new OpsDeskProvider('observe', p as never).openTradingIncidents(NOW);
    expect(out).toEqual([
      { contractId: 'chain-missing', severity: 'TRADING', openedAt: min(10).toISOString(), note: 'no chain rows for BANKNIFTY' },
      { contractId: 'feed-stale', severity: 'TRADING', openedAt: min(30).toISOString(), note: 'NIFTY line 4 min stale' },
    ]);
    expect(p.opsIncident.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { severity: 'TRADING', status: { in: ['OPEN', 'DIAGNOSING', 'CODE_FIX', 'OWNER_ACTION'] } }, orderBy: { openedAt: 'desc' }, take: 10 }),
    );
  });

  it('every open status counts (OPEN, DIAGNOSING, CODE_FIX, OWNER_ACTION); REPAIRED / OWNER_REJECTED do not', async () => {
    const statuses = ['OPEN', 'DIAGNOSING', 'CODE_FIX', 'OWNER_ACTION', 'REPAIRED', 'RESOLVED', 'OWNER_REJECTED'];
    const p = fakePrisma(statuses.map((s, i) => inc(`i${i}`, `c-${s}`, 'TRADING', s, min(i + 1))), []);
    const out = await new OpsDeskProvider('on', p as never).openTradingIncidents(NOW);
    expect(out.map((i) => i.contractId)).toEqual(['c-OPEN', 'c-DIAGNOSING', 'c-CODE_FIX', 'c-OWNER_ACTION']);
  });

  it('newest 10 only; note cut to 200; a contract with no red check gets an empty note', async () => {
    expect(OPS_DESK_INCIDENTS_CAP).toBe(10);
    expect(OPS_DESK_NOTE_CAP).toBe(200);
    const incidents = Array.from({ length: 14 }, (_, i) => inc(`i${i}`, `c${i}`, 'TRADING', 'OPEN', min(i + 1)));
    const p = fakePrisma(incidents, [chk('c0', 'RED', min(1), 'x'.repeat(5000))]);
    const out = await new OpsDeskProvider('on', p as never).openTradingIncidents(NOW);
    expect(out).toHaveLength(10);
    expect(out.map((i) => i.contractId)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']);
    expect(out[0].note).toHaveLength(200);
    expect(out[1].note).toBe('');
  });

  it('only red checks at or before `now` are read', async () => {
    const p = fakePrisma([inc('i1', 'feed-stale', 'TRADING', 'OPEN', min(30))], []);
    await new OpsDeskProvider('on', p as never).openTradingIncidents(NOW);
    expect(p.opsCheck.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { contractId: 'feed-stale', status: 'RED', at: { lte: NOW } }, orderBy: { at: 'desc' } }),
    );
  });

  it('an unreadable incidents table rejects (the desk names it in failedBlocks — Task 14), never returns a guess', async () => {
    const p = fakePrisma([], []);
    p.opsIncident.findMany.mockRejectedValueOnce(new Error('relation "ops_incidents" does not exist'));
    await expect(new OpsDeskProvider('on', p as never).openTradingIncidents(NOW)).rejects.toThrow(/ops_incidents/);
  });
});

describe('DESK_OPS wiring (desk module side)', () => {
  it('OpsManagerModule provides and exports DESK_OPS → OpsDeskProvider, and imports no feature module', () => {
    const providers = Reflect.getMetadata('providers', OpsManagerModule) as unknown[];
    expect(providers).toContain(OpsDeskProvider);
    expect(providers).toContainEqual({ provide: DESK_OPS, useExisting: OpsDeskProvider });
    expect(Reflect.getMetadata('exports', OpsManagerModule)).toContain(DESK_OPS);
    const imports = (Reflect.getMetadata('imports', OpsManagerModule) as Array<{ name?: string }>).map((m) => m.name);
    expect(imports).toEqual(['PrismaModule', 'AiGatewayModule']);
  });

  it('DeskManagerModule imports OpsManagerModule; DeskStateService gets DESK_OPS (optional)', () => {
    expect(Reflect.getMetadata('imports', DeskManagerModule)).toContain(OpsManagerModule);
    const injected = (Reflect.getMetadata('self:paramtypes', DeskStateService) as Array<{ param: unknown }>).map((p) => p.param);
    expect(injected).toContain(DESK_OPS);
    const optional = Reflect.getMetadata('optional:paramtypes', DeskStateService) as number[];
    const idx = (Reflect.getMetadata('self:paramtypes', DeskStateService) as Array<{ index: number; param: unknown }>).find((p) => p.param === DESK_OPS)!.index;
    expect(optional).toContain(idx);
  });

  it('the provider takes OPS_MODE (the parsed OPS_MANAGER flag)', () => {
    const injected = (Reflect.getMetadata('self:paramtypes', OpsDeskProvider) as Array<{ param: unknown }>).map((p) => p.param);
    expect(injected).toContain(OPS_MODE);
  });
});
