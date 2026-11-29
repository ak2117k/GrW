import 'reflect-metadata';
import { NotFoundException, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../../common/decorators';
import type { HealthContract, OpsIncident } from '../domain/ops.types';
import { OpsFixTokenGuard } from '../guards/ops-fix-token.guard';
import { CodeFixQueueController, CodeFixStatusDto, mergeWindowOpenAt, redactForWorker, ticketPrRepairId } from './code-fix-queue.controller';

jest.mock('../contracts/window', () => ({ windowOpen: jest.fn() }), { virtual: true });
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { windowOpen } = require('../contracts/window') as { windowOpen: jest.Mock };

const NOW = new Date('2026-11-29T20:00:00Z');

function incident(over: Partial<OpsIncident> = {}): OpsIncident {
  return {
    id: 'inc1',
    contractId: 'candles-1m-fresh',
    severity: 'DATA',
    status: 'CODE_FIX',
    openedAt: new Date('2026-11-29T10:00:00Z'),
    closedAt: null,
    lastRedAt: new Date('2026-11-29T19:55:00Z'),
    lastPagedAt: null,
    greenStreak: 0,
    numbers: { staleMin: 12 },
    diagnosis: {
      cause: 'feed token dropped',
      confidence: 0.8,
      evidence: ['ws closed with Bearer abc.def', 'url ?token=s3cret&x=1'],
      action: 'CODE_FIX',
      codeFix: { summary: 'resubscribe on reconnect', files: ['apps/api/src/modules/market-data/feed.ts'] },
    },
    diagnosisStatus: 'DONE',
    codeFix: { summary: 'resubscribe on reconnect', files: ['apps/api/src/modules/market-data/feed.ts'] },
    prUrl: null,
    prState: null,
    ownerNote: null,
    ...over,
  };
}

const contract = {
  id: 'candles-1m-fresh',
  module: 'market-data',
  files: ['apps/api/src/modules/market-data/market-feed.service.ts'],
  purpose: 'every pinned token has a 1m bar within 3 min in session',
} as unknown as HealthContract;

function ticket(over: Record<string, unknown> = {}) {
  return {
    id: 't1',
    key: 'code-bug:risk-manager',
    cause: 'CODE_BUG',
    title: 'Risk manager blocks valid exits',
    evidence: { cause: 'cap counted twice', sessions: ['2026-11-27'], kinds: ['LATE_EXIT'], symbols: ['NIFTY'], refIds: ['r1', 'r2'] },
    proposedChange: 'count once',
    files: ['apps/api/src/modules/risk/risk.ts'],
    testDescription: 'two exits one count',
    status: 'OPEN',
    occurrences: 2,
    costRupees: 1500,
    firstSeen: new Date('2026-11-20T00:00:00Z'),
    lastSeen: new Date('2026-11-28T00:00:00Z'),
    ...over,
  };
}

function build(opts: { queue?: OpsIncident[]; tickets?: any[]; lastAction?: (id: string) => any } = {}) {
  const repo = {
    codeFixQueue: jest.fn().mockResolvedValue(opts.queue ?? [incident()]),
    setPrState: jest.fn(async (id: string, state: string, url: string | null) => incident({ id, prState: state as any, prUrl: url })),
    updateIncident: jest.fn(async (id: string, patch: any) => incident({ id, ...patch })),
    recordAction: jest.fn(async (a: any) => ({ id: 'a1', ...a })),
    lastAction: jest.fn(async (id: string) => (opts.lastAction ? opts.lastAction(id) : null)),
  };
  const tickets = opts.tickets ?? [ticket()];
  const prisma = {
    fixTicket: {
      findMany: jest.fn(async (args: any) => tickets.filter((t) => !args?.where?.status || t.status === args.where.status)),
      findUnique: jest.fn(async (args: any) => tickets.find((t) => t.key === args.where.key) ?? null),
    },
  };
  const ctl = new CodeFixQueueController(repo as any, prisma as any, [contract]);
  (ctl as any).now = () => NOW;
  return { ctl, repo, prisma };
}

describe('CodeFixQueueController', () => {
  beforeEach(() => windowOpen.mockReset().mockReturnValue(false));

  it('is @Public (outside the owner JWT) and guarded only by OpsFixTokenGuard', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CodeFixQueueController)).toBe(true);
    expect(Reflect.getMetadata(GUARDS_METADATA, CodeFixQueueController)).toEqual([OpsFixTokenGuard]);
  });

  describe('GET queue', () => {
    it('serves CODE_FIX incidents with contract purpose + files, redacted evidence, and OPEN tickets as ticket:<key>', async () => {
      const { ctl } = build();
      const out = await ctl.queue();
      expect(out.items).toHaveLength(2);
      const [inc, tk] = out.items;
      expect(inc).toMatchObject({ id: 'inc1', contractId: 'candles-1m-fresh', severity: 'DATA', purpose: contract.purpose, numbers: { staleMin: 12 } });
      expect(inc.files).toEqual(['apps/api/src/modules/market-data/feed.ts', 'apps/api/src/modules/market-data/market-feed.service.ts']);
      expect(inc.evidence.join(' ')).not.toMatch(/abc\.def|s3cret/);
      expect(inc.evidence.join(' ')).toContain('Bearer <redacted>');
      expect(tk).toMatchObject({ id: 'ticket:code-bug:risk-manager', ticketKey: 'code-bug:risk-manager', purpose: 'Risk manager blocks valid exits', files: ['apps/api/src/modules/risk/risk.ts'] });
      expect(tk.numbers).toMatchObject({ occurrences: 2, costRupees: 1500 });
    });

    it('never includes RESOLVED / closed incidents even if the repository returned them', async () => {
      const { ctl } = build({
        queue: [incident({ id: 'r', status: 'RESOLVED', closedAt: NOW }), incident({ id: 'c', closedAt: NOW }), incident({ id: 'ok' })],
        tickets: [],
      });
      const out = await ctl.queue();
      expect(out.items.map((i) => i.id)).toEqual(['ok']);
    });

    it('only OPEN tickets, deduped by key', async () => {
      const { ctl } = build({ queue: [], tickets: [ticket(), ticket({ id: 't2' }), ticket({ id: 't3', key: 'done', status: 'DONE' })] });
      const out = await ctl.queue();
      expect(out.items.map((i) => i.id)).toEqual(['ticket:code-bug:risk-manager']);
    });

    it('a ticket carries the PR state the worker reported earlier', async () => {
      const { ctl } = build({
        queue: [],
        lastAction: (id) => (id === ticketPrRepairId('code-bug:risk-manager') ? { detail: { prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/7' } } : null),
      });
      const out = await ctl.queue();
      expect(out.items[0]).toMatchObject({ prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/7' });
    });

    it('mergeWindowOpen comes from the window helper', async () => {
      windowOpen.mockImplementation((w: string) => w === 'nightly' || w === 'trading-day');
      expect((await build().ctl.queue()).mergeWindowOpen).toBe(true);
      windowOpen.mockImplementation((w: string) => w === 'trading-day'); // trading day, outside 00:00–08:30 IST
      expect((await build().ctl.queue()).mergeWindowOpen).toBe(false);
    });
  });

  describe('POST status', () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true });
    const dto = (body: unknown) => pipe.transform(body, { type: 'body', metatype: CodeFixStatusDto }) as Promise<CodeFixStatusDto>;

    it('an unknown field is ignored: only prState and prUrl are set', async () => {
      const { ctl, repo } = build();
      const body = await dto({ prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1', status: 'RESOLVED', severity: 'HYGIENE' });
      expect(body).not.toHaveProperty('status');
      await ctl.status('inc1', body);
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'OPENED', 'https://github.com/o/r/pull/1');
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('rejects a prState outside the list', async () => {
      await expect(dto({ prState: 'RESOLVED', prUrl: 'https://github.com/o/r/pull/1' })).rejects.toBeDefined();
    });

    it('CLOSED unmerged → incident OWNER_REJECTED and closed', async () => {
      const { ctl, repo } = build();
      await ctl.status('inc1', await dto({ prState: 'CLOSED', prUrl: 'https://github.com/o/r/pull/1' }));
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'CLOSED', 'https://github.com/o/r/pull/1');
      expect(repo.updateIncident).toHaveBeenCalledWith('inc1', { status: 'OWNER_REJECTED', closedAt: NOW });
    });

    it('CLOSED after MERGED does not regress the PR state nor reject the incident', async () => {
      const { ctl, repo } = build({ queue: [incident({ prState: 'MERGED', prUrl: 'https://github.com/o/r/pull/1' })] });
      await ctl.status('inc1', await dto({ prState: 'CLOSED', prUrl: 'https://github.com/o/r/pull/1' }));
      expect(repo.setPrState).not.toHaveBeenCalled();
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('MERGED sets the PR state only; the loop resolves the incident after green probes', async () => {
      const { ctl, repo } = build();
      await ctl.status('inc1', await dto({ prState: 'MERGED', prUrl: 'https://github.com/o/r/pull/1' }));
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'MERGED', 'https://github.com/o/r/pull/1');
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('an incident not in the CODE_FIX queue (terminal or unknown) → 404, never reopened', async () => {
      const { ctl, repo } = build({ queue: [] });
      await expect(ctl.status('inc1', await dto({ prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1' }))).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.setPrState).not.toHaveBeenCalled();
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('a ticket item records its PR state in ops_actions; fix_tickets is not written', async () => {
      const { ctl, repo, prisma } = build();
      await ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'DRAFT', prUrl: 'https://github.com/o/r/pull/9' }));
      expect(repo.recordAction).toHaveBeenCalledWith({
        incidentId: null,
        repairId: ticketPrRepairId('code-bug:risk-manager'),
        at: NOW,
        outcome: 'DONE',
        detail: { prState: 'DRAFT', prUrl: 'https://github.com/o/r/pull/9' },
      });
      expect((prisma.fixTicket as any).update).toBeUndefined();
    });

    it('an unknown or non-OPEN ticket → 404', async () => {
      const { ctl } = build({ tickets: [ticket({ status: 'DONE' })] });
      await expect(ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1' }))).rejects.toBeInstanceOf(NotFoundException);
      await expect(ctl.status('ticket:nope', await dto({ prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1' }))).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('helpers: merge window = nightly OR not a trading day; redactor masks token=/key=/Bearer/JWT', () => {
    windowOpen.mockImplementation((w: string) => w === 'trading-day');
    expect(mergeWindowOpenAt(NOW)).toBe(false);
    windowOpen.mockReturnValue(false);
    expect(mergeWindowOpenAt(NOW)).toBe(true);
    const r = redactForWorker('a token=abc key=def Bearer xyz eyJhbGc.eyJzdWI.sig ok');
    expect(r).not.toMatch(/abc|def|xyz|eyJhbGc/);
    expect(r).toContain('ok');
  });
});
