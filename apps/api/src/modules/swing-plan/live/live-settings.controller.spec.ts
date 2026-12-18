import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { FakeLiveRepo } from './testing/fake-live';
import { LiveSettingsController } from './live-settings.controller';
import { LiveSettingsService } from './live-settings.service';

const make = (repo = new FakeLiveRepo(), env = {}) => new LiveSettingsController(new LiveSettingsService(repo as never, env), repo as never, env);

describe('LiveSettingsController', () => {
  it('is for admins only', () => expect(Reflect.getMetadata(ROLES_KEY, LiveSettingsController)).toEqual(['ADMIN']));
  it('shows the settings, the lock and the money in use', async () => {
    const repo = new FakeLiveRepo();
    repo.trades.push({ id: 'a', qty: 48, sold: 8, buy: 100, exitDay: null } as never);
    expect(await make(repo).get()).toEqual({ settings: repo.saved, locked: true, autoAllowed: false, used: 4000, trades: 1, lastChange: null });
  });
  it('shows real trades next to their paper trades', async () => {
    const repo = { realTrades: async () => [
      { id: 'a', symbol: 'ABC', buyDay: '20261218', qty: 48, buy: 415.4, sold: 0, soldValue: 0, stopId: 'G1', stopOk: true, stopPrice: 332.3, exitDay: null, reason: null, paper: { buy: 415, lastClose: 430, exitPrice: null } },
      { id: 'b', symbol: 'XYZ', buyDay: '20261201', qty: 10, buy: 100, sold: 10, soldValue: 800, stopId: null, stopOk: false, stopPrice: 80, exitDay: '20261210', reason: 'STOP', paper: null },
    ] };
    const list = await new LiveSettingsController({} as never, repo as never, {}).real();
    expect(list[0]).toEqual({ id: 'a', symbol: 'ABC', buyDay: '20261218', qty: 48, sold: 0, buy: 415.4, paperBuy: 415, stop: 332.3, stopSet: true, price: 430, percent: expect.closeTo(3.21, 1), paperPercent: expect.closeTo(3.31, 1), profit: expect.closeTo(641, 0), exitDay: null, reason: null });
    expect(list[1]).toMatchObject({ price: 80, percent: expect.closeTo(-20.3, 5), paperBuy: null, paperPercent: null, stopSet: false, profit: expect.closeTo(-203, 5) });
  });
  it('passes the change, the user and the confirmation on', async () => {
    const save = jest.fn(async () => ({ saved: true }));
    const c = new LiveSettingsController({ save } as never, {} as never, {});
    expect(await c.put({ settings: { mode: 'OFF' }, confirmed: true }, 'u1')).toEqual({ saved: true });
    expect(save).toHaveBeenCalledWith({ mode: 'OFF' }, 'u1', true);
    await c.put({ settings: {}, confirmed: 'yes' } as never, 'u1');
    expect(save).toHaveBeenLastCalledWith({}, 'u1', false);
  });
});
