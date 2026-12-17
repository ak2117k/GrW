import { Inject, Injectable, Optional } from '@nestjs/common';
import { inflateRawSync } from 'zlib';
import type { EodRow, Rename } from '../domain/plan.types';

export type DayFile = { status: 'OK'; rows: EodRow[] } | { status: 'NOT_READY' | 'WRONG_DATE' };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const BASE = 'https://nsearchives.nseindia.com';
const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
/** NSE lists well over 2,000 EQ and BE stocks; fewer than this means the file was cut short. */
const MIN_STOCKS = 1500;

/** "15-Dec-2026" -> "20261215". */
function ymd(text: string): string | null {
  const m = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  const month = m ? MONTHS.indexOf(m[2].toUpperCase()) + 1 : 0;
  return m && month ? `${m[3]}${String(month).padStart(2, '0')}${m[1].padStart(2, '0')}` : null;
}
const lines = (text: string) => text.split(/\r?\n/).slice(1).map((l) => l.split(',').map((c) => c.trim()));

/** NSE's free end-of-day files. A day with no file is NOT_READY; any other failure throws, so it is tried again. */
@Injectable()
export class NseEodClient {
  constructor(@Optional() @Inject('SWING_PLAN_FETCH') private readonly fetcher: Fetch = (u, i) => fetch(u, i)) {}

  async dayFile(d: string): Promise<DayFile> {
    const res = await this.get(`/products/content/sec_bhavdata_full_${d.slice(6)}${d.slice(4, 6)}${d.slice(0, 4)}.csv`);
    if (res.status === 404) return { status: 'NOT_READY' };
    const rows = new Map<string, EodRow>();
    for (const c of lines((await this.ok(res)).toString('utf8'))) {
      if (c.length < 11 || (c[1] !== 'EQ' && c[1] !== 'BE')) continue;
      // On a holiday NSE can serve the previous day's file under the new name.
      if (ymd(c[2]) !== d) return { status: 'WRONG_DATE' };
      const [o, h, l, close, avg, v] = [c[4], c[5], c[6], c[8], c[9], c[10]].map(Number);
      if (rows.has(c[0]) || ![o, h, l, close, avg].every((x) => x > 0) || !(v >= 0)) continue;
      rows.set(c[0], { symbol: c[0], o, h, l, c: close, avg, v });
    }
    if (rows.size < MIN_STOCKS) throw new Error(`swing-plan: NSE file for ${d} has only ${rows.size} stocks`);
    return { status: 'OK', rows: [...rows.values()] };
  }

  /** Every symbol change NSE has published, oldest first. */
  async renames(): Promise<Rename[]> {
    const text = (await this.ok(await this.get('/content/equities/symbolchange.csv'))).toString('latin1');
    return lines(text)
      .filter((c) => c.length >= 4)
      .map((c) => c.slice(-3)) // company names contain commas
      .map(([from, to, on]) => ({ from, to, on: ymd(on) ?? '' }))
      .filter((r) => r.on)
      .sort((a, b) => (a.on < b.on ? -1 : 1));
  }

  /** Issued shares per stock, from the market-cap file inside the day's PR zip. */
  async shares(d: string): Promise<Map<string, number>> {
    const zip = await this.ok(await this.get(`/archives/equities/bhavcopy/pr/PR${d.slice(6)}${d.slice(4, 6)}${d.slice(2, 4)}.zip`));
    const out = new Map<string, number>();
    for (const c of lines(unzipOne(zip, /^mcap/i).toString('utf8'))) if (c.length >= 8 && c[1] && Number(c[7]) > 0) out.set(c[1], Number(c[7]));
    return out;
  }

  private get(path: string): Promise<Response> {
    return this.fetcher(BASE + path, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' }, signal: AbortSignal.timeout(60_000) });
  }

  private async ok(res: Response): Promise<Buffer> {
    if (!res.ok) throw new Error(`swing-plan: NSE answered HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

/** The first file in a zip whose name matches, read through the zip's central directory. */
function unzipOne(zip: Buffer, name: RegExp): Buffer {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new Error('swing-plan: not a zip file');
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const nameLength = zip.readUInt16LE(at + 28);
    if (name.test(zip.toString('utf8', at + 46, at + 46 + nameLength))) {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + zip.readUInt32LE(at + 20));
      return zip.readUInt16LE(at + 10) === 0 ? body : inflateRawSync(body);
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error(`swing-plan: no ${name} file in the zip`);
}
