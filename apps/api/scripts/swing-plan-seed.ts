/**
 * SWING PLAN STARTING DATA. Offline: builds the stored price history from the research files and writes one SQL file.
 * The file is a single transaction and fails, changing nothing, when the tables already hold data.
 *
 *   npx tsx scripts/swing-plan-seed.ts --data ../../../GrW/research/anand-swing --out swing-plan-seed.sql.gz
 *
 * Load it on the server only with at least 700 MB of free disk (check with df -h first):
 *   gunzip -c swing-plan-seed.sql.gz | docker exec -i grw-postgres psql -U grw -d grw -v ON_ERROR_STOP=1 -q
 */
import { writeFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { PLAN_VERSION } from '../src/modules/swing-plan/domain/rules';
import { appendBar, emptySeries } from '../src/modules/swing-plan/domain/series';
import { marketStrength } from '../src/modules/swing-plan/domain/strength';
import type { Series } from '../src/modules/swing-plan/domain/types';
import { loadResearch } from './lib/swing-plan-data';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const { days: allDays, rowsOf, sharesOn, profitYears } = loadResearch(arg('data', '../../research/anand-swing'));
const days = allDays.filter((d) => d <= arg('to', '99999999'));
const last = days[days.length - 1];
const all = new Map<string, Series>();
for (const day of days) {
  for (const { symbol, ...bar } of rowsOf(day)) {
    if (!all.has(symbol)) all.set(symbol, emptySeries(symbol));
    appendBar(all.get(symbol)!, { d: day, ...bar });
  }
}
const text = (s: string) => `'${s.replace(/'/g, "''")}'`;
// Stocks that have not traded for about 18 months are gone; leave them out.
const kept = [...all.values()].filter((s) => s.days[s.days.length - 1].d >= days[days.length - 380]);
const sql = ['BEGIN;'];
for (const s of kept) {
  s.shares = sharesOn(s.symbol, last);
  const hex = gzipSync(JSON.stringify(s)).toString('hex');
  sql.push(`INSERT INTO swing_plan_series (symbol, data, last_day, updated_at) VALUES (${text(s.symbol)}, '\\x${hex}', '${s.days[s.days.length - 1].d}', now());`);
  for (const [usableFrom, crore] of profitYears(s.symbol, last)) sql.push(`INSERT INTO swing_plan_profit (symbol, usable_from, crore) VALUES (${text(s.symbol)}, '${usableFrom}', ${crore});`);
}
const { above, total } = marketStrength(all.values(), last);
sql.push(`INSERT INTO swing_plan_days (version, day, above, total, signals) VALUES ('${PLAN_VERSION}', '${last}', ${above}, ${total}, 0);`, 'COMMIT;');
const out = gzipSync(sql.join('\n'));
writeFileSync(arg('out', 'swing-plan-seed.sql.gz'), out);
console.log(`${kept.length} stocks to ${last}, strength ${above}/${total}, ${(out.length / 1e6).toFixed(1)} MB`);
