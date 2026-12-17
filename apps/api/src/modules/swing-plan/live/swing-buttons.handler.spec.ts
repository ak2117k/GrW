import type { SwingSignal } from '../domain/plan.types';
import type { OpenCheck } from '../services/swing-open-check.service';
import { FakeLiveRepo } from './testing/fake-live';
import { LiveSettingsService } from './live-settings.service';
import { SwingButtonsHandler } from './swing-buttons.handler';

const at = (time: string) => new Date(`2026-12-18T${time}+05:30`);
const EVENING = new Date('2026-12-17T21:00:00+05:30');
const signal = (over: Partial<SwingSignal> = {}): SwingSignal => ({ id: 'sig1', day: '20261217', symbol: 'ABC', close: 412.5, result: 'BUY', settled: false, ...over });
const open = (over: Partial<OpenCheck> = {}): OpenCheck => ({ id: 'sig1', symbol: 'ABC', close: 412.5, open: 415, ltp: 415, verdict: 'BUY', ...over });

function setup(opts: { mode?: 'OFF' | 'BUTTON' | 'AUTO'; allowed?: string; reading?: boolean; kill?: boolean } = {}) {
  const repo = new FakeLiveRepo();
  Object.assign(repo.saved!, { mode: opts.mode ?? 'BUTTON' });
  const sent: { text: string; buttons: string[] }[] = [];
  const edits: { text: string; buttons: string[] }[] = [];
  const answers: string[] = [];
  const data = (b?: { data: string }[][]) => (b ?? []).flat().map((x) => x.data);
  const telegram = {
    sendMessage: async (text: string, b?: { data: string }[][]) => sent.push({ text, buttons: data(b) }),
    editMessage: async (_id: number, text: string, b?: { data: string }[][]) => { edits.push({ text, buttons: data(b) }); },
    answerCallback: async (_id: string, text: string) => { answers.push(text); },
  };
  const orders = {
    buy: jest.fn(async (id: string, _via: string) => ({ result: 'PLACED', text: `sent ${id}` })),
    sell: jest.fn(async (id: string, _via: string) => ({ result: 'PLACED', text: `selling ${id}` })),
    follow: jest.fn(async () => undefined),
    sellAll: jest.fn(async () => ({ attempted: 2, sent: 1 })),
    check: jest.fn(async (): Promise<unknown> => ({ ok: true, plan: { symbol: 'ABC', qty: 48, limitPrice: 415, stop: 332 } })),
  };
  const checks = { answer: jest.fn(async (_id: string, code: string): Promise<{ text: string; buttons?: { text: string; data: string }[][] }> => ({ text: `did ${code}` })) };
  const env = { SWING_PLAN: 'paper', SWING_PLAN_LIVE_ALLOWED: opts.allowed ?? 'true' };
  const handler = new SwingButtonsHandler(repo as never, new LiveSettingsService(repo as never, env), orders as never, checks as never, telegram as never, { isLive: () => opts.reading ?? true }, env, { send: async () => true, entryAllowed: async () => !opts.kill });
  const tap = (d: string, now: Date) => handler.tap({ id: 'cb', data: d, message: { message_id: 7, chat: { id: 1 } } }, now);
  return { repo, sent, edits, answers, orders, checks, handler, tap, confirm: () => edits[edits.length - 1].buttons[0] };
}

describe('evening message', () => {
  it('offers Buy at open and Skip for each stock', async () => {
    const t = setup();
    await t.handler.evening([signal(), signal({ id: 'sig2', symbol: 'XYZ' }), signal({ id: 's3', result: 'ALREADY_HOLDING' })], EVENING);
    expect(t.sent.map((m) => m.buttons)).toEqual([['sw:o:sig1', 'sw:s:sig1'], ['sw:o:sig2', 'sw:s:sig2']]);
    expect(t.sent[0].text).toContain('ABC   close Rs 412.50');
  });
  it('offers only Skip when buying is automatic', async () => {
    const t = setup({ mode: 'AUTO' });
    await t.handler.evening([signal()], EVENING);
    expect(t.sent[0].buttons).toEqual(['sw:s:sig1']);
  });
  it.each([['real buying is Off', { mode: 'OFF' as const }], ['the server lock is on', { allowed: 'false' }], ['the kill switch is on', { kill: true }]])('sends nothing when %s', async (_n, opts) => {
    const t = setup(opts);
    await t.handler.evening([signal()], EVENING);
    expect(t.sent).toEqual([]);
  });
  it('sends no buttons for a day that is already too late', async () => {
    const t = setup();
    await t.handler.evening([signal()], at('09:20:00'));
    expect(t.sent).toEqual([]);
  });
  it('warns that the buttons do not work while nobody reads them', async () => {
    const t = setup({ reading: false });
    await t.handler.evening([signal()], EVENING);
    expect(t.sent).toEqual([{ text: expect.stringContaining('buttons are not working'), buttons: [] }]);
  });
  it('never breaks the evening job', async () => {
    const t = setup();
    t.repo.saved = new Error('db down');
    await expect(t.handler.evening([signal()], EVENING)).resolves.toBeUndefined();
    expect(t.sent).toEqual([]);
  });
});

