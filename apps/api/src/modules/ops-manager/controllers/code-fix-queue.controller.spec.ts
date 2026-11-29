import 'reflect-metadata';
import { BadRequestException, ConflictException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DECORATORS } from '@nestjs/swagger/dist/constants';
import { IS_PUBLIC_KEY } from '../../../common/decorators';
import { SessionClock } from '../../market-hub/session-clock';
import type { HealthContract, OpsIncident } from '../domain/ops.types';
import { OpsFixTokenGuard } from '../guards/ops-fix-token.guard';
import { CodeFixQueueController, CodeFixStatusDto, MERGE_WINDOW_END_MIN, mergeWindowOpenAt, prUrlPattern, redactForWorker, ticketPrRepairId } from './code-fix-queue.controller';

// 2026-11-30 01:30 IST, Monday (a trading day; inside 00:15–08:30, no venue open).
const NOW = new Date('2026-11-29T20:00:00Z');
const PR1 = 'https://github.com/ak2117k/GrW/pull/1';
const PR2 = 'https://github.com/ak2117k/GrW/pull/2';
/** UTC instant of an IST wall time. */
const ist = (ymd: string, hhmm: string) => new Date(Date.parse(`${ymd}T${hhmm}:00.000Z`) - 5.5 * 3_600_000);
/** A clock with one NSE/BSE-only holiday (MCX runs its evening session that day). */
const CLOCK = new SessionClock({ holidays: { 2026: [{ date: '2026-12-01', name: 'test NSE holiday', exchanges: ['NSE', 'BSE', 'NFO'] }] } });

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
    numbers: { staleMin: 12, lastErr: 'login failed for ops@example.com' },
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
  purpose: 'every pinned token has a 1m bar within 3 min; owner 9876543210',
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

function build(opts: { queue?: OpsIncident[]; tickets?: any[]; lastAction?: (id: string) => any; updated?: number } = {}) {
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
    opsIncident: { updateMany: jest.fn(async () => ({ count: opts.updated ?? 1 })) },
  };
  const ctl = new CodeFixQueueController(repo as any, prisma as any, [contract]);
  (ctl as any).now = () => NOW;
  (ctl as any).clock = () => CLOCK;
  return { ctl, repo, prisma };
}

const pipe = new ValidationPipe({ transform: true, whitelist: true });
const dto = (body: unknown) => pipe.transform(body, { type: 'body', metatype: CodeFixStatusDto }) as Promise<CodeFixStatusDto>;

