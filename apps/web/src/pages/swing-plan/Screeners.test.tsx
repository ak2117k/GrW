import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { ExitRule, ScreenerDetail, ScreenerReport, ScreenerResult, ScreenerTrade } from '../../services/screeners';
import { DetailView, fromDraft, LinkBox, ReportView, toDraft } from './Screeners';

const rule: ExitRule = { stop: 0.2, target: 3, maxDays: 180, lock: { at: 0.1, to: 0 }, trail: { from: 0.3, by: 0.3 }, buyBack: null };
const result: ScreenerResult = { trades: 12, won: 7, open: 2, total: 50_000, average: 4167, worst: -20_300, withoutBest2: -3000, older: 1000, newer: 2000, mostOpen: 6, noPrice: 1 };
const report: ScreenerReport = {
  at: '2026-12-24T10:00:00Z', outdated: false, from: '20260501', to: '20261223', rule, chartink: { ...result, total: 90_000 }, app: result, options: [{ id: 4, rule, result: { ...result, total: 61_000 } }], typical: -500, tried: 163,
  others: { average: 5000, trades: 90 }, onlyChartink: [{ day: '20260601', symbol: 'LATE', why: 'results were not out yet' }], onlyApp: [], disagree: [{ day: '20260602', symbol: 'DIFF', why: 'x' }], unchecked: ['roe > 10'], unknown: 0, leftOut: 0, signals: { chartink: 15, app: 12 }, advice: null,
};
const trade: ScreenerTrade = { id: 'a', symbol: 'ABC', buyDay: '20261223', buy: 100, price: 105, days: 3, maxDays: 60, state: 'HOLDING', stop: 80, target: 130, buyBackAt: null, why: null, keptIn: 0, closedDay: null, profit: 4700 };
const detail: ScreenerDetail = { id: 's', slug: 'mine', name: 'MINE', status: 'OFF', rule: null, rules: ['close > 5'], report: null, scans: [], trades: [] };
const html = (x: ReactElement) => renderToStaticMarkup(<MemoryRouter>{x}</MemoryRouter>);
const page = (d: Partial<ScreenerDetail>) => html(<DetailView data={{ ...detail, ...d }} busy={null} act={() => undefined} />);

describe('the exit form', () => {
  it('keeps a rule exactly, with 0% and empty lines told apart', () => {
    expect(fromDraft(toDraft(rule))).toEqual(rule);
    const other = { ...rule, stop: 0.07, target: null, lock: null, trail: null };
    expect(fromDraft(toDraft(other))).toEqual(other);
  });
  it('a half-filled line is not a rule', () => {
    expect(fromDraft({ ...toDraft(rule), lockTo: '' })).toBeNull();
    expect(fromDraft({ ...toDraft(rule), stop: '' })).toBeNull();
  });
});

describe('ReportView', () => {
  const view = (r: Partial<ScreenerReport>) => html(<ReportView report={{ ...report, ...r }} onUse={() => undefined} />);
  it('shows the lists side by side, why they differ, and honest warnings', () => {
    const text = view({});
    for (const part of ['+₹90,000', '+₹50,000', 'LATE', 'DIFF', 'on the same trades', 'results were not out yet', 'did not beat them', 'Only 12 trades', 'roe &gt; 10', 'Best of 163']) expect(text).toContain(part);
  });
  it('adds the AI report with its own column', () => {
    const text = view({ advice: { ruleId: 4, rule, confidence: 40, why: 'because', verdict: 'v', differences: 'd', risks: 'r', suggestions: [{ change: 'test a 60-day hold', why: 'w' }], at: '' } });
    for (const part of ['+₹61,000', 'Confidence 40 of 100', 'because', 'test a 60-day hold']) expect(text).toContain(part);
  });
  it('says when the app has no list of its own or the rules changed', () => expect(view({ app: null, outdated: true })).toMatch(/Make a new one[\s\S]*could not make its own list/));
});

describe('DetailView', () => {
  it('starts with only the report button', () => {
    const text = page({});
    expect(text).toContain('Make the report');
    expect(text).not.toContain('Start on paper');
  });
  it('can be started once there is a report, and stopped while running', () => {
    expect(page({ report })).toContain('Start on paper');
    expect(page({ report, rule, status: 'RUNNING' })).toContain('Stop buying');
    expect(page({ report: { ...report, outdated: true } })).toMatch(/disabled=""[^>]*>Start on paper/);
  });
  it('says what each trade and signal did', () => {
    const text = page({
      trades: [trade, { ...trade, id: 'b', state: 'CLOSED', why: 'TARGET', closedDay: '20270104', profit: -20_300 }],
      scans: [{ day: '20261223', picks: [{ symbol: 'XYZ', price: 0, result: 'NO_PRICE' }] }],
    });
    for (const part of ['Stop ₹80.00, target ₹130.00', 'Closed 4 Jan 2027, target', '3/60', 'no usable price']) expect(text).toContain(part);
  });
});

it('LinkBox asks for a login only when none is linked', () => {
  const link = (connected: boolean) => html(<LinkBox link={{ connected, email: connected ? 'a•••@b.c' : null, lastError: null }} busy={false} onLink={() => undefined} onUnlink={() => undefined} onRefresh={() => undefined} onAdd={() => undefined} />);
  expect(link(false)).toContain('type="password"');
  expect(link(true)).not.toContain('type="password"');
  expect(link(true)).toContain('Read my screeners again');
});
