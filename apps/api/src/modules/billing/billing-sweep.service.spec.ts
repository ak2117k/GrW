import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { TenantContextService } from '../../common/tenant/tenant-context.service';
import { BillingSweepService } from './billing-sweep.service';

/**
 * The 02:00 IST lapse sweep is an @Cron: Nest's scheduler gives it NO CLS context. The prod
 * failure (every night) was `runWithoutTenant` -> `ClsService.set` -> "No CLS context
 * available". These cases run the cron method exactly as the scheduler does: outside any
 * `cls.run`.
 */
describe('BillingSweepService (cron, no CLS context)', () => {
  function harness(lapsed: Array<{ userId: string; segment: string }>) {
    const cls = new ClsService(new AsyncLocalStorage());
    const tenant = new TenantContextService(cls);
    const seenTenant: unknown[] = [];
    const prisma = {
      subscription: {
        findMany: jest.fn(async () => {
          seenTenant.push(tenant.get());
          return lapsed;
        }),
        updateMany: jest.fn(async () => ({ count: lapsed.length })),
      },
    };
    const audit = { append: jest.fn(async () => ({ seq: 1n, hash: 'h' })) };
    const sweep = new BillingSweepService(prisma as never, tenant, audit as never, cls);
    return { cls, sweep, prisma, audit, seenTenant };
  }

  it('runs to completion with no active CLS context and expires a lapsed ACTIVE row', async () => {
    const h = harness([{ userId: 'u1', segment: 'INTRADAY' }]);
    expect(h.cls.isActive()).toBe(false);

    await expect(h.sweep.runDailySweep()).resolves.toBeUndefined();

    expect(h.prisma.subscription.updateMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', expiresAt: { lt: expect.any(Date) } },
      data: { status: 'EXPIRED' },
    });
    expect(h.audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'BILLING_ACCESS_REVOKED_LAPSE', userId: 'u1' }),
    );
    // Unscoped: the query saw no tenant (system scope), not "scoped to nobody".
    expect(h.seenTenant).toEqual([undefined]);
  });

  it('nothing lapsed -> no update, no audit, no throw', async () => {
    const h = harness([]);
    await expect(h.sweep.runDailySweep()).resolves.toBeUndefined();
    expect(h.prisma.subscription.updateMany).not.toHaveBeenCalled();
    expect(h.audit.append).not.toHaveBeenCalled();
  });
});
