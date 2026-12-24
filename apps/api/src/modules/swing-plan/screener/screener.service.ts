import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AssistLlmService } from '../../ai-assist/assist-llm.service';
import type { DayBar, Series } from '../domain/types';
import { cleanRule, MIN_TRADES, otherStocks, ruleError, type Signal, simulate, type Summary, summarise, type Tried, tryAll } from './backtest';
import { ChartinkLoginStore } from './chartink-login.store';
import { ChartinkClient, ChartinkError, slugFrom } from './chartink.client';
import { checkCompany, readClause, sameClause } from './clause';
import { ADVICE_SCHEMA, ADVICE_SYSTEM, type Advice, adviceTurn, readAdvice } from './screener-ai';
import { type Screener, ScreenerRepository } from './screener.repository';
import { type ExitRule, finished, OWNER_RULE, profit } from './trade';

const CRORE = 1e7;
/** Exits shown on the page and to the AI. */
const OPTIONS = 12;
const SAMPLE = 150;
/** The AI's turn comes after the live trades' calls. */
const AI_WAIT_MS = 90_000;
const MIN_TURNOVER = 2_00_00_000;
/** More than this in 160 days can't be traded by one person, and testing it would slow the live app down. */
const MAX_SIGNALS = 3000;
/** The same limit for the list without company rules, which is only filtered. */
const MAX_WIDE = 12_000;
export type Difference = Signal & { why: string };

/** The saved report. Money in rupees at 1 lakh a trade. */
export interface Report {
  at: string;
  /** The rules it was made with: a report on other rules is never used. */
  clause: string;
  from: string;
  to: string;
  rule: ExitRule;
  /** The app's own pick when neither the owner nor the AI has chosen. */
  suggested: number;
  chartink: Summary;
  /** Null when the rules can't be taken apart; then only Chartink's list exists. */
  app: Summary | null;
  options: Tried[];
  typical: number;
  tried: number;
  others: { average: number; trades: number } | null;
  onlyChartink: Difference[];
  onlyApp: Difference[];
  /** The app's and Chartink's company figures give different answers today. Chartink's was used. */
  disagree: Difference[];
  unchecked: string[];
  /** Signals kept on Chartink's word, because a company figure was missing. */
  unknown: number;
  /** Price-rule matches left out, because a company figure was missing and Chartink did not list them either. */
  leftOut: number;
  signals: { chartink: Signal[]; app: Signal[] | null };
  advice: Advice | null;
}

@Injectable()
export class ScreenerService {
  private readonly log = new Logger(ScreenerService.name);
  private busy = new Set<string>();

  constructor(
    private readonly repo: ScreenerRepository,
    private readonly client: ChartinkClient,
    private readonly login: ChartinkLoginStore,
    // Looked up when needed: importing the AI module here would make the modules depend on each other in a circle.
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  // ---- the list ----

  async overview() {
    const [link, screeners] = await Promise.all([this.login.status(), this.repo.screeners()]);
    return { link, screeners: screeners.map(({ id, slug, name, source, status }) => ({ id, slug, name, source, status })) };
  }

  async connect(userId: string, body: unknown) {
    const { email, password } = (body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email.trim()) || typeof password !== 'string' || !password || password.length > 200) throw new BadRequestException('Give your Chartink email and password');
    await this.ask(() => this.login.connect(userId, { email: email.trim(), password }));
    return this.refresh();
  }
  async disconnect(userId: string) {
    await this.login.disconnect(userId);
    return this.overview();
  }

  /** Reads every screener of the linked account again. */
  async refresh() {
    try {
      const mine = await this.ask(() => this.client.mine());
      for (const s of mine) await this.repo.upsert({ ...s, source: 'LOGIN' });
      await this.login.noteError(null);
    } catch (err) {
      await this.login.noteError(err instanceof Error ? err.message : String(err));
      throw err;
    }
    return this.overview();
  }

  async addLink(link: unknown) {
    const slug = typeof link === 'string' ? slugFrom(link) : null;
    if (!slug) throw new BadRequestException('Paste a link like https://chartink.com/screener/my-screener');
    const s = await this.ask(() => this.client.screener(slug));
    const id = await this.repo.upsert({ ...s, source: 'LINK' });
    return { id, ...(await this.overview()) };
  }