describe('evening taps', () => {
  it('saves Buy at open, and Skip can still cancel it', async () => {
    const t = setup();
    await t.tap('sw:o:sig1', at('09:14:00'));
    expect(t.repo.signals[0].choice).toBe('BUY');
    expect(t.edits[0].buttons).toEqual(['sw:s:sig1']);
    await t.tap('sw:s:sig1', at('09:14:30'));
    expect(t.repo.signals[0].choice).toBe('SKIP');
    expect(t.orders.buy).not.toHaveBeenCalled();
  });
  it('refuses Buy at open once the market has opened', async () => {
    const t = setup();
    await t.tap('sw:o:sig1', at('09:15:00'));
    expect(t.repo.signals[0].choice).toBeNull();
    expect(t.answers[0]).toContain('Too late');
  });
  it('refuses Buy at open when real buying is Off', async () => {
    const t = setup({ mode: 'OFF' });
    await t.tap('sw:o:sig1', EVENING);
    expect(t.repo.signals[0].choice).toBeNull();
  });
  it('says so when Skip comes after the order', async () => {
    const t = setup();
    t.repo.orders.push({ key: 'k', signalId: 'sig1', status: 'PLACED' } as never);
    await t.tap('sw:s:sig1', at('09:17:00'));
    expect(t.repo.signals[0].choice).toBeNull();
    expect(t.answers[0]).toContain('Too late');
  });
});

describe('morning', () => {
  it('buys a stock approved in the evening, and offers the others', async () => {
    const t = setup();
    t.repo.signals[0].choice = 'BUY';
    t.repo.signals.push({ ...t.repo.signals[0], id: 'sig2', symbol: 'XYZ', choice: null });
    await t.handler.morning([open(), open({ id: 'sig2', symbol: 'XYZ' })]);
    expect(t.orders.buy.mock.calls).toEqual([['sig1', 'BUTTON']]);
    expect(t.sent.map((m) => m.buttons)).toEqual([[], ['sw:b:sig2', 'sw:s:sig2']]);
    expect(t.sent[1].text).toContain('XYZ   opened Rs 415.00 - OK');
  });
  it.each(['SKIP', 'UNKNOWN'] as const)('does not buy an approved stock when the check says %s', async (verdict) => {
    const t = setup();
    t.repo.signals[0].choice = 'BUY';
    await t.handler.morning([open({ verdict })]);
    expect(t.orders.buy).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
  });
  it('leaves skipped stocks alone', async () => {
    for (const mode of ['BUTTON', 'AUTO'] as const) {
      const t = setup({ mode });
      t.repo.signals[0].choice = 'SKIP';
      await t.handler.morning([open()]);
      expect([t.orders.buy.mock.calls, t.sent]).toEqual([[], []]);
    }
  });
  it('buys automatically, the highest traded value first', async () => {
    const t = setup({ mode: 'AUTO' });
    t.repo.signals.push({ ...t.repo.signals[0], id: 'sig2', symbol: 'XYZ' });
    t.repo.values = new Map([['ABC', 5], ['XYZ', 9]]);
    await t.handler.morning([open(), open({ id: 'sig2', symbol: 'XYZ' })]);
    expect(t.orders.buy.mock.calls).toEqual([['sig2', 'AUTO'], ['sig1', 'AUTO']]);
  });
  it('waits for one buy and its stop before the next, so a missing stop blocks the next buy', async () => {
    const t = setup({ mode: 'AUTO' });
    t.repo.signals.push({ ...t.repo.signals[0], id: 'sig2', symbol: 'XYZ' });
    const steps: string[] = [];
    t.orders.buy.mockImplementation(async (id) => { steps.push(id); return { result: 'PLACED', text: '' }; });
    t.orders.follow.mockImplementation(async () => { steps.push('settled'); return undefined; });
    await t.handler.morning([open(), open({ id: 'sig2', symbol: 'XYZ' })]);
    expect(steps).toEqual(['sig1', 'settled', 'sig2', 'settled']);
  });
  it('goes on with the next stock when one message cannot be sent', async () => {
    const t = setup();
    t.repo.signals[0].choice = 'BUY';
    t.repo.signals.push({ ...t.repo.signals[0], id: 'sig2', symbol: 'XYZ' });
    t.orders.buy.mockRejectedValueOnce(new Error('telegram down'));
    await t.handler.morning([open(), open({ id: 'sig2', symbol: 'XYZ' })]);
    expect(t.orders.buy).toHaveBeenCalledTimes(2);
  });
  it('buys nothing when real buying is Off', async () => {
    const t = setup({ mode: 'OFF' });
    t.repo.signals[0].choice = 'BUY';
    await t.handler.morning([open()]);
    expect(t.orders.buy).not.toHaveBeenCalled();
  });
});

