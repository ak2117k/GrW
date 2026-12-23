import { Injectable } from '@nestjs/common';
import { Prisma, type SwingPlanSignal, type SwingPlanTrade } from '@prisma/client';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { EveningReport, SwingDay, SwingSignal, SwingStore, SwingTrade } from '../domain/plan.types';
import { PLAN_VERSION } from '../domain/rules';
import type { Series } from '../domain/types';

const BATCH = 100;
const zip = promisify(gzip);
const unzip = promisify(gunzip);

const toSignal = (r: SwingPlanSignal): SwingSignal => ({ id: r.id, day: r.day, symbol: r.symbol, close: r.close, result: r.result as SwingSignal['result'], settled: r.settled });
const toTrade = ({ version: _v, createdAt: _c, updatedAt: _u, ...r }: SwingPlanTrade): SwingTrade => ({ ...r, reason: r.reason as SwingTrade['reason'] });

@Injectable()
export class SwingPlanRepository {
  constructor(private readonly prisma: PrismaService) {}

  lastDay(): Promise<string | null> {
    return new PrismaStore(this.prisma).lastDay();
  }

  waitingSignals(): Promise<SwingSignal[]> {
    return new PrismaStore(this.prisma).waitingSignals();
  }

  /** For the page: the last processed day, its signals, the latest 200 skipped ones, and every trade. */
  async overview() {
    const version = PLAN_VERSION;
    const last = await this.prisma.swingPlanDay.findFirst({ where: { version }, orderBy: { day: 'desc' }, omit: { version: true } });
    const [today, skipped, trades] = await Promise.all([
      this.prisma.swingPlanSignal.findMany({ where: { version, day: last?.day ?? '' }, orderBy: { symbol: 'asc' } }),
      this.prisma.swingPlanSignal.findMany({ where: { version, result: { not: 'BUY' } }, orderBy: [{ day: 'desc' }, { symbol: 'asc' }], take: 200 }),
      this.prisma.swingPlanTrade.findMany({ where: { version }, orderBy: [{ buyDay: 'desc' }, { symbol: 'asc' }] }),
    ]);
    return { last, today: today.map(toSignal), skipped: skipped.map(toSignal), trades: trades.map(toTrade) };
  }

  openTrades(): Promise<SwingTrade[]> {
    return new PrismaStore(this.prisma).openTrades();
  }

  async report(day: string): Promise<EveningReport> {
    const version = PLAN_VERSION;
    const [row, signals, sold, open] = await Promise.all([
      this.prisma.swingPlanDay.findUniqueOrThrow({ where: { version_day: { version, day } }, select: { day: true, above: true, total: true, signals: true } }),
      this.prisma.swingPlanSignal.findMany({ where: { version, day }, orderBy: { symbol: 'asc' } }),
      this.prisma.swingPlanTrade.findMany({ where: { version, exitDay: day }, orderBy: { symbol: 'asc' } }),
      new PrismaStore(this.prisma).openTrades(),
    ]);
    return { day: row, signals: signals.map(toSignal), sold: sold.map(toTrade), open };
  }

  /** Runs `fn` in one transaction: if it throws, the database is left as it was. */
  inTransaction<T>(fn: (store: SwingStore) => Promise<T>): Promise<T> {
    return this.prisma.$transaction((tx) => fn(new PrismaStore(tx)), { maxWait: 10_000, timeout: 300_000 });
  }
}

class PrismaStore implements SwingStore {
  constructor(private readonly db: Prisma.TransactionClient) {}

  async lastDay() {
    return (await this.db.swingPlanDay.findFirst({ where: { version: PLAN_VERSION }, orderBy: { day: 'desc' } }))?.day ?? null;
  }
  daysAfter(day: string) {
    return this.db.swingPlanDay.count({ where: { version: PLAN_VERSION, day: { gt: day } } });
  }
  async openTrades() {
    return (await this.db.swingPlanTrade.findMany({ where: { version: PLAN_VERSION, exitDay: null } })).map(toTrade);
  }
  async waitingSignals() {
    return (await this.db.swingPlanSignal.findMany({ where: { version: PLAN_VERSION, result: 'BUY', settled: false } })).map(toSignal);
  }
  async profits(day: string) {
    const rows = await this.db.swingPlanProfit.findMany({ where: { usableFrom: { lte: day } }, orderBy: { usableFrom: 'asc' } });
    return new Map(rows.map((r) => [r.symbol, r.crore])); // the latest usable year wins
  }

  async *seriesBatches() {
    for (let after = ''; ; ) {
      const rows = await this.db.swingPlanSeries.findMany({ where: { symbol: { gt: after } }, orderBy: { symbol: 'asc' }, take: BATCH });
      if (!rows.length) return;
      after = rows[rows.length - 1].symbol;
      const batch: Series[] = [];
      for (const r of rows) batch.push({ ...JSON.parse((await unzip(r.data)).toString('utf8')), symbol: r.symbol });
      yield batch;
    }
  }

  async rename(from: string, to: string) {
    const [old, taken] = await Promise.all([from, to].map((symbol) => this.db.swingPlanSeries.count({ where: { symbol } })));
    if (!old || taken) return;
    const move = { where: { symbol: from }, data: { symbol: to } };
    await this.db.swingPlanSeries.update(move);
    await this.db.swingPlanSignal.updateMany(move);
    await this.db.swingPlanTrade.updateMany(move);
    await this.db.anandSwingTrade.updateMany(move);
    if (!(await this.db.swingPlanProfit.count({ where: { symbol: to } }))) await this.db.swingPlanProfit.updateMany(move);
  }

  async saveSeries(batch: Series[]) {
    for (const s of batch) {
      const data = await packSeries(s);
      const lastDay = s.days[s.days.length - 1].d;
      await this.db.swingPlanSeries.upsert({ where: { symbol: s.symbol }, create: { symbol: s.symbol, data, lastDay }, update: { data, lastDay } });
    }
  }

  async addSignal(s: Omit<SwingSignal, 'id'>) {
    await this.db.swingPlanSignal.create({ data: { ...s, version: PLAN_VERSION } });
  }
  async saveSignal({ id, ...data }: SwingSignal) {
    await this.db.swingPlanSignal.update({ where: { id }, data });
  }
  async addTrade(t: Omit<SwingTrade, 'id'>) {
    await this.db.swingPlanTrade.create({ data: { ...t, version: PLAN_VERSION } });
  }
  async saveTrade({ id, ...data }: SwingTrade) {
    // Only while open: the evening job must not reopen a trade the kill switch has just closed.
    await this.db.swingPlanTrade.updateMany({ where: { id, exitDay: null }, data });
  }
  async addDay(d: SwingDay) {
    await this.db.swingPlanDay.create({ data: { ...d, version: PLAN_VERSION } });
  }
}

async function packSeries(s: Series): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await zip(JSON.stringify(s)));
}
