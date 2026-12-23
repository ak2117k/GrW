/**
 * ANAND SWING REPLAY. Offline: reads research files, writes nothing.
 * exits:   the app's exit rule on the hourly prices the rule was chosen on, trade by trade against lay.js.
 * signals: the app's scanner rules on NSE's daily files against Chartink's own list (entry.json, 4 May - 21 Dec 2026).
 *
 *   npx tsx scripts/anand-swing-replay.ts exits   --data C:/.../research/anand-swing
 *   npx tsx scripts/anand-swing-replay.ts signals --data C:/.../research/anand-swing
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { macdRulesPass, pricesPass, profitPasses } from '../src/modules/swing-plan/anand/anand-rules';
import { type AnandTrade, type Bar, onSignal, openTrade, profit, step } from '../src/modules/swing-plan/anand/anand-trade';
import { appendBar, emptySeries } from '../src/modules/swing-plan/domain/series';
import type { Series } from '../src/modules/swing-plan/domain/types';
import { loadResearch } from './lib/swing-plan-data';

const at = process.argv.indexOf('--data');
const DATA = at < 0 ? '../../research/anand-swing' : process.argv[at + 1];
const LAB = join(DATA, 'exit-search-2026-12-22');

/** Runs research code in its own process and returns the list and prices it used. */
function lab(set: string): { B: Record<string, Bar[]>; L: { s: string; d: string; k: number; e: number }[]; want: string[] } {
  const code = `process.argv[2]='${set}';const m=require('./bb2.js'),A=require('./all2.js');
    const G=m.run({max:180,a:.1,lock:'touch',sl:.2,t:3,F:.3,w:.3,X:.15,K:1,s2:.07});
    process.stdout.write(JSON.stringify({B:A.B,L:A.L,want:G.map(g=>[g.s,g.d,g.legs.map(l=>l.w+':'+l.x.toFixed(2)).join('+')].join(' '))}))`;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { cwd: LAB, maxBuffer: 1 << 30 }).toString());
}

function exits(): number {
  let bad = 0;
  for (const [set, total] of [['LIST', 7.07], ['HYBH', 9.85]] as const) {
    const { B, L, want } = lab(set);
    const done: AnandTrade[] = [];
    for (const s of Object.keys(B)) {
      const bars = B[s].map((b, i) => ({ ...b, eod: i === B[s].length - 1 || B[s][i + 1].d !== b.d }));
      const signals = new Map(L.filter((x) => x.s === s).map((x) => [x.k, x]));
      const mine: AnandTrade[] = [];
      bars.forEach((b, i) => {
        const sig = signals.get(i);
        const verdict = sig && onSignal(mine, s, b.d, 0, 99);
        if (verdict?.verdict === 'BUY') verdict.endWait.forEach((t) => (t.phase = 'DONE'));
        for (const t of mine) step(t, b);
        if (sig && verdict?.verdict === 'BUY') mine.push(openTrade(s, b.d, sig.e));
      });
      done.push(...mine);
    }
    const WHY = { STOP: 'stop', TARGET: 'target', DAY_180: 'time', KILL_SWITCH: 'kill' };
    const got = done.map((t) => [t.symbol, t.signalDay, t.legs.map((l) => `${l.why ? WHY[l.why] : 'OPEN'}:${((l.gain ?? ((t.last / l.buy - 1) * 100 - 0.3) * 1000) / 1000).toFixed(2)}`).join('+')].join(' '));
    const extra = got.filter((x) => !want.includes(x));
    const missing = want.filter((x) => !got.includes(x));
    const sum = done.reduce((a, t) => a + profit(t), 0) / 1e5;
    console.log(`${set}: ${got.length} trades (want ${want.length}), ${extra.length} extra, ${missing.length} missing, total ${sum.toFixed(2)} lakh (want ${total})`, extra.slice(0, 8), missing.slice(0, 8));
    if (extra.length || missing.length || sum.toFixed(2) !== total.toFixed(2)) bad++;
  }
  return bad;
}

function signals(): number {
  const { days, rowsOf, sharesOn, profitYears } = loadResearch(DATA);
  const want = (JSON.parse(readFileSync(join(LAB, 'entry.json'), 'utf8')) as { d: string; s: string }[]).map((x) => `${x.d} ${x.s}`);
  const all = new Map<string, Series>();
  const got: string[] = [];
  const strict: string[] = [];
  for (const day of days.filter((d) => d >= '20230101')) {
    for (const { symbol, ...bar } of rowsOf(day)) {
      if (!all.has(symbol)) all.set(symbol, emptySeries(symbol));
      const s = all.get(symbol)!;
      appendBar(s, { d: day, ...bar });
      if (day < '20260504') continue;
      // Chartink counts March-year results from 30 April; the app only once they are published. Compare like with like.
      const years = profitYears(symbol, '20260601', 4).map(([usableFrom, crore]) => ({ usableFrom, crore }));
      if (!profitPasses(years, '20260601')) continue;
      s.shares = sharesOn(symbol, day);
      if (pricesPass(s) === 'PASS') {
        got.push(`${day} ${symbol}`);
        if (macdRulesPass(s)) strict.push(`${day} ${symbol}`);
      }
    }
  }
  const seen = want.filter((x) => x.slice(0, 8) <= days[days.length - 1]);
  console.log(`Chartink ${seen.length}, app ${got.length}, both ${got.filter((x) => seen.includes(x)).length}; also pass the 23 Dec rules: ${strict.length}, of Chartink's list ${strict.filter((x) => seen.includes(x)).length}`);
  console.log('missing', seen.filter((x) => !got.includes(x)));
  console.log('extra', got.filter((x) => !seen.includes(x)));
  return 0;
}

process.exitCode = process.argv[2] === 'signals' ? signals() : exits();
