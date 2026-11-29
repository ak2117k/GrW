import type { ContractWindow, JobTriggers, Repair, RepairContext, RepairId, RepairOutcome } from '../domain/ops.types';
import type { OpsRepository } from '../repositories/ops.repository';
import { isAnyVenueOpen, liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { RERUN_JOBS, errText, rerunJobSpec } from './rerun-job';
import { reseedLevelsSpec, type LevelReseeder } from './reseed-levels';
import { reconnectTelegramReaderSpec, type TelegramReconnector } from './reconnect-telegram-reader';
import { resubscribeFeedTokenSpec, type FeedResubscriber } from './resubscribe-feed-token';
import { rerunSelfReviewStageSpec, type SelfReviewRerunner } from './rerun-self-review-stage';
import { markStuckDeskRunSpec, markStuckExitExecutionSpec, type StuckRowsDb } from './mark-stuck';

/**
 * Allowlisted runtime repairs (ops manager, spec §4). Each is a coded action behind a guard (window, max per IST
 * day, cool-down). None touches orders, positions, trackers, exit authority, limits or config; the two mark-stuck
 * repairs write one bookkeeping row kind each, with the evidence returned in `detail.evidence`.
 *
 * The guard only READS ops_actions (actionsToday / lastAction, which ignore SKIPPED rows); the Task 3 loop writes
 * one ops_actions row per run, with repair_id = `detail.actionKey ?? repair.id`. A per-target repair (reseed-levels,
 * resubscribe-feed-token) acts on ONE target per run and keys its limits by `<id>:<target>`.
 */

/** A repair before its guard: the action plus its limits. */
export interface RepairSpec {
  id: RepairId;
  window: ContractWindow | 'off-session';
  maxPerDay: number;
  cooldownMin: number;
  /** Targets named by the incident (e.g. underlyings); absent = one key, the repair id. Empty = nothing to do. */
  targets?(ctx: RepairContext): string[] | Promise<string[]>;
  act(ctx: RepairContext, target: string | null): Promise<RepairOutcome>;
}

export interface RepairGuardDeps {
  repo: Pick<OpsRepository, 'actionsToday' | 'lastAction'>;
  /** Any venue trading now (default: the holiday- and late-close-aware isAnyVenueOpen). */
  venueOpen?: (now: Date) => boolean;
  /** Task 2's windowOpen, for ContractWindow values other than 'always'. Missing → those windows count as closed. */
  windowOpen?: (w: ContractWindow, now: Date) => boolean;
}

export interface RepairDeps extends RepairGuardDeps {
  triggers?: JobTriggers;
  levels?: LevelReseeder;
  telegram?: TelegramReconnector;
  hub?: FeedResubscriber;
  selfReview?: SelfReviewRerunner;
  db?: StuckRowsDb;
  /** How long a long job / self-review is awaited before the repair reports it started (default 60 s). */
  waitMs?: number;
}

/** Every repair id buildRepairs returns (Task 2's KNOWN_REPAIR_IDS mirrors this). */
export const REPAIR_IDS: readonly RepairId[] = [
  ...Object.keys(RERUN_JOBS).map((j) => `rerun-job:${j}`),
  'reseed-levels',
  'reconnect-telegram-reader',
  'resubscribe-feed-token',
  'rerun-self-review-stage',
  'mark-stuck-exit-execution',
  'mark-stuck-desk-run',
];

const defaultVenueOpen = (now: Date) => isAnyVenueOpen(liveSessionClock(), now);

function windowIsOpen(w: RepairSpec['window'], now: Date, deps: RepairGuardDeps): boolean {
  if (w === 'always') return true;
  if (w === 'off-session') return !(deps.venueOpen ?? defaultVenueOpen)(now);
  return deps.windowOpen ? deps.windowOpen(w, now) : false;
}

const skipped = (actionKey: string, reason: string, extra: Record<string, unknown> = {}): RepairOutcome => ({
  outcome: 'SKIPPED',
  detail: { actionKey, reason, ...extra },
});

/**
 * Wraps a spec in its guard. Outside the window → SKIPPED (reason). Per target, in order: at maxPerDay attempts
 * today, or inside the cool-down since the last attempt → that target is passed over; the first eligible target
 * is acted on. None eligible → SKIPPED with every reason. A throwing action → FAILED. Never throws.
 */
export function guarded(spec: RepairSpec, deps: RepairGuardDeps): Repair {
  return {
    id: spec.id,
    window: spec.window,
    maxPerDay: spec.maxPerDay,
    cooldownMin: spec.cooldownMin,
    async run(ctx: RepairContext): Promise<RepairOutcome> {
      const now = ctx.now;
      try {
        if (!windowIsOpen(spec.window, now, deps)) return skipped(spec.id, `outside window ${spec.window}`);
        const targets: Array<string | null> = spec.targets ? await spec.targets(ctx) : [null];
        if (targets.length === 0) return skipped(spec.id, 'no target named by the incident');
        const blocked: Array<{ actionKey: string; reason: string }> = [];
        for (const target of targets) {
          const actionKey = target ? `${spec.id}:${target}` : spec.id;
          const today = await deps.repo.actionsToday(actionKey, now);
          if (today >= spec.maxPerDay) {
            blocked.push({ actionKey, reason: `maxPerDay ${spec.maxPerDay} reached (${today} today)` });
            continue;
          }
          if (spec.cooldownMin > 0) {
            const last = await deps.repo.lastAction(actionKey);
            const sinceMin = last ? (now.getTime() - new Date(last.at).getTime()) / 60_000 : Infinity;
            if (sinceMin < spec.cooldownMin) {
              blocked.push({ actionKey, reason: `cooldown ${spec.cooldownMin} min (last attempt ${Math.floor(sinceMin)} min ago)` });
              continue;
            }
          }
          try {
            const out = await spec.act(ctx, target);
            return { outcome: out.outcome, detail: { ...out.detail, actionKey, ...(blocked.length ? { passedOver: blocked } : {}) } };
          } catch (err) {
            return { outcome: 'FAILED', detail: { actionKey, error: errText(err) } };
          }
        }
        return skipped(blocked[0].actionKey, blocked.map((b) => `${b.actionKey}: ${b.reason}`).join('; '), { blocked });
      } catch (err) {
        return { outcome: 'FAILED', detail: { actionKey: spec.id, error: `guard: ${errText(err)}` } };
      }
    },
  };
}

/** The allowlist, in a fixed order, each behind its guard. A missing dependency makes its repair SKIP, never vanish. */
export function buildRepairs(deps: RepairDeps): Repair[] {
  const specs: RepairSpec[] = [
    ...Object.keys(RERUN_JOBS).map((alias) => rerunJobSpec(alias, { triggers: deps.triggers, waitMs: deps.waitMs })),
    reseedLevelsSpec({ levels: deps.levels }),
    reconnectTelegramReaderSpec({ telegram: deps.telegram }),
    resubscribeFeedTokenSpec({ hub: deps.hub }),
    rerunSelfReviewStageSpec({ selfReview: deps.selfReview, waitMs: deps.waitMs }),
    markStuckExitExecutionSpec({ db: deps.db }),
    markStuckDeskRunSpec({ db: deps.db }),
  ];
  return specs.map((s) => guarded(s, deps));
}

export type { LevelReseeder, TelegramReconnector, FeedResubscriber, SelfReviewRerunner, StuckRowsDb };