  // ---- one screener ----

  async detail(id: string) {
    const s = await this.need(id);
    const [trades, scans] = await Promise.all([this.repo.trades(id), this.repo.scans(id, 30)]);
    return {
      id, slug: s.slug, name: s.name, status: s.status, rule: s.rule, startedAt: s.startedAt,
      rules: s.clause ? readClause(s.clause).rules : [],
      report: this.view(s), scans,
      trades: trades.map(({ id: tradeId, trade: t }) => {
        const leg = t.legs[t.legs.length - 1];
        const keptIn = !!t.kept && t.kept.sell === null;
        return {
          id: tradeId, symbol: t.symbol, buyDay: t.signalDay, buy: t.first, price: t.last, days: t.days, maxDays: t.rule.maxDays,
          state: t.phase === 'HOLD' ? 'HOLDING' : t.phase === 'WAIT' ? 'WAITING' : keptIn ? 'PROFIT_LEFT_IN' : 'CLOSED',
          stop: t.phase === 'HOLD' ? t.stop : null, target: t.phase === 'HOLD' && t.rule.target !== null ? t.first * (1 + t.rule.target) : null,
          buyBackAt: t.phase === 'WAIT' && t.rule.buyBack ? t.first * (1 + t.rule.buyBack.at) : null,
          why: t.phase === 'DONE' ? leg.why : null, keptIn: keptIn ? Math.round(t.kept!.size) : 0,
          closedDay: t.phase === 'HOLD' || keptIn ? null : (t.kept?.sellDay ?? leg.sellDay), profit: Math.round(profit(t)),
        };
      }),
    };
  }

  /** The stocks matching now, straight from Chartink. */
  async matches(id: string): Promise<{ at: string; symbols: string[] }> {
    const s = await this.current(id);
    return { at: new Date().toISOString(), symbols: await this.ask(() => this.client.live(s.slug, s.clause)) };
  }

  /** Makes the report again. With a rule: measured with that rule. Without: with the running one, or the app's pick. */
  async makeReport(id: string, given?: unknown) {
    return this.once(id, async () => {
      if (given !== undefined && given !== null) this.checkRule(given);
      const s = await this.current(id);
      const old = s.report as Report | null;
      const report = await this.build(s, given ? cleanRule(given as ExitRule) : s.rule);
      if (old?.advice && sameClause(old.clause, report.clause) && old.to === report.to) report.advice = old.advice;
      await this.repo.saveReport(id, report);
      return this.detail(id);
    });
  }

  /** Asks the AI (Claude, on the server's own login) to choose among the tested exits and to explain the reports. */
  async advise(id: string, userId: string) {
    return this.once(id, async () => {
      const s = await this.need(id);
      const report = s.report as Report | null;
      if (!report || !s.clause || !sameClause(report.clause, s.clause)) throw new BadRequestException('Make the report first');
      const llm = this.modules?.get(AssistLlmService, { strict: false });
      if (!llm) throw new BadRequestException('The AI is not available on this server');
      const paper = (await this.repo.trades(id)).map((t) => t.trade);
      const closed = paper.filter(finished);
      const first = report.options[0];
      const prices = await this.prices([...report.signals.chartink, ...(report.signals.app ?? [])]);
      const on = (signals: Signal[]) => summarise(simulate(signals, prices, first.rule));
      const turn = adviceTurn({
        name: s.name, rules: readClause(s.clause).rules, unchecked: report.unchecked, from: report.from, to: report.to, market: (await this.repo.market(60)).filter((_, i, a) => (a.length - 1 - i) % 5 === 0),
        options: report.options, typical: report.typical, others: report.others, chartink: on(report.signals.chartink), app: report.signals.app && on(report.signals.app),
        onlyChartink: report.onlyChartink, onlyApp: report.onlyApp, disagree: report.disagree,
        paper: { closed: closed.length, won: closed.filter((t) => profit(t) > 0).length, open: paper.length - closed.length, total: Math.round(paper.reduce((a, t) => a + profit(t), 0)) },
      });
      try {
        report.advice = readAdvice(await llm.completeJson('screener.advise', ADVICE_SYSTEM, turn, ADVICE_SCHEMA, { userId, maxWaitMs: AI_WAIT_MS }), report.options, new Date());
      } catch (err) {
        this.log.warn(`[screener] advice for ${s.slug} failed: ${err instanceof Error ? err.message : err}`);
        throw new BadRequestException(`The AI gave no usable answer: ${err instanceof Error ? err.message : err}. Try again.`);
      }
      await this.repo.saveReport(id, report);
      return this.detail(id);
    });
  }

