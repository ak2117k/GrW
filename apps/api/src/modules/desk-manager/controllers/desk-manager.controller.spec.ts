import { DeskManagerController } from './desk-manager.controller';

function make() {
  const guard = { reset: jest.fn(), pause: jest.fn(), resume: jest.fn(), state: jest.fn(async () => ({ blocked: false })) };
  const runner = { wake: jest.fn() };
  return { c: new DeskManagerController({ ownerUserId: 'owner' } as never, guard as never, runner as never, {} as never), guard, runner };
}
const owner = { userId: 'owner' } as never;

describe("DeskManagerController: the owner's guard changes wake the manager", () => {
  it.each([
    ['reset', (c: DeskManagerController) => c.reset(owner)],
    ['pause', (c: DeskManagerController) => c.pause(owner, { scope: 'all', minutes: 30 })],
    ['resume', (c: DeskManagerController) => c.resume(owner)],
  ])('%s', async (_n, call) => {
    const t = make();
    await call(t.c);
    expect(t.runner.wake).toHaveBeenCalledTimes(1);
    expect(t.runner.wake).toHaveBeenCalledWith('guard_change');
  });

  it('a refused request (bad minutes) wakes nobody', async () => {
    const t = make();
    await expect(t.c.pause(owner, { minutes: 0 })).rejects.toThrow('minutes');
    expect(t.runner.wake).not.toHaveBeenCalled();
  });
});
