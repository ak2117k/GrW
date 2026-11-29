import type { NewsSourceRow } from '../domain/news-engine.types';
import {
  DEFAULT_RELIABILITY,
  dedupeByCluster,
  PRIOR_ALPHA,
  PRIOR_BETA,
  RELIABILITY_WINDOW_DAYS,
  smoothedReliability,
  SourceReliabilityService,
} from './source-reliability.service';
import { seedList } from './source-registry';

let seq = 0;
function row(name: string, correct: boolean | null, clusterId: string | null = `c${++seq}`) {
  return { subject: 'policy', correct, details: { firstSource: name, ...(clusterId ? { clusterId } : {}) } };
}

function src(id: string, name: string, reliability = 0.5, graded = 0): NewsSourceRow {
  return { id, name, host: null, type: 'newspaper', reliability, graded, updatedAt: new Date(0) };
}

describe('smoothedReliability — Beta(5,5) prior', () => {
  it('(right + 5) / (right + wrong + 10); no graded calls → 0.5', () => {
    expect([PRIOR_ALPHA, PRIOR_BETA]).toEqual([5, 5]);
    expect(DEFAULT_RELIABILITY).toBe(0.5);
    expect(smoothedReliability(0, 0)).toBe(0.5);
    expect(smoothedReliability(1, 0)).toBeCloseTo(6 / 11, 3);
    expect(smoothedReliability(0, 1)).toBeCloseTo(5 / 11, 3);
    expect(smoothedReliability(37, 24)).toBeCloseTo(42 / 71, 3);
    expect(smoothedReliability(3, 0)).toBeCloseTo(8 / 13, 3);
  });

  it('a lucky 1/1 source stays near 0.5; a proven 30/30 one is trusted but < 1', () => {
    expect(smoothedReliability(1, 0)).toBeLessThan(0.55);
    expect(smoothedReliability(1, 0)).toBeLessThan(smoothedReliability(30, 0));
    expect(smoothedReliability(30, 0)).toBeLessThan(1);
  });
});

describe('dedupeByCluster', () => {
  it('one vote per cluster (first judged row wins); rows without a clusterId are kept', () => {
    const rows = [row('ET', null, 'k1'), row('ET', true, 'k1'), row('ET', false, 'k1'), row('ET', false, 'k2'), row('ET', true, null), row('ET', true, null), row('LM', null, 'k3')];
    const out = dedupeByCluster(rows);
    expect(out.map((r) => r.correct)).toEqual([true, false, true, true, null]);
  });
});

function build(rows: unknown[], sources: NewsSourceRow[], mode = 'shadow') {
  const repo = {
    upsertSource: jest.fn(async (x: any) => ({ ...src('new', x.name), ...x })),
    listSources: jest.fn(async () => sources),
    updateSource: jest.fn(async (id: string, p: any) => ({ ...sources.find((s) => s.id === id)!, ...p })),
  };
  const prisma = { verificationResult: { findMany: jest.fn(async () => rows) } };
  const svc = new SourceReliabilityService(repo as any, prisma as any, mode as any);
  return { svc, repo, prisma };
}

describe('SourceReliabilityService.refresh', () => {
  const now = new Date('2026-11-29T20:00:00Z');

  it('reads NEWS_IMPACT verification rows in the window, dedupes by cluster, sets smoothed reliability + graded', async () => {
    const rows = [
      row('Economic Times', true),
      row('Economic Times', true, 'multi'),
      row('Economic Times', true, 'multi'), // same cluster, second symbol: one vote
      row('Economic Times', false),
      row('Economic Times', null),
      row('LiveMint', false),
    ];
    const sources = [src('et', 'Economic Times'), src('lm', 'LiveMint'), src('ians', 'IANS', 0.7, 4)];
    const { svc, repo, prisma } = build(rows, sources);
    const out = await svc.refresh(now);

    const q = (prisma.verificationResult.findMany.mock.calls[0] as any)[0];
    expect(q.where.kind).toBe('NEWS_IMPACT');
    const cutoff = new Date(now.getTime() - RELIABILITY_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    expect(q.where.sessionDate).toEqual({ gte: cutoff });
    expect(q.orderBy).toEqual({ createdAt: 'asc' });

    expect(repo.updateSource).toHaveBeenCalledWith('et', { reliability: smoothedReliability(2, 1), graded: 3 });
    expect(repo.updateSource).toHaveBeenCalledWith('lm', { reliability: smoothedReliability(0, 1), graded: 1 });
    // a source with no graded rows in the window goes back to the default
    expect(repo.updateSource).toHaveBeenCalledWith('ians', { reliability: 0.5, graded: 0 });
    expect(out).toEqual({ updated: 3, created: 0, graded: 4 });
  });

  it('seeds the registry first (so it is never empty) and creates unseen graded sources', async () => {
    const { svc, repo } = build([row('Brand New Feed', true), row('unknown', true)], []);
    const out = await svc.refresh(now);
    expect(repo.upsertSource).toHaveBeenCalledTimes(seedList().length + 1);
    expect(repo.upsertSource).toHaveBeenLastCalledWith({ name: 'Brand New Feed', type: 'aggregator', reliability: smoothedReliability(1, 0), graded: 1 });
    expect(out.created).toBe(1);
  });

  it('skips unchanged rows', async () => {
    const { svc, repo } = build([row('Economic Times', true)], [src('et', 'Economic Times', smoothedReliability(1, 0), 1)]);
    const out = await svc.refresh(now);
    expect(repo.updateSource).not.toHaveBeenCalled();
    expect(out.updated).toBe(0);
  });

  it('nightly cron does nothing with NEWS_ENGINE=off', async () => {
    const { svc, prisma, repo } = build([], [], 'off');
    await svc.onNight();
    expect(prisma.verificationResult.findMany).not.toHaveBeenCalled();
    expect(repo.upsertSource).not.toHaveBeenCalled();
  });

  it('nightly cron runs in shadow and swallows (logs) errors', async () => {
    const { svc, prisma } = build([], []);
    prisma.verificationResult.findMany.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.onNight()).resolves.toBeUndefined();
    expect(prisma.verificationResult.findMany).toHaveBeenCalled();
  });
});
