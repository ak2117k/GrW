import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import type { Env } from '../services/swing-plan.deps';
import { DEFAULT_SETTINGS, type LiveSettings, riskRaised, settingsError } from './live-limits';
import { SwingLiveRepository } from './swing-live.repository';

const BUYS_BEFORE_AUTO = 10;

/** The master lock on the server. Open only for the exact word `true`. */
export const liveAllowed = (env: Env) => env.SWING_PLAN_LIVE_ALLOWED === 'true';

@Injectable()
export class LiveSettingsService {
  constructor(
    private readonly repo: SwingLiveRepository,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
  ) {}

  /** Always from the database. Throws when it can't be read, and then nothing may be bought. */
  async read(): Promise<LiveSettings> {
    return (await this.repo.settings()) ?? DEFAULT_SETTINGS;
  }

  /** Lower risk is saved at once. Higher risk returns the list of changes until `confirmed` is true. */
  async save(input: unknown, userId: string, confirmed: boolean): Promise<{ saved: true } | { saved: false; confirm: string[] }> {
    const wrong = settingsError(input);
    if (wrong) throw new BadRequestException(wrong);
    const { mode, paused, perTrade, maxTotal, maxPerDay, keepFree, dailyLoss } = input as LiveSettings;
    const after: LiveSettings = { mode, paused, perTrade, maxTotal, maxPerDay, keepFree, dailyLoss };
    if (mode !== 'OFF' && !liveAllowed(this.env)) throw new BadRequestException('Real buying is locked on the server');
    if (mode === 'AUTO' && !(await this.autoAllowed())) throw new BadRequestException(`Automatic needs ${BUYS_BEFORE_AUTO} real button buys and one completed sale first`);
    const before = await this.read();
    if (JSON.stringify(before) === JSON.stringify(after)) return { saved: true };
    const confirm = riskRaised(before, after);
    if (confirm.length && !confirmed) return { saved: false, confirm };
    await this.repo.saveSettings(before, after, userId);
    return { saved: true };
  }

  async autoAllowed(): Promise<boolean> {
    const { buttonBuys, sales } = await this.repo.provenBuys();
    return liveAllowed(this.env) && buttonBuys >= BUYS_BEFORE_AUTO && sales >= 1;
  }
}
