/**
 * ANAND SWING PROFIT HISTORY. Offline: writes one SQL file with the two older profit years the scanner needs. Adds rows
 * only, and only for companies whose latest year is already loaded, so the TEST4 plan reads exactly what it read before.
 *
 *   npx tsx scripts/anand-profit-seed.ts --data C:/.../research/anand-swing --out anand-profit-seed.sql
 */
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { profitPasses } from '../src/modules/swing-plan/anand/anand-rules';
import { loadResearch } from './lib/swing-plan-data';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const DATA = arg('data', '../../research/anand-swing');
const { days, profitYears } = loadResearch(DATA);
const today = days[days.length - 1];
/** A company that has not reported for over a year can't pass, so its history is left out. */
const oldest = String(+today - 10_000);
const text = (s: string) => `'${s.replace(/'/g, "''")}'`;
const rows: string[] = [];
let pass = 0;
for (const symbol of Object.keys(JSON.parse(readFileSync(join(DATA, 'replay-inputs/fund7.json'), 'utf8')))) {
  const years = profitYears(symbol, today, 4);
  const latest = years.at(-1)?.[0];
  if (!latest || latest < oldest) continue;
  if (profitPasses(years.map(([usableFrom, crore]) => ({ usableFrom, crore })), today)) pass++;
  for (const [usableFrom, crore] of years) {
    rows.push(`INSERT INTO swing_plan_profit (symbol, usable_from, crore) SELECT ${text(symbol)}, '${usableFrom}', ${crore} WHERE EXISTS (SELECT 1 FROM swing_plan_profit WHERE symbol = ${text(symbol)} AND usable_from = '${latest}') ON CONFLICT DO NOTHING;`);
  }
}
writeFileSync(arg('out', 'anand-profit-seed.sql'), ['BEGIN;', ...rows, 'COMMIT;', ''].join('\n'));
console.log(`${rows.length} rows; ${pass} companies pass the profit rules on ${today}`);
