/**
 * INFRA contracts measurable from inside the app (seeded from docs/reviews/2026-11-29-full-check/infra.md):
 * the AI transport and Telegram delivery. Disk, backups, restore test, containers and TLS are host-side
 * and belong to the host watchdog (Task 9), not here.
 */
import type { HealthContract, ProbeDeps } from '../domain/ops.types';
import { DAY_MS, HOUR_MS, REALERT_MIN, asDate, asNum, green, iso, red } from './probe-kit';

/** ai_calls failure-rate limit per job over 1 h (brief: < 10 %). */
export const AI_FAILURE_RATE_MAX = 0.1;
/** Fewer calls than this in the hour is too small a sample to judge a rate. */
export const AI_FAILURE_MIN_CALLS = 5;

type AiJobRow = { job: string; calls: unknown; errors: unknown; lastError: string | null };

/** `trading`: jobs served by the trading agent (sentinel/desk/entry/signal judges); `other`: everything else. */
function aiFailureRate(group: 'trading' | 'other'): HealthContract {
  return {
    id: `infra.ai-calls-failure-rate.${group}`,
    module: 'ai-gateway',
    files: ['apps/api/src/modules/ai-gateway/', 'config/ai-agents.json'],
    purpose: `every ${group === 'trading' ? 'trading-agent' : 'non-trading'} AI job fails < ${AI_FAILURE_RATE_MAX * 100} % of its calls over the last hour`,
    when: 'always',
    severity: group === 'trading' ? 'TRADING' : 'DATA',
    realertMin: group === 'trading' ? REALERT_MIN.TRADING : REALERT_MIN.DATA,
    repairs: [],
    async probe({ prisma, now }: ProbeDeps) {
      const since = new Date(now.getTime() - HOUR_MS);
      const rows =
        group === 'trading'
          ? await prisma.$queryRaw<AiJobRow[]>`
              /* ops:ai-failure-trading */
              SELECT job, count(*) AS calls, count("errorClass") AS errors, max("errorClass") AS "lastError"
              FROM "ai_calls" WHERE "createdAt" >= ${since} AND agent = 'trading'
              GROUP BY job`
          : await prisma.$queryRaw<AiJobRow[]>`
              /* ops:ai-failure-other */
              SELECT job, count(*) AS calls, count("errorClass") AS errors, max("errorClass") AS "lastError"
              FROM "ai_calls" WHERE "createdAt" >= ${since} AND agent IS DISTINCT FROM 'trading'
              GROUP BY job`;
      const judged = rows.filter((r) => asNum(r.calls) >= AI_FAILURE_MIN_CALLS);
      const bad = judged
        .map((r) => ({ job: r.job, calls: asNum(r.calls), errors: asNum(r.errors), lastError: r.lastError }))
        .filter((r) => r.errors / r.calls >= AI_FAILURE_RATE_MAX)
        .sort((a, b) => b.errors / b.calls - a.errors / a.calls);
      const calls = rows.reduce((s, r) => s + asNum(r.calls), 0);
      const errors = rows.reduce((s, r) => s + asNum(r.errors), 0);
      const numbers = {
        jobs1h: rows.length,
        calls1h: calls,
        errors1h: errors,
        failingJobs: bad.map((b) => b.job).join(',') || null,
        worstRatePct: bad[0] ? Math.round((bad[0].errors / bad[0].calls) * 1000) / 10 : 0,
        worstError: bad[0]?.lastError ?? null,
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

export const INFRA_CONTRACTS: HealthContract[] = [aiFailureRate('trading'), aiFailureRate('other'), telegramOutbox];
