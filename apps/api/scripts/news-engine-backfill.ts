/**
 * NEWS ENGINE BACKFILL (Task 10). Rebuilds past story threads and ONE view per thread so the thread agent's history
 * block and the calibration have cases on day one. History input only: every row it writes is backfilled = true and
 * never counts toward promotion (docs/runbooks/news-engine.md, "Backfill").
 *
 *   # read-only plan (the default): reads, threads, prints what it would ask — no AI call, no write
 *   docker exec -w /app/apps/api grw-api npx tsx scripts/news-engine-backfill.ts --dry-run
 *   # for real, off-hours, with NEWS_ENGINE=off or shadow; capped spend
 *   docker exec -w /app/apps/api grw-api npx tsx scripts/news-engine-backfill.ts --write [--max-calls 150]
 *
 * Flags: --dry-run (default; wins over --write) | --write; --max-calls N (default 150, AI calls, counted before each
 * call); --impacts-since YYYY-MM-DD (default 2026-10-24: articles of news_impacts clusters); --reads-since YYYY-MM-DD
 * (default 2026-11-23: articles with a news_ai_reads row); --until ISO (default and latest: now − 72 h — newer
 * articles are left to the live threader). Env: NEWS_BACKFILL_MODEL (default claude-sonnet-5-5), NEWS_BACKFILL_EFFORT
 * (default medium), and the API's own AI settings (SENTINEL_JUDGE, ANTHROPIC_API_KEY, AI_CALLS_RECORD).
 *
 * Writes (only --write): news_threads (status CLOSED), news_thread_members, news_thread_views (backfilled = true,
 * trigger 'backfill', job `news.thread.backfill` in ai_calls). Never touches any other table, any order or the broker.
 * Each view is made as of just after its thread's last story; the prompt forbids knowledge of anything after that.
 * Exit code: 0 done, 2 bad arguments / failure.
 */
import { PrismaClient } from '@prisma/client';
import { AiCallRepository } from '../src/modules/ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn, directRecordedTransport } from '../src/modules/ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../src/modules/ai-gateway/providers/claude-cli.provider';
import { PrismaThreadAgentData } from '../src/modules/news-engine/agent/thread-agent.service';
import { BACKFILL_JOB, parseBackfillArgs, runBackfill, type BackfillArticle, type BackfillDeps } from '../src/modules/news-engine/backfill/backfill';
import { CandleGradeMarket } from '../src/modules/news-engine/grading/grade-market.adapter';
import { HistoryService } from '../src/modules/news-engine/market/history.service';
import { NewsEngineRepository } from '../src/modules/news-engine/repositories/news-engine.repository';
import { ensureSourcesSeeded } from '../src/modules/news-engine/sources/source-registry';
import { judgeTransportFrom } from '../src/modules/trade-sentinel/services/llm-transport';

/* eslint-disable no-console */
async function main(argv: string[]): Promise<number> {
  const opts = parseBackfillArgs(argv, new Date(), process.env);
  if ('error' in opts) {
    console.error(`${opts.error}\nUsage: npx tsx scripts/news-engine-backfill.ts [--dry-run | --write] [--max-calls N] [--impacts-since YYYY-MM-DD] [--reads-since YYYY-MM-DD] [--until ISO]`);
    return 2;
  }
  const prisma = new PrismaClient();
  try {
    const repo = new NewsEngineRepository(prisma as never);
    const data = new PrismaThreadAgentData(prisma as never);
    const market = new CandleGradeMarket(prisma as never);
    const history = new HistoryService(prisma as never);
    if (opts.write) await ensureSourcesSeeded(repo);
    const llm = opts.write
      ? directRecordedTransport({
          judge: judgeTransportFrom(process.env.SENTINEL_JUDGE),
          cli: new ClaudeCliTransport(),
          apiKey: process.env.ANTHROPIC_API_KEY,
          record: aiCallsRecordingOn(process.env.AI_CALLS_RECORD),
          audit: new AiCallRepository(prisma as never),
          jobOf: () => BACKFILL_JOB,
        })
      : { messages: { create: async () => Promise.reject(new Error('dry run: no AI call')) } };
    const deps: BackfillDeps = {
      articles: async (o) => {
        const rows = await prisma.$queryRaw<Array<{ id: string; title: string; summary: string | null; source: string; publishedAt: Date; clusterId: string | null; importance: number | null; from_impact: boolean }>>`
          WITH impact_clusters AS (
            SELECT DISTINCT i.cluster_id AS id FROM news_impacts i WHERE i.created_at >= ${o.impactsSince}
          )
          SELECT a."id", a."title", a."summary", a."source", a."publishedAt",
                 CASE WHEN ic.id IS NOT NULL THEN a.cluster_id END AS "clusterId",
                 r."importance" AS importance, (ic.id IS NOT NULL) AS from_impact
            FROM news_articles a
            LEFT JOIN impact_clusters ic ON ic.id = a.cluster_id
            LEFT JOIN news_ai_reads r ON r.article_id = a."id"
           WHERE a."filtered" = false AND a."publishedAt" <= ${o.until}
             AND ((ic.id IS NOT NULL AND a."publishedAt" >= ${o.impactsSince}) OR (r.article_id IS NOT NULL AND a."publishedAt" >= ${o.readsSince}))
           ORDER BY a."publishedAt" ASC
           LIMIT 20000`;
        return rows.map((r): BackfillArticle => ({ id: r.id, title: r.title, summary: r.summary, source: r.source, publishedAt: new Date(r.publishedAt), clusterId: r.clusterId, importance: r.importance === null ? null : Number(r.importance), fromImpact: !!r.from_impact }));
      },
      threaded: async (ids) => {
        const out = new Set<string>();
        for (let i = 0; i < ids.length; i += 1000) {
          const chunk = ids.slice(i, i + 1000);
          const rows = await prisma.$queryRaw<Array<{ article_id: string }>>`SELECT article_id FROM news_thread_members WHERE article_id = ANY(${chunk}::text[])`;
          for (const r of rows) out.add(r.article_id);
        }
        return out;
      },
      events: async (from, to) => (await prisma.marketEvent.findMany({ where: { startsAt: { gte: from, lte: to } }, orderBy: { startsAt: 'asc' } })) as never,
      tradeable: (at) => data.tradeable(at),
      stories: (ids) => data.articles(ids),
      sources: () => repo.listSources(),
      market: async (u, since, asOf) => {
        // Stored 15 m bars only, never past asOf: the move since the first story in DAILY-ATR units (Task 4 yardstick).
        const day = (d: Date) => new Date(Date.parse(`${new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10)}T00:00:00+05:30`));
        const [p0, p1, atr] = await Promise.all([
          market.close15mAt(u, since, new Date(since.getTime() - 7 * 86_400_000)),
          market.close15mAt(u, asOf, new Date(asOf.getTime() - 7 * 86_400_000)),
          market.dailyAtr(u, day(since)),
        ]);
        const ok = p0 !== null && p1 !== null && atr !== null;
        const missing = [...(ok ? [] : ['price']), ...(atr === null ? ['atr'] : []), 'trend', 'oi', 'vix'];
        return { underlying: u, moveAtr: ok ? Math.round(((p1 - p0) / atr) * 100) / 100 : 0, trend15m: 'FLAT', oiChangeNear: null, vix: null, asOf: asOf.toISOString(), missing };
      },
      history: (kind, u, eventKind, asOf) => history.similar(kind, u, eventKind, 8, { before: asOf }),
      llm,
      repo,
      log: (line) => console.log(line),
    };
    const s = await runBackfill(deps, opts);
    console.log(JSON.stringify(s));
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`news-engine backfill failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  },
);
