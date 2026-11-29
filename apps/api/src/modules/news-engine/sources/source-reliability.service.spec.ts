import type { NewsSourceRow } from '../domain/news-engine.types';
import { DEFAULT_RELIABILITY, laplaceReliability, RELIABILITY_WINDOW_DAYS, SourceReliabilityService } from './source-reliability.service';
import { seedList } from './source-registry';

function row(name: string, correct: boolean | null) {
  return { subject: 'policy', correct, details: { firstSource: name } };
}

function src(id: string, name: string, reliability = 0.5, graded = 0): NewsSourceRow {
  return { id, name, host: null, type: 'newspaper', reliability, graded, updatedAt: new Date(0) };
}

describe('laplaceReliability', () => {
  it('(right + 1) / (right + wrong + 2); no graded calls → 0.5', () => {
    expect(DEFAULT_RELIABILITY).toBe(0.5);
    expect(laplaceReliability(0, 0)).toBe(0.5);
    expect(laplaceReliability(1, 0)).toBeCloseTo(2 / 3, 3);
    expect(laplaceReliability(0, 1)).toBeCloseTo(1 / 3, 3);
    expect(laplaceReliability(37, 24)).toBeCloseTo(38 / 63, 3);
    expect(laplaceReliability(3, 0)).toBeCloseTo(0.8, 3);
  });

  it('a lucky 1/1 source is not trusted like a proven 30/30 one', () => {
    expect(laplaceReliability(1, 0)).toBeLessThan(laplaceReliability(30, 0));
    expect(laplaceReliability(30, 0)).toBeLessThan(1);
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

  it('reads NEWS_IMPACT verification rows in the window, sets smoothed reliability + graded per source', async () => {
    const rows = [row('Economic Times', true), row('Economic Times', true), row('Economic Times', false), row('Economic Times', null), row('LiveMint', false)];
    const sources = [src('et', 'Economic Times'), src('lm', 'LiveMint'), src('ians', 'IANS', 0.7, 4)];
    const { svc, repo, prisma } = build(rows, sources);
    const out = await svc.refresh(now);

    const where = (prisma.verificationResult.findMany.mock.calls[0] as any)[0].where;
    expect(where.kind).toBe('NEWS_IMPACT');
    const cutoff = new Date(now.getTime() - RELIABILITY_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    expect(where.sessionDate).toEqual({ gte: cutoff });

    expect(repo.updateSource).toHaveBeenCalledWith('et', { reliability: laplaceReliability(2, 1), graded: 3 });
    expect(repo.updateSource).toHaveBeenCalledWith('lm', { reliability: laplaceReliability(0, 1), graded: 1 });
    // a source with no graded rows in the window goes back to the default
    expect(repo.updateSource).toHaveBeenCalledWith('ians', { reliability: 0.5, graded: 0 });
    expect(out).toEqual({ updated: 3, created: 0, graded: 4 });
  });

  it('seeds the registry first (so it is never empty) and creates unseen graded sources', async () => {
    const { svc, repo } = build([row('Brand New Feed', true), row('unknown', true)], []);
    const out = await svc.refresh(now);
    expect(repo.upsertSource).toHaveBeenCalledTimes(seedList().length + 1);
    expect(repo.upsertSource).toHaveBeenLastCalledWith({ name: 'Brand New Feed', type: 'aggregator', reliability: laplaceReliability(1, 0), graded: 1 });
    expect(out.created).toBe(1);
  });

  it('skips unchanged rows', async () => {
    const { svc, repo } = build([row('Economic Times', true)], [src('et', 'Economic Times', laplaceReliability(1, 0), 1)]);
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