  // ---- the plan ----

  /** Starts paper trading with this exit. Needs a report on the rules as they are on Chartink now. */
  async start(id: string, rule: unknown) {
    this.checkRule(rule);
    const s = await this.current(id);
    const report = s.report as Report | null;
    if (!report || !sameClause(report.clause, s.clause)) throw new BadRequestException('The rules on Chartink changed. Make a new report first');
    await this.repo.start(id, cleanRule(rule as ExitRule), s.clause, new Date());
    return this.detail(id);
  }
  /** Stops new buys. Open paper trades are still followed to their exit. */
  async stop(id: string) {
    await this.need(id);
    await this.repo.setStatus(id, 'OFF');
    return this.detail(id);
  }

  // ---- making a report ----

  private async build(s: Screener & { clause: string }, wanted: ExitRule | null): Promise<Report> {
    const rules = readClause(s.clause);
    if (rules.intraday) throw new BadRequestException('This screener uses minute or hour candles. The app buys once a day at 15:10, so it can only test and trade screeners with daily, weekly or monthly rules');
    const theirs = await this.ask(() => this.client.history(s.slug, s.clause));
    if (theirs.signals.length > MAX_SIGNALS) throw new BadRequestException(`This screener gave ${theirs.signals.length} signals in Chartink's history. That is too many to trade or test. Add rules to it on Chartink`);
    const found = rules.priceOnly && rules.company.length ? await this.ask(() => this.client.history(s.slug, rules.priceOnly!)) : null;
    const wide = found && found.signals.length <= MAX_WIDE ? found : null;
    const checkable = !!rules.priceOnly && found === wide;
    const key = (x: Signal) => `${x.day} ${x.symbol}`;
    const listed = new Set(theirs.signals.map(key));

    const symbols = [...new Set([...theirs.signals, ...(wide?.signals ?? [])].map((x) => x.symbol))];
    const series = await this.repo.series(symbols);
    const prices = new Map([...series].map(([k, v]) => [k, v.days]));

    let app: Signal[] | null = checkable ? theirs.signals : null;
    const onlyChartink: Difference[] = [];
    const onlyApp: Difference[] = [];
    const disagree: Difference[] = [];
    let unknown = 0;
    let leftOut = 0;
    if (wide) {
      const profits = await this.repo.profits(symbols);
      const inWide = new Set(wide.signals.map(key));
      app = [];
      for (const x of [...wide.signals, ...theirs.signals.filter((t) => !inWide.has(key(t)))]) {
        const own = series.get(x.symbol);
        const years = profits.get(x.symbol) ?? [];
        const then = checkCompany(rules.company, x.day, this.capOn(own, x.day), years);
        const today = checkCompany(rules.company, theirs.to, this.capOn(own, own?.days.at(-1)?.d), years);
        const has = listed.has(key(x));
        // Only a change since that day is hindsight. If today's figures give another answer than Chartink's, the two
        // sources disagree (or one is missing), and Chartink's is used: it also picks the live trades.
        if (then.result === 'UNKNOWN') has ? unknown++ : leftOut++;
        else if ((today.result === 'PASS') !== has) disagree.push({ ...x, why: has ? `Chartink lists it, but by the app's figures ${today.why || 'something is missing'}` : "it passes by the app's figures, but Chartink does not list it" });
        else if (has && then.result === 'FAIL') {
          onlyChartink.push({ ...x, why: `on that day ${then.why}` });
          continue;
        } else if (!has && then.result === 'PASS') {
          onlyApp.push({ ...x, why: `it passed that day, but now ${today.why}` });
          app.push(x);
        }
        if (has) app.push(x);
      }
      app.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    }

    const base = app ?? theirs.signals;
    const { tried, best, typical } = await tryAll(base, prices);
    const enough = best.filter((t) => t.result.trades >= MIN_TRADES);
    const ranked = enough.length ? enough : best;
    const byTotal = [...ranked].sort((a, b) => b.result.withoutBest2 - a.result.withoutBest2);
    // The steadiest, the highest earners, and always the owner's own exit.
    const own = tried.find((t) => t.rule === OWNER_RULE)!;
    const options = [...new Set([...ranked.slice(0, 7), ...byTotal.slice(0, 5), own])].slice(0, OPTIONS);
    if (!options.includes(own)) options[options.length - 1] = own;
    const rule = wanted ?? options[0].rule;

    const others = await this.repo.series(await this.repo.sample(SAMPLE));
    const liquid = new Map([...others].filter(([, v]) => turnover(v.days) >= MIN_TURNOVER).map(([k, v]) => [k, v.days]));
    return {
      at: new Date().toISOString(), clause: s.clause, from: theirs.from, to: theirs.to, rule, suggested: options[0].id,
      chartink: summarise(simulate(theirs.signals, prices, rule)), app: app && summarise(simulate(app, prices, rule)),
      options, typical, tried: tried.length, others: base.length && liquid.size ? otherStocks(base, liquid, rule) : null,
      onlyChartink, onlyApp, disagree, unchecked: [...(checkable ? [] : rules.company.map((c) => c.text)), ...rules.unchecked], unknown, leftOut, signals: { chartink: theirs.signals, app }, advice: null,
    };
  }

