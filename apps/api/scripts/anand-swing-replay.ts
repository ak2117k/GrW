/**
 * OWNER RULE REPLAY. Offline: checks the app's exit code trade by trade against the research the owner's rule was chosen on.
 *
 *   npx tsx scripts/anand-swing-replay.ts --data C:/.../research/anand-swing
 */
import { execFileSync } from 'child_process';
import { join } from 'path';
import { type SwingTrade, type Bar, onSignal, openTrade, OWNER_RULE, profit, step } from '../src/modules/swing-plan/screener/trade';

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
    const done: SwingTrade[] = [];
    for (const s of Object.keys(B)) {
      const bars = B[s].map((b, i) => ({ ...b, eod: i === B[s].length - 1 || B[s][i + 1].d !== b.d }));
      const signals = new Map(L.filter((x) => x.s === s).map((x) => [x.k, x]));
      const mine: SwingTrade[] = [];
      bars.forEach((b, i) => {
        const sig = signals.get(i);
        const verdict = sig && onSignal(mine, s, b.d, 0, 99);
        if (verdict?.verdict === 'BUY') verdict.endWait.forEach((t) => (t.phase = 'DONE'));
        for (const t of mine) step(t, b);
        if (sig && verdict?.verdict === 'BUY') mine.push(openTrade(s, b.d, sig.e, OWNER_RULE));
      });
      done.push(...mine);
    }
    const WHY = { STOP: 'stop', TARGET: 'target', TIME: 'time', KILL_SWITCH: 'kill' };
    const got = done.map((t) => [t.symbol, t.signalDay, t.legs.map((l) => `${l.why ? WHY[l.why] : 'OPEN'}:${((l.gain ?? ((t.last / l.buy - 1) * 100 - 0.3) * 1000) / 1000).toFixed(2)}`).join('+')].join(' '));
    const extra = got.filter((x) => !want.includes(x));
    const missing = want.filter((x) => !got.includes(x));
    const sum = done.reduce((a, t) => a + profit(t), 0) / 1e5;
    console.log(`${set}: ${got.length} trades (want ${want.length}), ${extra.length} extra, ${missing.length} missing, total ${sum.toFixed(2)} lakh (want ${total})`, extra.slice(0, 8), missing.slice(0, 8));
    if (extra.length || missing.length || sum.toFixed(2) !== total.toFixed(2)) bad++;
  }
  return bad;
}

process.exitCode = exits();
