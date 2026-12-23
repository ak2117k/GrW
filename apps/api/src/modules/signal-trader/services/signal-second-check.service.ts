import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { agentGatesJob } from '../../ai-assist/assist-slot';
import type { SignalSheet } from '../../market-sheet/services/market-sheet.service';
import { judgeDecision, type JudgeVerdict } from '../domain/judge';
import { SECOND_CHECK_JOB, SHEET_SECTION, secondPacket, sheetHasData } from '../domain/second-check';
import type { SignalTraderConfig } from '../domain/signal-trader.config';
import { SIGNAL_TRADER_CONFIG, SIGNAL_TRADER_ENV } from '../signal-trader.tokens';
import { SignalJudgeService } from './signal-judge.service';

/** The sheet may take this long after the real answer (its OI can come from a fetch). */
const SHEET_WAIT_MS = 20_000;
const CALL_MS = 240_000;

export interface SecondCheckInput {
  decisionId: string;
  signalId: string;
  now: Date;
  /** Exactly what the real judge was sent. */
  packet: Record<string, unknown>;
  system: string;
  first: { verdict: JudgeVerdict; take: boolean; effectiveConfidence: number; latencyMs: number };
  cluster: { agreeCount: number; conflict: boolean };
  sheet: Promise<SignalSheet | null>;
}

/**
 * THE SILENT SECOND SIGNAL CHECK (stage 4, 2026-12-23). After the real judge has answered, the same model gets the same
 * packet and prompt plus the market sheet, and its answer is stored in signal_second_checks beside the real one. Nothing
 * reads it back into a decision: it exists to be compared on outcomes.
 *
 * SIGNAL_SECOND_CHECK=shadow switches it on (default off). It runs only when a separate AI container serves its job, so
 * it can never take a slot a live exit or a real signal check needs.
 */
@Injectable()
export class SignalSecondCheckService {
  private readonly log = new Logger(SignalSecondCheckService.name);

  /** Overridable in tests. */
  ownContainer: () => boolean = () => agentGatesJob(SECOND_CHECK_JOB);

  constructor(
    private readonly judge: SignalJudgeService,
    private readonly prisma: PrismaService,
    @Inject(SIGNAL_TRADER_CONFIG) private readonly cfg: SignalTraderConfig,
    @Optional() @Inject(SIGNAL_TRADER_ENV) private readonly env: Record<string, string | undefined> = {},
  ) {}

  enabled(): boolean {
    return String(this.env.SIGNAL_SECOND_CHECK ?? '').trim().toLowerCase() === 'shadow' && this.ownContainer();
  }

  /** Never throws and is never awaited by a decision. */
  async run(i: SecondCheckInput): Promise<void> {
    try {
      if (!this.enabled()) return;
      const sheet = await inTime(i.sheet, SHEET_WAIT_MS);
      if (!sheetHasData(sheet)) return;
      const packet = secondPacket(i.packet, sheet);
      const out = await this.judge.judge(packet, {
        model: this.cfg.judgeModel, timeoutMs: CALL_MS, slotWaitMs: CALL_MS, userId: this.cfg.ownerUserId,
        system: `${i.system}\n\n${SHEET_SECTION}`, job: SECOND_CHECK_JOB,
      });
      const second = out.ok ? { ...out.verdict, ...pick(judgeDecision(out.verdict, i.cluster, this.cfg)) } : { unavailable: out.reason, detail: out.detail };
      await this.prisma.signalSecondCheck.create({
        data: {
          id: randomUUID(), decisionId: i.decisionId, signalId: i.signalId, at: i.now, promptVersion: String(packet.promptVersion), model: this.cfg.judgeModel,
          first: json({ ...i.first.verdict, take: i.first.take, effectiveConfidence: i.first.effectiveConfidence, latencyMs: i.first.latencyMs }),
          second: json(second), sheet: json(sheet), latencyMs: out.latencyMs,
        },
      });
    } catch (err) {
      this.log.warn(`[second-check] ${i.decisionId}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

const pick = (d: { take: boolean; effectiveConfidence: number }) => ({ take: d.take, effectiveConfidence: d.effectiveConfidence });
const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

function inTime<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
    timer.unref?.();
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
