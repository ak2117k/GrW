import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NewsThreadDetail, NewsThreadSummary } from '@/services/newsEngine';
import ThreadCard, { eventCountdown, pct, trackLine } from './ThreadCard';
import { NewsThreadsView } from './NewsThreads';

const NOW = new Date('2026-12-02T04:00:00.000Z');

const thread: NewsThreadSummary = {
  id: 't1',
  kind: 'rates',
  title: 'RBI seen hiking repo by 25 bp',
  status: 'OPEN',
  importance: 80,
  firstSeen: '2026-11-30T09:00:00.000Z',
  lastSeen: '2026-12-02T03:00:00.000Z',
  horizonEnd: '2026-12-05T10:00:00.000Z',
  event: { id: 'ev1', kind: 'rbi_mpc', title: 'RBI MPC decision', startsAt: '2026-12-04T07:30:00.000Z', impact: 'high' },
  latestView: {
    id: 'v2',
    revision: 2,
    madeAt: '2026-12-02T03:30:00.000Z',
    trigger: 'member',
    model: 'claude-opus-5-5',
    backfilled: false,
    corroboration: { independent: 3, sources: [{ name: 'Reuters', type: 'wire', reliability: 0.7 }, { name: 'RBI', type: 'regulator', reliability: 0.9 }], official: true, score: 0.9 },
    market: [],
    views: [{ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.684, moveBand: 'MEDIUM', horizonEnd: '2026-12-05T10:00:00.000Z', pricedIn: 0.3, reasons: [] }],
  },
  kindTrack: {
    kind: 'rates',
    state: 'paper',
    since: '2026-11-20T00:00:00.000Z',
    graded: 14,
    brier: 0.212,
    hitRate: 0.643,
    buckets: [],
    paperPnl: 1200,
    ownerOkAt: null,
    note: null,
    stored: true,
  },
};

const detail: NewsThreadDetail = {
  ...thread,
  members: [
    { articleId: 'a1', title: 'RBI may hike', url: 'https://x/a1', publishedAt: '2026-11-30T08:55:00.000Z', source: 'Economic Times', sourceType: 'newspaper', reliability: 0.6, wireGroup: null, addedAt: '2026-11-30T09:00:00.000Z' },
  ],
  views: [thread.latestView!, { ...thread.latestView!, id: 'v1', revision: 1, views: [{ ...thread.latestView!.views[0], probability: 0.6 }] }],
};

const withQuery = (node: ReactElement) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe('ThreadCard', () => {
  it('renders sources, corroboration, event countdown, probability and kind track record', () => {
    const html = renderToStaticMarkup(<ThreadCard thread={thread} now={NOW} />);
    expect(html).toContain('RBI seen hiking repo by 25 bp');
    expect(html).toContain('RBI MPC decision in 2d 3h');
    expect(html).toContain('BANKNIFTY');
    expect(html).toContain('DOWN 68%');
    expect(html).toContain('3 independent sources (official)');
    expect(html).toContain('Reuters, RBI');
    expect(html).toContain('Track record: rates · paper · 14 graded · hit 64% · Brier 0.21');
  });

  it('expanded with detail: member stories and earlier revisions', () => {
    const html = renderToStaticMarkup(<ThreadCard thread={thread} detail={detail} expanded onToggle={() => {}} now={NOW} />);
    expect(html).toContain('href="https://x/a1"');
    expect(html).toContain('Economic Times');
    expect(html).toContain('r1 BANKNIFTY DOWN 60%');
  });

  it('no view yet', () => {
    const html = renderToStaticMarkup(<ThreadCard thread={{ ...thread, latestView: null, event: null }} now={NOW} />);
    expect(html).toContain('No view yet');
    expect(html).not.toContain('RBI MPC');
  });

  it('a view without moveBand still renders; one underlying with both directions renders both', () => {
    const lv = thread.latestView!;
    const odd = { ...lv.views[0], moveBand: undefined } as unknown as (typeof lv.views)[number];
    const both = [odd, { ...lv.views[0], direction: 'UP' as const, probability: 0.55 }];
    const html = renderToStaticMarkup(<ThreadCard thread={{ ...thread, latestView: { ...lv, views: both } }} now={NOW} />);
    expect(html).toContain('unknown move');
    expect(html).toContain('UP 55%');
  });
});

describe('NewsThreadsView', () => {
  it('lists cards and the shadow note', () => {
    const html = withQuery(<NewsThreadsView threads={[thread]} mode="shadow" now={NOW} />);
    expect(html).toContain('data-thread-id="t1"');
    expect(html).toContain('Shadow mode');
  });

  it('not deployed / empty', () => {
    expect(withQuery(<NewsThreadsView threads={[]} deployed={false} />)).toContain('not available');
    expect(withQuery(<NewsThreadsView threads={[]} mode="on" />)).toContain('No open story threads');
  });
});

describe('helpers', () => {
  it('eventCountdown / pct / trackLine', () => {
    expect(eventCountdown('2026-12-02T04:45:00.000Z', NOW)).toBe('in 45m');
    expect(eventCountdown('2026-12-02T02:30:00.000Z', NOW)).toBe('started 1h 30m ago');
    expect(pct(null)).toBe('—');
    expect(trackLine({ ...thread.kindTrack, graded: 0, hitRate: null, brier: null, state: 'context' })).toBe('rates · context · 0 graded');
  });
});
