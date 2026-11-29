import { TelegramListenerService } from '../services/telegram-listener.service';

function build(findListenable: () => Promise<unknown>) {
  const store = { findListenable: jest.fn(findListenable) };
  const config = { get: (k: string) => (k === 'HUB_OWNER_USER_ID' ? ' u1 ' : k === 'TELEGRAM_READER' ? 'on' : undefined) };
  const svc = new TelegramListenerService(config as any, {} as any, { emit: jest.fn() } as any, store as any, { create: jest.fn() } as any);
  return { svc, store };
}

describe('TelegramListenerService.hasListenableSession (ops-manager reconnect repair)', () => {
  it('true when the owner has a stored listenable session (same lookup as start())', async () => {
    const { svc, store } = build(async () => ({ userId: 'u1' }));
    expect(await svc.hasListenableSession()).toBe(true);
    expect(store.findListenable).toHaveBeenCalledWith('u1');
  });

  it('false when none is stored, and false (never a throw) when the lookup fails', async () => {
    expect(await build(async () => null).svc.hasListenableSession()).toBe(false);
    expect(
      await build(async () => {
        throw new Error('db down');
      }).svc.hasListenableSession(),
    ).toBe(false);
  });
});
