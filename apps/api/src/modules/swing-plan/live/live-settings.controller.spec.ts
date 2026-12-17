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
  it('passes the change, the user and the confirmation on', async () => {
    const save = jest.fn(async () => ({ saved: true }));
    const c = new LiveSettingsController({ save } as never, {} as never, {});
    expect(await c.put({ settings: { mode: 'OFF' }, confirmed: true }, 'u1')).toEqual({ saved: true });
    expect(save).toHaveBeenCalledWith({ mode: 'OFF' }, 'u1', true);
    await c.put({ settings: {}, confirmed: 'yes' } as never, 'u1');
    expect(save).toHaveBeenLastCalledWith({}, 'u1', false);
  });
});