describe('CodeFixQueueController', () => {
  const savedRepo = process.env.OPS_FIX_REPO;
  afterEach(() => {
    if (savedRepo === undefined) delete process.env.OPS_FIX_REPO;
    else process.env.OPS_FIX_REPO = savedRepo;
  });

  it('is @Public (outside the owner JWT), guarded only by OpsFixTokenGuard, and hidden from Swagger', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CodeFixQueueController)).toBe(true);
    expect(Reflect.getMetadata(GUARDS_METADATA, CodeFixQueueController)).toEqual([OpsFixTokenGuard]);
    expect(Reflect.getMetadata(DECORATORS.API_EXCLUDE_CONTROLLER, CodeFixQueueController)).toEqual([true]);
  });

  describe('GET queue', () => {
    it('serves CODE_FIX incidents with contract purpose + files, redacted, and OPEN tickets as ticket:<key>', async () => {
      const { ctl } = build();
      const out = await ctl.queue();
      expect(out.items).toHaveLength(2);
      const [inc, tk] = out.items;
      expect(inc).toMatchObject({ id: 'inc1', contractId: 'candles-1m-fresh', severity: 'DATA' });
      expect(inc.files).toEqual(['apps/api/src/modules/market-data/feed.ts', 'apps/api/src/modules/market-data/market-feed.service.ts']);
      expect(inc.evidence.join(' ')).not.toMatch(/abc\.def|s3cret/);
      expect(inc.evidence.join(' ')).toContain('Bearer <redacted>');
      expect(inc.numbers.staleMin).toBe(12);
      expect(String(inc.numbers.lastErr)).not.toContain('ops@example.com');
      expect(inc.purpose).not.toContain('9876543210');
      expect(tk).toMatchObject({ id: 'ticket:code-bug:risk-manager', ticketKey: 'code-bug:risk-manager', purpose: 'Risk manager blocks valid exits', files: ['apps/api/src/modules/risk/risk.ts'] });
      expect(tk.numbers).toMatchObject({ occurrences: 2, costRupees: 1500 });
    });

    it('runs ticketCause and files through the redactor', async () => {
      const { ctl } = build({ queue: [], tickets: [ticket({ cause: 'CODE_BUG clientcode=A12345', files: ['x/token=abc.ts'] })] });
      const [tk] = (await ctl.queue()).items;
      expect(JSON.stringify(tk)).not.toMatch(/A12345|token=abc/);
    });

    it('never includes RESOLVED / closed incidents even if the repository returned them', async () => {
      const { ctl } = build({
        queue: [incident({ id: 'r', status: 'RESOLVED', closedAt: NOW }), incident({ id: 'c', closedAt: NOW }), incident({ id: 'ok' })],
        tickets: [],
      });
      expect((await ctl.queue()).items.map((i) => i.id)).toEqual(['ok']);
    });

    it('only OPEN tickets, deduped by key', async () => {
      const { ctl } = build({ queue: [], tickets: [ticket(), ticket({ id: 't2' }), ticket({ id: 't3', key: 'done', status: 'DONE' })] });
      expect((await ctl.queue()).items.map((i) => i.id)).toEqual(['ticket:code-bug:risk-manager']);
    });

    it('a ticket carries the PR state the worker reported earlier', async () => {
      const { ctl } = build({
        queue: [],
        lastAction: (id) => (id === ticketPrRepairId('code-bug:risk-manager') ? { at: NOW, detail: { prState: 'OPENED', prUrl: PR1 } } : null),
      });
      expect((await ctl.queue()).items[0]).toMatchObject({ prState: 'OPENED', prUrl: PR1 });
    });

    it('a ticket with a review verdict leaves the queue until self-review sees it again', async () => {
      const verdict = { at: new Date('2026-11-28T12:00:00Z'), detail: { prState: 'REVIEW_REJECTED', reason: 'hides symptom' } };
      const stale = build({ queue: [], lastAction: () => verdict });
      expect((await stale.ctl.queue()).items).toEqual([]);
      const fresh = build({ queue: [], tickets: [ticket({ lastSeen: new Date('2026-11-29T00:00:00Z') })], lastAction: () => verdict });
      expect((await fresh.ctl.queue()).items.map((i) => i.id)).toEqual(['ticket:code-bug:risk-manager']);
    });

    it('mergeWindowOpen comes from the merge-window rule', async () => {
      expect((await build().ctl.queue()).mergeWindowOpen).toBe(true);
    });
  });

  describe('mergeWindowOpenAt', () => {
    it('NSE holiday with the MCX evening session at 18:00 → false', () => {
      expect(mergeWindowOpenAt(ist('2026-12-01', '18:00'), CLOCK)).toBe(false);
    });
    it('Sunday 14:00 → true', () => {
      expect(mergeWindowOpenAt(ist('2026-11-29', '14:00'), CLOCK)).toBe(true);
    });
    it('Mon 00:10 → false (window starts 00:15)', () => {
      expect(mergeWindowOpenAt(ist('2026-11-30', '00:10'), CLOCK)).toBe(false);
    });
    it('Mon 02:00 → true', () => {
      expect(mergeWindowOpenAt(ist('2026-11-30', '02:00'), CLOCK)).toBe(true);
    });
    it('trading day 10:00 → false; 08:30 → false', () => {
      expect(mergeWindowOpenAt(ist('2026-11-30', '10:00'), CLOCK)).toBe(false);
      expect(mergeWindowOpenAt(ist('2026-11-30', '08:30'), CLOCK)).toBe(false);
    });
    it('M6: the trading-day window ends 08:00 IST (07:59 → true; 08:00, 08:15 → false)', () => {
      expect(MERGE_WINDOW_END_MIN).toBe(8 * 60);
      expect(mergeWindowOpenAt(ist('2026-11-30', '07:59'), CLOCK)).toBe(true);
      expect(mergeWindowOpenAt(ist('2026-11-30', '08:00'), CLOCK)).toBe(false);
      expect(mergeWindowOpenAt(ist('2026-11-30', '08:15'), CLOCK)).toBe(false);
    });
  });

  describe('POST status', () => {
    it('an unknown field is ignored: only prState and prUrl are set', async () => {
      const { ctl, repo } = build();
      const body = await dto({ prState: 'OPENED', prUrl: PR1, status: 'RESOLVED', severity: 'HYGIENE' });
      expect(body).not.toHaveProperty('status');
      await ctl.status('inc1', body);
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'OPENED', PR1);
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('rejects a prState outside the list', async () => {
      await expect(dto({ prState: 'RESOLVED', prUrl: PR1 })).rejects.toBeDefined();
    });

    it('prUrl must be a PR of OPS_FIX_REPO (default ak2117k/GrW)', async () => {
      const { ctl, repo } = build();
      for (const bad of ['https://github.com/evil/GrW/pull/1', 'https://github.com/ak2117k/GrW/pull/1x', 'https://example.com/ak2117k/GrW/pull/1', 'http://github.com/ak2117k/GrW/pull/1']) {
        await expect(ctl.status('inc1', await dto({ prState: 'OPENED', prUrl: bad }))).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(repo.setPrState).not.toHaveBeenCalled();
      process.env.OPS_FIX_REPO = 'other/Repo';
      expect(prUrlPattern().test('https://github.com/other/Repo/pull/3')).toBe(true);
      expect(prUrlPattern().test(PR1)).toBe(false);
    });

    it('once a prUrl is stored, a different prUrl → 409', async () => {
      const { ctl, repo } = build({ queue: [incident({ prState: 'OPENED', prUrl: PR1 })] });
      await expect(ctl.status('inc1', await dto({ prState: 'APPROVED', prUrl: PR2 }))).rejects.toBeInstanceOf(ConflictException);
      expect(repo.setPrState).not.toHaveBeenCalled();
      await ctl.status('inc1', await dto({ prState: 'APPROVED', prUrl: PR1 }));
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'APPROVED', PR1);
    });

    it('CLOSED unmerged → OWNER_REJECTED by a conditional update (only while still CODE_FIX)', async () => {
      const { ctl, repo, prisma } = build();
      await ctl.status('inc1', await dto({ prState: 'CLOSED', prUrl: PR1 }));
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'CLOSED', PR1);
      expect(prisma.opsIncident.updateMany).toHaveBeenCalledWith({ where: { id: 'inc1', status: 'CODE_FIX' }, data: { status: 'OWNER_REJECTED', closedAt: NOW } });
      expect(repo.updateIncident).not.toHaveBeenCalled();
    });

    it('once MERGED, every further state change is ignored', async () => {
      for (const s of ['CLOSED', 'OPENED', 'DRAFT', 'REVIEW_REJECTED', 'CAUSE_UNPROVEN']) {
        const { ctl, repo, prisma } = build({ queue: [incident({ prState: 'MERGED', prUrl: PR1 })] });
        const out = await ctl.status('inc1', await dto({ prState: s, prUrl: PR1, reason: 'x' }));
        expect(out.prState).toBe('MERGED');
        expect(repo.setPrState).not.toHaveBeenCalled();
        expect(prisma.opsIncident.updateMany).not.toHaveBeenCalled();
      }
      const t = build({ lastAction: () => ({ at: NOW, detail: { prState: 'MERGED', prUrl: PR1 } }) });
      await t.ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'CLOSED', prUrl: PR1 }));
      expect(t.repo.recordAction).not.toHaveBeenCalled();
    });

    it('MERGED sets the PR state only; the loop resolves the incident after green probes', async () => {
      const { ctl, repo, prisma } = build();
      await ctl.status('inc1', await dto({ prState: 'MERGED', prUrl: PR1 }));
      expect(repo.setPrState).toHaveBeenCalledWith('inc1', 'MERGED', PR1);
      expect(prisma.opsIncident.updateMany).not.toHaveBeenCalled();
    });

    it('REVIEW_REJECTED → OWNER_ACTION with owner_note = redacted reason (conditional on CODE_FIX)', async () => {
      const { ctl, repo, prisma } = build();
      await ctl.status('inc1', await dto({ prState: 'REVIEW_REJECTED', reason: 'widens the check; token=abc' }));
      expect(repo.setPrState).not.toHaveBeenCalled();
      const call = (prisma.opsIncident.updateMany.mock.calls[0] as any[])[0];
      expect(call.where).toEqual({ id: 'inc1', status: 'CODE_FIX' });
      expect(call.data.status).toBe('OWNER_ACTION');
      expect(call.data.ownerNote).toContain('widens the check');
      expect(call.data.ownerNote).not.toContain('abc');
      expect(call.data).toMatchObject({ prUrl: null, prState: null });
    });

    it('CAUSE_UNPROVEN → back to DIAGNOSING with diagnosis_status reset and the PR cleared, reason in owner_note', async () => {
      const { ctl, prisma } = build();
      await ctl.status('inc1', await dto({ prState: 'CAUSE_UNPROVEN', reason: 'logs do not show the reconnect' }));
      expect(prisma.opsIncident.updateMany).toHaveBeenCalledWith({
        where: { id: 'inc1', status: 'CODE_FIX' },
        data: { status: 'DIAGNOSING', diagnosisStatus: null, prUrl: null, prState: null, ownerNote: 'logs do not show the reconnect' },
      });
    });

    it('DRAFT PR stored → CAUSE_UNPROVEN → re-diagnosed → a new PR url is accepted', async () => {
      let cur = incident({ prState: 'DRAFT', prUrl: PR1 });
      const { ctl, repo, prisma } = build();
      repo.codeFixQueue.mockImplementation(async () => (cur.status === 'CODE_FIX' ? [cur] : []));
      (prisma.opsIncident.updateMany as jest.Mock).mockImplementation(async ({ where, data }: any) => {
        if (cur.id !== where.id || cur.status !== where.status) return { count: 0 };
        cur = { ...cur, ...data };
        return { count: 1 };
      });
      repo.setPrState.mockImplementation(async (_id: string, s: string, u: string | null) => (cur = { ...cur, prState: s as any, prUrl: u }));
      await ctl.status('inc1', await dto({ prState: 'CAUSE_UNPROVEN', reason: 'show the reconnect in the logs' }));
      expect(cur).toMatchObject({ status: 'DIAGNOSING', prUrl: null, prState: null, diagnosisStatus: null, ownerNote: 'show the reconnect in the logs' });
      cur = { ...cur, status: 'CODE_FIX', diagnosisStatus: 'DONE' }; // the loop re-diagnosed it
      await ctl.status('inc1', await dto({ prState: 'OPENED', prUrl: PR2 }));
      expect(cur).toMatchObject({ prState: 'OPENED', prUrl: PR2 });
    });

    it('reason: whitespace collapsed before storing; empty / whitespace-only / missing → 400', async () => {
      const { ctl, prisma } = build();
      await ctl.status('inc1', await dto({ prState: 'REVIEW_REJECTED', reason: '  hides \n\t the   symptom  ' }));
      expect((prisma.opsIncident.updateMany.mock.calls[0] as any[])[0].data.ownerNote).toBe('hides the symptom');
      for (const reason of ['', '   \n\t ', undefined]) {
        const b = build();
        await expect(b.ctl.status('inc1', await dto({ prState: 'CAUSE_UNPROVEN', reason }))).rejects.toBeInstanceOf(BadRequestException);
        await expect(b.ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'REVIEW_REJECTED', reason }))).rejects.toBeInstanceOf(BadRequestException);
        expect(b.prisma.opsIncident.updateMany).not.toHaveBeenCalled();
        expect(b.repo.recordAction).not.toHaveBeenCalled();
      }
    });

    it('a verdict whose conditional update matched nothing (status moved on) → 409', async () => {
      const { ctl } = build({ updated: 0 });
      await expect(ctl.status('inc1', await dto({ prState: 'REVIEW_REJECTED', reason: 'x' }))).rejects.toBeInstanceOf(ConflictException);
    });

    it('reason is capped at 500 chars', async () => {
      await expect(dto({ prState: 'REVIEW_REJECTED', reason: 'x'.repeat(501) })).rejects.toBeDefined();
    });

    it('an incident not in the CODE_FIX queue (terminal or unknown) → 404, never reopened', async () => {
      const { ctl, repo, prisma } = build({ queue: [] });
      await expect(ctl.status('inc1', await dto({ prState: 'OPENED', prUrl: PR1 }))).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.setPrState).not.toHaveBeenCalled();
      expect(prisma.opsIncident.updateMany).not.toHaveBeenCalled();
    });

    it('a ticket item records its PR state in ops_actions; fix_tickets is not written', async () => {
      const { ctl, repo, prisma } = build();
      await ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'DRAFT', prUrl: PR1 }));
      expect(repo.recordAction).toHaveBeenCalledWith({
        incidentId: null,
        repairId: ticketPrRepairId('code-bug:risk-manager'),
        at: NOW,
        outcome: 'DONE',
        detail: { prState: 'DRAFT', prUrl: PR1 },
      });
      expect((prisma.fixTicket as any).update).toBeUndefined();
    });

    it('a ticket verdict is an ops_actions row with the redacted reason; a different prUrl → 409', async () => {
      const { ctl, repo } = build({ lastAction: () => ({ at: NOW, detail: { prState: 'DRAFT', prUrl: PR1 } }) });
      await ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'CAUSE_UNPROVEN', reason: 'mail a@b.co' }));
      expect(repo.recordAction).toHaveBeenCalledWith(
        expect.objectContaining({ detail: { prState: 'CAUSE_UNPROVEN', prUrl: null, reason: expect.not.stringContaining('a@b.co') } }),
      );
      await expect(ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'OPENED', prUrl: PR2 }))).rejects.toBeInstanceOf(ConflictException);
    });

    it('after a ticket verdict, a later new PR is accepted (no 409 against the old PR)', async () => {
      const { ctl, repo } = build({ lastAction: () => ({ at: NOW, detail: { prState: 'CAUSE_UNPROVEN', prUrl: PR1, reason: 'x' } }) });
      await ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'OPENED', prUrl: PR2 }));
      expect(repo.recordAction).toHaveBeenCalledWith(expect.objectContaining({ detail: { prState: 'OPENED', prUrl: PR2 } }));
    });

    it('an unknown or non-OPEN ticket → 404', async () => {
      const { ctl } = build({ tickets: [ticket({ status: 'DONE' })] });
      await expect(ctl.status('ticket:code-bug:risk-manager', await dto({ prState: 'OPENED', prUrl: PR1 }))).rejects.toBeInstanceOf(NotFoundException);
      await expect(ctl.status('ticket:nope', await dto({ prState: 'OPENED', prUrl: PR1 }))).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('redactForWorker', () => {
    it('masks token=/key=/Bearer/JWT', () => {
      const r = redactForWorker('a token=abc key=def Bearer xyz eyJhbGc.eyJzdWI.sig ok');
      expect(r).not.toMatch(/abc|def|xyz|eyJhbGc/);
      expect(r).toContain('ok');
    });
    it('masks emails and 10+ digit numbers', () => {
      const r = redactForWorker('mail ops.team+x@example.co.in phone +919876543210 or 9876543210; strike 24500 ok');
      expect(r).not.toMatch(/example|9876543210/);
      expect(r).toContain('24500');
    });
    it('masks broker client codes in key=value and JSON forms', () => {
      const r = redactForWorker('clientcode=A123 client_code: B456 {"clientCode":"C789"} {\\"clientcode\\":\\"D012\\"}');
      expect(r).not.toMatch(/A123|B456|C789|D012/);
    });
    it.each([
      ['--password=hunter2', 'hunter2'],
      ['run --pin=1234', '1234'],
      ['--pwd=xsecretval', 'xsecretval'],
      ['DB-PASSWORD=xsecretval', 'xsecretval'],
      ['user-secret=abc', 'abc'],
      ['-totp=123456', '123456'],
      ['client_secret=xsecretval', 'xsecretval'],
      ['APP_PASSWORD=xsecretval', 'xsecretval'],
      ['db_password=xsecretval', 'xsecretval'],
      ['userpin=1234', '1234'],
      ['mypassword=xsecretval', 'xsecretval'],
      ['unterminated password="abc def', 'abc def'],
    ])('masks a prefixed / unterminated secret: %s', (input, secret) => {
      const r = redactForWorker(input);
      expect(r).not.toContain(secret);
      expect(r).toContain('<redacted>');
    });
    it('masks a Telegram bot token', () => {
      const r = redactForWorker('GET https://api.telegram.org/bot1234567890:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_x/sendMessage');
      expect(r).not.toContain('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_x');
      expect(r).not.toContain('1234567890');
    });
    it('masks Authorization: Basic … and full quoted values with spaces', () => {
      const r = redactForWorker('Authorization: Basic dXNlcjpwYXNz password="my secret phrase" {"api_key": "k one two"} secret=\'a b c\' end');
      expect(r).not.toMatch(/dXNlcjpwYXNz|my secret phrase|phrase|k one two|a b c/);
      expect(r).toContain('end');
    });
    it('masks phones written with separators; keeps dates and times', () => {
      for (const p of ['98765 43210', '+91-98765-43210', '+91 98765 43210', '98765-43210']) {
        expect(redactForWorker(`call ${p} now`)).toBe('call <number> now');
      }
      expect(redactForWorker('at 2026-11-28 10:15:00 strike 24500')).toBe('at 2026-11-28 10:15:00 strike 24500');
    });
    it('keeps a 13-digit epoch-ms value right after a time-ish key; masks it elsewhere', () => {
      expect(redactForWorker('ts=1764374400000 {"at":1764374400000} time: 1764374400000 epoch=1764374400000')).toBe(
        'ts=1764374400000 {"at":1764374400000} time: 1764374400000 epoch=1764374400000',
      );
      expect(redactForWorker('id=1764374400000')).toBe('id=<number>');
      expect(redactForWorker('ts=17643744000001')).toBe('ts=<number>'); // 14 digits is not epoch-ms
    });
    it('long hostile inputs redact in < 50 ms each (input cut to 4×max first; linear regexes)', () => {
      const inputs = ['a-'.repeat(25_000), 'a'.repeat(50_000), '1 '.repeat(25_000), 'x@'.repeat(25_000), '"a":'.repeat(12_500), 'tokenkey'.repeat(6_250)];
      redactForWorker('warm up token=a x@y.z 98765 43210');
      for (const s of inputs) {
        const t0 = performance.now();
        const out = redactForWorker(s);
        expect(performance.now() - t0).toBeLessThan(50);
        expect(out.length).toBeLessThanOrEqual(2001);
      }
    });
  });
});
