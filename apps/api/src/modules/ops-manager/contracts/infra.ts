/**
 * INFRA contracts measurable from inside the app (seeded from docs/reviews/2026-11-29-full-check/infra.md):
 * the AI transport and Telegram delivery. Disk, backups, restore test, containers and TLS are host-side
 * and belong to the host watchdog (Task 9), not here.
 */
import { AI_SKIP_ERROR_CLASSES, type HealthContract, type ProbeDeps } from '../domain/ops.types';
import { MCX_HOLIDAYS } from '../../market-data/services/mcx-holidays';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { DAY_MS, HOUR_MS, REALERT_MIN, asDate, asNum, green, iso, red } from './probe-kit';

/** ai_calls failure-rate limit per job over 1 h (brief: < 10 %). */
export const AI_FAILURE_RATE_MAX = 0.1;
/** Fewer calls than this in the hour is too small a sample to judge a rate. */
export const AI_FAILURE_MIN_CALLS = 5;

type AiJobRow = { job: string; calls: unknown; errors: unknown; skipped?: unknown; maxErrorClass: string | null };

/** `trading`: jobs served by the trading agent (sentinel/desk/entry/signal judges); `other`: everything else. */
function aiFailureRate(group: 'trading' | 'other'): HealthContract {
  return {
    id: `infra.ai-calls-failure-rate.${group}`,
    module: 'ai-gateway',
    files: ['apps/api/src/modules/ai-gateway/', 'config/ai-agents.json'],
    purpose: `every ${group === 'trading' ? 'trading-agent' : 'non-trading'} AI job fails < ${AI_FAILURE_RATE_MAX * 100} % of its calls over the last hour`,
    when: group === 'trading' ? 'any-venue' : 'always',
    severity: group === 'trading' ? 'TRADING' : 'DATA',
    realertMin: group === 'trading' ? REALERT_MIN.TRADING : REALERT_MIN.DATA,
    repairs: [],
    async probe({ prisma, now }: ProbeDeps) {
      const since = new Date(now.getTime() - HOUR_MS);
      // By-design skips (never dispatched) are neither attempts nor failures: counted apart as `skipped`.
      const skips = [...AI_SKIP_ERROR_CLASSES];
      const rows =
        group === 'trading'
          ? await prisma.$queryRaw<AiJobRow[]>`
              /* ops:ai-failure-trading */
              SELECT job,
                     count(*) FILTER (WHERE "errorClass" IS NULL OR NOT ("errorClass" = ANY(${skips}))) AS calls,
                     count("errorClass") FILTER (WHERE NOT ("errorClass" = ANY(${skips}))) AS errors,
                     count(*) FILTER (WHERE "errorClass" = ANY(${skips})) AS skipped,
                     max("errorClass") FILTER (WHERE NOT ("errorClass" = ANY(${skips}))) AS "maxErrorClass"
              FROM "ai_calls" WHERE "createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND agent = 'trading'
              GROUP BY job`
          : await prisma.$queryRaw<AiJobRow[]>`
              /* ops:ai-failure-other */
              SELECT job,
                     count(*) FILTER (WHERE "errorClass" IS NULL OR NOT ("errorClass" = ANY(${skips}))) AS calls,
                     count("errorClass") FILTER (WHERE NOT ("errorClass" = ANY(${skips}))) AS errors,
                     count(*) FILTER (WHERE "errorClass" = ANY(${skips})) AS skipped,
                     max("errorClass") FILTER (WHERE NOT ("errorClass" = ANY(${skips}))) AS "maxErrorClass"
              FROM "ai_calls" WHERE "createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND agent IS DISTINCT FROM 'trading'
              GROUP BY job`;
      const judged = rows.filter((r) => asNum(r.calls) >= AI_FAILURE_MIN_CALLS);
      const bad = judged
        .map((r) => ({ job: r.job, calls: asNum(r.calls), errors: asNum(r.errors), maxErrorClass: r.maxErrorClass }))
        .filter((r) => r.errors / r.calls >= AI_FAILURE_RATE_MAX)
        .sort((a, b) => b.errors / b.calls - a.errors / a.calls);
      const calls = rows.reduce((s, r) => s + asNum(r.calls), 0);
      const errors = rows.reduce((s, r) => s + asNum(r.errors), 0);
      const numbers = {
        jobs1h: rows.length,
        calls1h: calls,
        errors1h: errors,
        skipped1h: rows.reduce((s, r) => s + asNum(r.skipped), 0),
        failingJobs: bad.map((b) => b.job).join(',') || null,
        worstRatePct: bad[0] ? Math.round((bad[0].errors / bad[0].calls) * 1000) / 10 : 0,
        maxErrorClass: bad[0]?.maxErrorClass ?? null,
      };
      return bad.length === 0
        ? green(numbers, `${calls} calls, ${errors} errors over ${rows.length} jobs in 1 h`)
        : red(numbers, `AI jobs failing ≥ ${AI_FAILURE_RATE_MAX * 100} % in 1 h: ${bad.map((b) => `${b.job} ${b.errors}/${b.calls}`).join(', ')}`);
    },
  };
}

