import { LocalKmsProvider } from '../../../common/crypto/kms/local-kms.provider';
import { CredentialDecryptor } from '../../credential-vault/execution/credential-decryptor';
import type { ChartinkClient, ChartinkLogin, LoginSource } from './chartink.client';
import { ChartinkLoginStore, maskEmail } from './chartink-login.store';

const before = process.env.ENCRYPTION_KEY;
beforeAll(() => { process.env.ENCRYPTION_KEY = 'a'.repeat(64); });
afterAll(() => { if (before === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = before; });

function setup(accepts = true) {
  let row: Record<string, unknown> | null = null;
  const audits: unknown[] = [];
  const prisma = {
    chartinkLink: {
      findUnique: async () => row, deleteMany: async () => { row = null; }, updateMany: async () => undefined,
      upsert: async ({ create }: { create: Record<string, unknown> }) => { row = create; },
    },
  };
  const audit = { append: async (a: unknown) => { audits.push(a); } };
  const kms = new LocalKmsProvider();
  let source: LoginSource = (use) => use(null);
  const client = { useLogin: (s: LoginSource) => { source = s; }, check: async () => { if (!accepts) throw new Error('refused'); } };
  const store = new ChartinkLoginStore(prisma as never, kms, new CredentialDecryptor(prisma as never, kms, audit as never), audit as never, client as unknown as ChartinkClient);
  store.onModuleInit();
  return { store, audits, row: () => row, read: () => source(async (l: ChartinkLogin | null) => l && { ...l }) };
}
const login = { email: 'someone@example.com', password: 'S3cret-pass' };

it('stores the login sealed, and only the client gets it back', async () => {
  const w = setup();
  await w.store.connect('u', login);
  expect(JSON.stringify([w.row(), w.audits, await w.store.status()])).not.toMatch(/S3cret|someone/);
  expect(await w.read()).toEqual(login);
  await w.store.disconnect('u');
  expect(await w.read()).toBeNull();
});
it('saves nothing when Chartink refuses it', async () => {
  const w = setup(false);
  await expect(w.store.connect('u', login)).rejects.toThrow('refused');
  expect(w.row()).toBeNull();
});
it('masks the email', () => expect(maskEmail('someone@example.com')).toBe('s•••@example.com'));
