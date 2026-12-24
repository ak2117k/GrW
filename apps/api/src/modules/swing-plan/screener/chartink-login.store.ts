import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { AuditService } from '../../../common/audit/audit.service';
import { KMS_PROVIDER, type KmsProvider } from '../../../common/crypto/kms/kms-provider.interface';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { encryptWithDataKey } from '../../credential-vault/crypto/field-cipher';
import { CredentialDecryptor } from '../../credential-vault/execution/credential-decryptor';
import { ChartinkClient, type ChartinkLogin } from './chartink.client';

const TARGET = 'chartink';
export const maskEmail = (email: string) => email.replace(/^(.).*(@.*)$/, '$1•••$2');

/** The owner's Chartink login: sealed like the broker login, opened only to sign in, never logged or sent to the page. */
@Injectable()
export class ChartinkLoginStore implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(KMS_PROVIDER) private readonly kms: KmsProvider,
    private readonly decryptor: CredentialDecryptor,
    private readonly audit: AuditService,
    private readonly client: ChartinkClient,
  ) {}

  onModuleInit(): void {
    this.use();
  }

  async status(): Promise<{ connected: boolean; email: string | null; lastError: string | null }> {
    const r = await this.prisma.chartinkLink.findUnique({ where: { id: 1 }, select: { emailMasked: true, lastError: true } });
    return { connected: !!r, email: r?.emailMasked ?? null, lastError: r?.lastError ?? null };
  }

  /** Saves the login only after Chartink has accepted it. */
  async connect(userId: string, login: ChartinkLogin): Promise<void> {
    await this.client.check(login);
    const dk = await this.kms.generateDataKey();
    try {
      const data = {
        userId, encEmail: encryptWithDataKey(login.email, dk.plaintext), encPassword: encryptWithDataKey(login.password, dk.plaintext),
        encDataKey: dk.wrapped, keyVersion: dk.keyVersion, emailMasked: maskEmail(login.email), lastError: null, connectedAt: new Date(),
      };
      await this.prisma.chartinkLink.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    } finally {
      dk.plaintext.fill(0);
    }
    await this.audit.append({ action: 'CREDENTIAL_CONNECT', userId, target: TARGET, meta: { emailMasked: maskEmail(login.email) } });
    this.use();
  }

  async disconnect(userId: string): Promise<void> {
    await this.prisma.chartinkLink.deleteMany({});
    await this.audit.append({ action: 'CREDENTIAL_DELETE', userId, target: TARGET });
    this.use();
  }

  async noteError(message: string | null): Promise<void> {
    await this.prisma.chartinkLink.updateMany({ data: { lastError: message } });
  }

  private use(): void {
    this.client.useLogin(async (use) => {
      const r = await this.prisma.chartinkLink.findUnique({ where: { id: 1 } });
      if (!r) return use(null);
      return this.decryptor.withDecryptedSecrets(r.userId, TARGET, { encDataKey: r.encDataKey, keyVersion: r.keyVersion, fields: { email: r.encEmail, password: r.encPassword } }, { reason: 'CHARTINK' }, use);
    });
  }
}
