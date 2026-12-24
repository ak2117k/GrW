/**
 * Reads a Chartink rule text ("scan clause"). Price rules in Chartink's history are true for each past day, but company
 * figures (market cap, yearly profit) are TODAY'S figures applied to the past. Those are taken out here so the app can
 * check them with what was known on the day.
 */
export type Op = '>' | '>=' | '<' | '<=';
export type CompanyRule =
  | { kind: 'CAP'; op: Op; value: number; text: string }
  /** This year's profit against a number (crore). */
  | { kind: 'PROFIT'; op: Op; value: number; text: string }
  /** This year's profit against `times` the profit `back` years before. */
  | { kind: 'GROWTH'; op: Op; back: number; times: number; text: string };

export interface Clause {
  /** Every rule, one line each, for the page and the AI. */
  rules: string[];
  /** Company rules the app checks itself. */
  company: CompanyRule[];
  /** Company rules the app has no history for: Chartink's figure of today stays in use. */
  unchecked: string[];
  /** The clause without `company`, or null when it can't be taken apart safely (an "or", or groups inside groups). */
  priceOnly: string | null;
  /** It uses minute or hour candles: a match in the morning may be gone at the 15:10 buy, so it can't be tested here. */
  intraday: boolean;
}

const PROFIT = 'yearly net profit/reported profit after tax';
const NUM = '(\\d+(?:\\.\\d+)?)';
const OP = '(>=|<=|>|<)';
const CAP_RE = new RegExp(`^market cap ${OP} ${NUM}$`);
const PROFIT_RE = new RegExp(`^${PROFIT} ${OP} ${NUM}$`);
const GROWTH_RE = new RegExp(`^${PROFIT} ${OP} (\\d+) years? ago net profit/reported profit after tax(?: \\* ${NUM})?$`);
const COMPANY = /\b(yearly|quarterly|half yearly|ttm|market cap|net profit|sales|eps|book value|debt|promoter|dividend|return on|roce|industry|face value|p\/?e\b)/;

const tidy = (s: string) => s.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').replace(/ , /g, ', ').trim();

export function readClause(clause: string): Clause {
  const inner = clause.trim().match(/^\(\s*(\{[^}]+\})\s*\(([\s\S]*)\)\s*\)$/);
  const body = inner ? inner[2] : clause;
  const raw = body.split(/\s+and\s+/i).map((r) => r.trim()).filter(Boolean);
  const balanced = (r: string) => (r.match(/\(/g) ?? []).length === (r.match(/\)/g) ?? []).length;
  const flat = !!inner && !/\s+or\s+/i.test(body) && raw.every((r) => balanced(r) && !/[{}]/.test(r));

  const company: CompanyRule[] = [];
  const unchecked: string[] = [];
  const price: string[] = [];
  for (const r of raw) {
    const text = tidy(r);
    const s = text.toLowerCase();
    let m: RegExpMatchArray | null;
    if ((m = s.match(CAP_RE))) company.push({ kind: 'CAP', op: m[1] as Op, value: +m[2], text });
    else if ((m = s.match(PROFIT_RE))) company.push({ kind: 'PROFIT', op: m[1] as Op, value: +m[2], text });
    else if ((m = s.match(GROWTH_RE))) company.push({ kind: 'GROWTH', op: m[1] as Op, back: +m[2], times: m[3] ? +m[3] : 1, text });
    else {
      if (COMPANY.test(s)) unchecked.push(text);
      price.push(r);
    }
  }
  const usable = flat && price.length > 0;
  return {
    rules: raw.map(tidy),
    company: usable ? company : [],
    unchecked: usable ? unchecked : [...company.map((c) => c.text), ...unchecked],
    intraday: /\b\d+\s*(minute|hour)s?\b/i.test(body),
    priceOnly: usable ? `( ${inner![1]} ( ${price.join(' and ')} ) )` : null,
  };
}

/** The same rules, whatever the spacing. */
export const sameClause = (a: string, b: string) => a.replace(/\s+/g, '') === b.replace(/\s+/g, '');

const passes = (a: number, op: Op, b: number) => (op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b);

/** One company year: net profit in crore, and the day (YYYYMMDD) it was public. */
export interface ProfitYear { usableFrom: string; crore: number }

/** Checks the company rules with what was known on `day`. UNKNOWN: a figure is missing. `why` names the first failure. */
export function checkCompany(rules: CompanyRule[], day: string, capCr: number | null, years: ProfitYear[]): { result: 'PASS' | 'FAIL' | 'UNKNOWN'; why: string } {
  const known = years.filter((y) => y.usableFrom <= day).sort((a, b) => (a.usableFrom < b.usableFrom ? 1 : -1));
  let missing = '';
  for (const r of rules) {
    if (r.kind === 'CAP') {
      if (capCr === null) missing ||= 'market cap not known';
      else if (!passes(capCr, r.op, r.value)) return { result: 'FAIL', why: `the market cap is about ₹${Math.round(capCr).toLocaleString('en-IN')} crore` };
      continue;
    }
    const now = known[0]?.crore;
    const then = r.kind === 'GROWTH' ? known[r.back]?.crore : undefined;
    if (now === undefined || (r.kind === 'GROWTH' && then === undefined)) {
      missing ||= 'profit history not known';
      continue;
    }
    if (passes(now, r.op, r.kind === 'GROWTH' ? then! * r.times : r.value)) continue;
    // Today's figures pass but that day's did not: the results came out later.
    const later = years.some((y) => y.usableFrom > day);
    return { result: 'FAIL', why: later ? 'the yearly results that pass are not out yet' : `the yearly profit (₹${Math.round(now)} crore) does not pass "${r.text}"` };
  }
  return missing ? { result: 'UNKNOWN', why: missing } : { result: 'PASS', why: '' };
}
