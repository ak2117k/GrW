import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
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

  it('unknown kind → 400; live bar not met / not paper → 409 carrying the facts checked; met → approved with the facts', async () => {
    const promotion = { approveLive: jest.fn() };
    const c = new KindStatusController(promotion as never);
    await expect(c.approveLive('nonsense', { user: { userId: 'u1' } })).rejects.toBeInstanceOf(BadRequestException);
    expect(promotion.approveLive).not.toHaveBeenCalled();

    const facts = { state: 'paper', liveBar: 'wait', record: { n: 30, openTrades: 1 } };
    promotion.approveLive.mockResolvedValueOnce({ approved: false, reason: 'live-bar-not-met', facts });
    const err = await c.approveLive('rates', { user: { userId: 'u1' } }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ reason: 'live-bar-not-met', facts });

    // a lost compare-and-set race three times → 503 (retryable), not 409
    promotion.approveLive.mockResolvedValueOnce({ approved: false, reason: 'busy', facts });
    const busy = await c.approveLive('rates', { user: { userId: 'u1' } }).catch((e) => e);
    expect(busy).toBeInstanceOf(ServiceUnavailableException);

    const out = { approved: true, facts: { ...facts, liveBar: 'met' }, status: { kind: 'rates', state: 'live' }, result: { kind: 'rates', state: 'live', changed: true } };
    promotion.approveLive.mockResolvedValueOnce(out);
    await expect(c.approveLive('rates', { user: { userId: 'u1' } })).resolves.toEqual({ status: out.status, result: out.result, facts: out.facts });
    expect(promotion.approveLive).toHaveBeenLastCalledWith('rates', expect.any(Date), 'u1');
  });
});
