import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { CredentialVaultModule } from '../credential-vault/credential-vault.module';
import { parseSignalTraderConfig } from '../signal-trader/domain/signal-trader.config';
import { PAPER_MIRROR_CONFIG, PaperMirrorService } from './paper-mirror.service';

/** Global: EntryEnginePaperService is provided by several modules (engine, re-entry, AI setups) and each needs this. */
@Global()
@Module({
  imports: [PrismaModule, CredentialVaultModule],
  providers: [PaperMirrorService, { provide: PAPER_MIRROR_CONFIG, useFactory: () => parseSignalTraderConfig(process.env) }],
  exports: [PaperMirrorService],
})
export class PaperMirrorModule {}
