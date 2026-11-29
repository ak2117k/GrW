import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { TenantContextService } from './tenant-context.service';

describe('TenantContextService.runWithoutTenant', () => {
  const make = () => {
    const cls = new ClsService(new AsyncLocalStorage());
    return { cls, tenant: new TenantContextService(cls) };
  };

  it('outside any CLS context it THROWS and never runs fn (deliberate safety: keeps the execute-user worker path dead)', () => {
    const { cls, tenant } = make();
    expect(cls.isActive()).toBe(false);
    const fn = jest.fn(() => 7);
    expect(() => tenant.runWithoutTenant(fn)).toThrow(/No CLS context available/);
    expect(fn).not.toHaveBeenCalled();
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
