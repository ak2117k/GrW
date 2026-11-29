import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { TenantContextService } from './tenant-context.service';

describe('TenantContextService.runWithoutTenant', () => {
  const make = () => {
    const cls = new ClsService(new AsyncLocalStorage());
    return { cls, tenant: new TenantContextService(cls) };
  };

  it('outside any CLS context (cron / Bull worker / timer) runs fn instead of throwing', async () => {
    const { cls, tenant } = make();
    expect(cls.isActive()).toBe(false);
    expect(tenant.runWithoutTenant(() => 7)).toBe(7);
    await expect(tenant.runWithoutTenant(async () => tenant.get())).resolves.toBeUndefined();
  });

  it('inside a request context still clears the tenant for fn and restores it after', async () => {
    const { cls, tenant } = make();
    await cls.run(async () => {
      tenant.set({ userId: 'u1', role: 'USER' });
      const inside = await tenant.runWithoutTenant(async () => tenant.get());
      expect(inside).toBeUndefined();
      expect(tenant.get()).toEqual({ userId: 'u1', role: 'USER' });
    });
  });
});
