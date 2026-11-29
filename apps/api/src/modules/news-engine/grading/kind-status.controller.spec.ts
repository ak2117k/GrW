import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { isNewsEngineOwner, KindStatusController, NewsEngineOwnerGuard } from './kind-status.controller';

const ctxOf = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;
const config = (owner: string) => ({ get: () => owner }) as never;

describe('KindStatusController', () => {
  it('POST /api/news-engine/kinds/:kind/approve-live behind the owner guard', () => {
    expect(Reflect.getMetadata(PATH_METADATA, KindStatusController)).toBe('api/news-engine/kinds');
    const handler = KindStatusController.prototype.approveLive;
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':kind/approve-live');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(GUARDS_METADATA, KindStatusController)).toEqual([NewsEngineOwnerGuard]);
  });

  it('owner guard: only HUB_OWNER_USER_ID; M7 fails closed when it is unset (no ADMIN fallback); no JWT user → 403', () => {
    expect(isNewsEngineOwner({ userId: 'u1', role: 'USER' }, 'u1')).toBe(true);
    expect(isNewsEngineOwner({ userId: 'u2', role: 'ADMIN' }, 'u1')).toBe(false);
    expect(isNewsEngineOwner({ userId: 'u2', role: 'ADMIN' }, '')).toBe(false);
    expect(isNewsEngineOwner(undefined, '')).toBe(false);
    const guard = new NewsEngineOwnerGuard(config('u1'));
    expect(guard.canActivate(ctxOf({ userId: 'u1' }))).toBe(true);
    expect(() => guard.canActivate(ctxOf({ userId: 'u9', role: 'ADMIN' }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctxOf(undefined))).toThrow(ForbiddenException);
    expect(() => new NewsEngineOwnerGuard(config('')).canActivate(ctxOf({ userId: 'u1', role: 'ADMIN' }))).toThrow(ForbiddenException);
  });

  it('unknown kind → 400; kind not awaiting an OK → 409; awaiting → approve and return the status', async () => {
    const promotion = { approveLive: jest.fn() };
    const c = new KindStatusController(promotion as never);
    await expect(c.approveLive('nonsense', { user: { userId: 'u1' } })).rejects.toBeInstanceOf(BadRequestException);
    expect(promotion.approveLive).not.toHaveBeenCalled();

    promotion.approveLive.mockResolvedValueOnce(null);
    await expect(c.approveLive('rates', { user: { userId: 'u1' } })).rejects.toBeInstanceOf(ConflictException);

    const out = { status: { kind: 'rates', state: 'live' }, result: { kind: 'rates', state: 'live', changed: true } };
    promotion.approveLive.mockResolvedValueOnce(out);
    await expect(c.approveLive('rates', { user: { userId: 'u1' } })).resolves.toBe(out);
    expect(promotion.approveLive).toHaveBeenLastCalledWith('rates', expect.any(Date), 'u1');
  });
});