  /** Market cap in crore on a day: the share count of now, on that day's price (both restated for splits). */
  private capOn(s: Series | undefined, day?: string): number | null {
    const bar = s?.days.find((d) => d.d === day);
    return bar && s?.shares ? (s.shares * bar.c) / CRORE : null;
  }
  private async prices(signals: Signal[]): Promise<Map<string, DayBar[]>> {
    return new Map([...(await this.repo.series([...new Set(signals.map((s) => s.symbol))]))].map(([k, v]) => [k, v.days]));
  }

  // ---- helpers ----

  /** The page doesn't need the raw signals; a report on older rules is marked. */
  private view(s: Screener) {
    const r = s.report as Report | null;
    if (!r) return null;
    const { signals, clause, ...rest } = r;
    return { ...rest, outdated: !s.clause || !sameClause(clause, s.clause), signals: { chartink: signals.chartink.length, app: signals.app?.length ?? null } };
  }
  private checkRule(rule: unknown): void {
    const wrong = ruleError(rule);
    if (wrong) throw new BadRequestException(wrong);
  }
  private async need(id: string): Promise<Screener> {
    const s = await this.repo.screener(id);
    if (!s) throw new NotFoundException('That screener is not on the list');
    return s;
  }
  /** The screener with its rules as they are on Chartink right now. */
  private async current(id: string): Promise<Screener & { clause: string }> {
    const s = await this.need(id);
    const now = await this.ask(() => this.client.screener(s.slug));
    if (!now.clause) throw new BadRequestException('Chartink hides the rules of this screener');
    if (now.name !== s.name || !s.clause || !sameClause(now.clause, s.clause)) await this.repo.upsert({ ...now, source: s.source === 'LOGIN' ? 'LOGIN' : 'LINK' });
    return { ...s, name: now.name, clause: now.clause };
  }
  /** Chartink's problems reach the page as a plain sentence. */
  private async ask<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ChartinkError) throw new BadRequestException(err.message);
      throw err;
    }
  }
  private async once<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new BadRequestException('Already working on this screener. Wait for it to finish');
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }
}

const turnover = (days: DayBar[]) => {
  const last = days.slice(-20);
  return last.reduce((a, d) => a + d.c * d.v, 0) / Math.max(1, last.length);
};