describe('Buy now', () => {
  it('shows the order first and buys only after Confirm', async () => {
    const t = setup();
    await t.tap('sw:b:sig1', at('10:00:00'));
    expect(t.edits[0].text).toBe('Buy 48 ABC, about Rs 19,920? Stop Rs 332.00');
    expect(t.orders.buy).not.toHaveBeenCalled();
    await t.tap(t.confirm(), at('10:01:59'));
    expect(t.orders.buy.mock.calls).toEqual([['sig1', 'BUTTON']]);
    expect(t.edits[t.edits.length - 1]).toEqual({ text: 'sent sig1', buttons: [] });
  });
  it('lets Confirm expire after 2 minutes', async () => {
    const t = setup();
    await t.tap('sw:b:sig1', at('10:00:00'));
    await t.tap(t.confirm(), at('10:02:01'));
    expect(t.orders.buy).not.toHaveBeenCalled();
    expect(t.edits[1].buttons).toEqual(['sw:b:sig1', 'sw:s:sig1']);
  });
  it('goes back on Cancel', async () => {
    const t = setup();
    await t.tap('sw:b:sig1', at('10:00:00'));
    await t.tap('sw:x:sig1', at('10:00:10'));
    expect(t.edits[1].buttons).toEqual(['sw:b:sig1', 'sw:s:sig1']);
    expect(t.orders.buy).not.toHaveBeenCalled();
  });
  it('says why it can’t buy', async () => {
    const t = setup();
    t.orders.check.mockResolvedValue({ ok: false, why: 'the kill switch is on' });
    await t.tap('sw:b:sig1', at('10:00:00'));
    expect(t.edits).toEqual([{ text: 'ABC - not bought: the kill switch is on.', buttons: ['sw:b:sig1', 'sw:s:sig1'] }]);
  });
  it.each(['sw:b:nope', 'sw:c:sig1', 'sw:c:sig1:zzzzzzzzzz', 'sw:c:sig1:0', 'sw:a:sig1', 'sw:q:sig1', 'sw:'])('ignores a bad button %s', async (d) => {
    const t = setup();
    await t.tap(d, at('10:00:00'));
    expect(t.orders.buy).not.toHaveBeenCalled();
    expect(t.answers).toHaveLength(1);
  });
});

describe('Sell now', () => {
  const held = () => {
    const t = setup({ mode: 'OFF', allowed: 'false' }); // selling works while buying is locked
    t.repo.trades.push({ id: 'sig1', symbol: 'ABC', qty: 48, sold: 8, exitDay: null } as never);
    return t;
  };
  it('asks first and sells only after Confirm', async () => {
    const t = held();
    await t.tap('sw:n:sig1', at('11:00:00'));
    expect(t.edits[0].text).toContain('Sell 40 ABC');
    expect(t.orders.sell).not.toHaveBeenCalled();
    await t.tap(t.confirm(), at('11:01:00'));
    expect(t.orders.sell.mock.calls).toEqual([['sig1', 'OWNER']]);
    expect(t.edits[1].text).toBe('selling sig1');
  });
  it('lets Confirm expire after 2 minutes, and Keep it sells nothing', async () => {
    const t = held();
    await t.tap('sw:n:sig1', at('11:00:00'));
    await t.tap(t.confirm(), at('11:02:01'));
    await t.tap('sw:k:sig1', at('11:02:10'));
    expect(t.orders.sell).not.toHaveBeenCalled();
    expect(t.edits.slice(1).map((e) => e.buttons)).toEqual([['sw:n:sig1'], ['sw:n:sig1']]);
  });
  it('does nothing for a closed trade, or with a Confirm made for buying', async () => {
    const t = held();
    await t.tap(`sw:c:sig1:${Math.floor(at('11:00:00').getTime() / 1000).toString(36)}`, at('11:00:10'));
    t.repo.trades[0].exitDay = '20261218';
    await t.tap('sw:n:sig1', at('11:00:00'));
    expect(t.orders.sell).not.toHaveBeenCalled();
    expect(t.answers[t.answers.length - 1]).toContain('closed');
  });
});
it('passes an answer on, and shows its text', async () => {
  const t = setup();
  await t.tap('sw:a:sig1:sold', at('11:00:00'));
  expect(t.checks.answer).toHaveBeenCalledWith('sig1', 'sold');
  expect(t.edits).toEqual([{ text: 'did sold', buttons: [] }]);
});
it('passes the kill switch on to the real orders', async () => expect(await setup().handler.killSwitch()).toEqual({ attempted: 2, sent: 1 }));
