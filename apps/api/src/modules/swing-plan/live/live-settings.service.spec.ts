import { DEFAULT_SETTINGS, type LiveSettings } from './live-limits';
import { LiveSettingsService } from './live-settings.service';

function setup(opts: { allowed?: string; saved?: LiveSettings; buttonBuys?: number; sales?: number } = {}) {
  const history: unknown[] = [];
  let saved = opts.saved ?? null;
  const repo = {
    settings: async () => saved,
    saveSettings: async (before: LiveSettings, after: LiveSettings, userId: string) => { history.push({ before, after, userId }); saved = after; },
    provenBuys: async () => ({ buttonBuys: opts.buttonBuys ?? 0, sales: opts.sales ?? 0 }),
  };
  return { service: new LiveSettingsService(repo as never, { SWING_PLAN_LIVE_ALLOWED: opts.allowed }), history, saved: () => saved };
}
const next = (over: Partial<LiveSettings>) => ({ ...DEFAULT_SETTINGS, ...over });

describe('LiveSettingsService', () => {
  it('starts Off with Rs 20,000 a trade', async () => expect(await setup().service.read()).toEqual({ mode: 'OFF', paused: false, perTrade: 20000, maxTotal: 500000, maxPerDay: 3, keepFree: 100000, dailyLoss: 10000 }));
  it('does not hide a failed read', async () => {
    const s = new LiveSettingsService({ settings: async () => { throw new Error('db down'); } } as never, {});
    await expect(s.read()).rejects.toThrow('db down');
  });
  it('saves lower risk at once and keeps a history', async () => {
    const t = setup();
    expect(await t.service.save(next({ perTrade: 10000 }), 'u1', false)).toEqual({ saved: true });
    expect(t.history).toEqual([{ before: DEFAULT_SETTINGS, after: next({ perTrade: 10000 }), userId: 'u1' }]);
  });
  it('asks before raising the risk, then saves', async () => {
    const t = setup();
    expect(await t.service.save(next({ perTrade: 25000 }), 'u1', false)).toEqual({ saved: false, confirm: ['Money per trade: Rs 20,000 -> Rs 25,000'] });
    expect(t.saved()).toBeNull();
    expect(await t.service.save(next({ perTrade: 25000 }), 'u1', true)).toEqual({ saved: true });
  });
  it('checks the ranges itself', async () => expect(setup().service.save(next({ perTrade: 5 }), 'u1', true)).rejects.toThrow('Money per trade'));
  it('saves nothing when nothing changed', async () => {
    const t = setup();
    expect(await t.service.save(next({}), 'u1', false)).toEqual({ saved: true });
    expect(t.history).toEqual([]);
  });
  it('stores only the known fields', async () => {
    const t = setup();
    await t.service.save({ ...next({ perTrade: 10000 }), extra: 1 }, 'u1', false);
    expect(t.saved()).toEqual(next({ perTrade: 10000 }));
  });
  it.each(['BUTTON', 'AUTO'] as const)('refuses %s while the server lock is on', async (mode) => {
    for (const allowed of [undefined, 'false', 'yes']) await expect(setup({ allowed, buttonBuys: 10, sales: 1 }).service.save(next({ mode }), 'u1', true)).rejects.toThrow('locked');
  });
  it('allows Button once the lock is open', async () => expect(await setup({ allowed: 'true' }).service.save(next({ mode: 'BUTTON' }), 'u1', true)).toEqual({ saved: true }));
  it.each([[9, 1], [10, 0]])('refuses Automatic after %i button buys and %i sales', async (buttonBuys, sales) =>
    expect(setup({ allowed: 'true', buttonBuys, sales }).service.save(next({ mode: 'AUTO' }), 'u1', true)).rejects.toThrow('10 real button buys'));
  it('allows Automatic after 10 button buys and one sale', async () => expect(await setup({ allowed: 'true', buttonBuys: 10, sales: 1 }).service.save(next({ mode: 'AUTO' }), 'u1', true)).toEqual({ saved: true }));
});