const telegramOutbox: HealthContract = {
  id: 'infra.telegram-outbox-delivered',
  module: 'notifications',
  files: ['apps/api/src/common/utils/telegram-outbox.ts', 'apps/api/src/common/utils/ops-alert.ts'],
  purpose: 'no Telegram send failed (telegram_outbox ok=false) in the last 24 h — owner alerts reach the owner',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ total: unknown; failed: unknown; lastFailedAt: unknown; lastError: string | null }>>`
      /* ops:telegram-outbox */
      SELECT count(*) AS total,
             count(*) FILTER (WHERE ok = false) AS failed,
             max(sent_at) FILTER (WHERE ok = false) AS "lastFailedAt",
             left(max(error) FILTER (WHERE ok = false), 200) AS "lastError"
      FROM "telegram_outbox" WHERE sent_at >= ${since}`;
    const failed = asNum(rows[0]?.failed);
    const numbers = {
      sent24h: asNum(rows[0]?.total),
      failed24h: failed,
      lastFailedAt: iso(asDate(rows[0]?.lastFailedAt)),
      lastError: rows[0]?.lastError ?? null,
    };
    return failed === 0
      ? green(numbers, `${numbers.sent24h} sends, none failed in 24 h`)
      : red(numbers, `${failed} Telegram send(s) failed in 24 h: ${numbers.lastError ?? ''}`.trim());
  },
};

/**
 * The MCX year missing from `lists` and needed at `now`, or null — calendarGap's timing (this year; from December
 * also next year) over the MCX list. Mirrors how the clock READS that list, not hasCalendarFor's length rule:
 * SessionClock.mcxDay looks a date up in MCX_HOLIDAYS[year] and, when the year has no entry for it, falls back to
 * the NSE/generic list — an empty list and a missing year behave alike there. Only the author can say whether a
 * year was checked, so a present key (even `2026: []` = checked, no MCX-only closures) counts as covered and an
 * absent key does not. NSE uses the clock's own calendarGap (hasCalendarFor: a non-empty list).
 */
export function mcxCalendarGap(now: Date, lists: Readonly<Record<number, readonly unknown[]>> = MCX_HOLIDAYS): number | null {
  const ist = new Date(now.getTime() + 5.5 * HOUR_MS);
  const year = ist.getUTCFullYear();
  if (!(year in lists)) return year;
  if (ist.getUTCMonth() === 11 && !(year + 1 in lists)) return year + 1;
  return null;
}

/**
 * The trading calendar knows the coming year. SessionClock.calendarGap is the clock's own check (NSE list for
 * this year, and from December next year's); MCX keeps its own list (mcx-holidays.ts), checked the same way.
 * Without them every holiday is a "trading day": contracts page on closed markets and jobs run for nothing.
 */
const holidayCalendar: HealthContract = {
  id: 'infra.holiday-calendar-present',
  module: 'market-data',
  files: ['apps/api/src/modules/market-data/services/market-holidays.service.ts', 'apps/api/src/modules/market-data/services/mcx-holidays.ts'],
  purpose: "the NSE and MCX holiday lists cover this year and, from December, next year (else holidays count as trading days)",
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ now }: ProbeDeps) {
    const nseGap = liveSessionClock().calendarGap(now);
    const ist = new Date(now.getTime() + 5.5 * HOUR_MS);
    const year = ist.getUTCFullYear();
    const december = ist.getUTCMonth() === 11;
    const mcxGap = mcxCalendarGap(now);
    const missingYear = nseGap ?? mcxGap;
    const numbers = { year, nseMissingYear: nseGap, mcxMissingYear: mcxGap, missingYear };
    if (missingYear === null) return green(numbers, `holiday lists present for ${december ? `${year} and ${year + 1}` : year}`);
    const which = [nseGap !== null ? `NSE ${nseGap}` : null, mcxGap !== null ? `MCX ${mcxGap}` : null].filter(Boolean).join(', ');
    return red(numbers, `holiday calendar missing: ${which} (market-holidays.service.ts / mcx-holidays.ts)`);
  },
};

export const INFRA_CONTRACTS: HealthContract[] = [aiFailureRate('trading'), aiFailureRate('other'), telegramOutbox, holidayCalendar];
