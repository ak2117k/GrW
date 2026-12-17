# Swing Plan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Find ARYAN_TEST4 stocks every evening, message them on Telegram, paper trade them, and later buy them for real by button or automatically.

**Architecture:** One new API module, `swing-plan`, calculates everything from NSE's daily files. Paper trading is complete and useful on its own (Tasks 1-5). Real orders sit in `swing-plan/live/` behind a locked switch (Tasks 6-8).

**Tech Stack:** NestJS, Prisma/PostgreSQL, React, Jest, `fflate` (new, to read NSE's zip file).

**Spec:** `docs/superpowers/specs/2026-12-17-swing-plan-design.md` (read "Kept simple" at the top first)

## Global Constraints

- Work in a new worktree from `origin/main`. **Never push any branch without the owner's OK:** pushing changes the live site.
- Rules are fixed as version `TEST4-v1`: 20% stop, 120 trading days, market strength > 60%, skip if the open is more than 2% below the signal close.
- Paper Rs 1,00,000 per trade; charges 0.3% of the buy amount. Real Rs 20,000 per trade, changeable on the page.
- Defaults: `SWING_PLAN=off`, `SWING_PLAN_LIVE_ALLOWED=false`.
- Only `swing-plan/live/` may import order code. Nothing in `swing-plan` may import `signal-fanout`, `auto-execution` services (types are allowed), `trade-engine` or `signal-trader`.
- Server has about 1.6 GB of disk and 166 MB of memory free: process stocks in batches of 100 and delete each file after use.
- Crons are named, use `timeZone: 'Asia/Kolkata'`, and do nothing when `bootJobsEnabled()` is false.

## Review Focus

1. NSE serves yesterday's file on a holiday: reject it, change nothing (Task 2).
2. The evening job runs twice or crashes halfway: no duplicate or half-saved day (Task 2).
3. The owner taps Buy twice, or the server restarts during a buy: one order only (Task 6).
4. Shares are bought but the stop is refused: urgent message, retry, no more buys (Task 7).
5. The owner already holds the same stock: the plan sells only the shares it bought (Task 7).

---

### Task 1: Rules that match the backtest

**Files:**
- Create: `apps/api/src/modules/swing-plan/domain/{types,indicators,rules,strength,exits}.ts`
- Create: `apps/api/scripts/swing-plan-replay.ts`
- Test: `apps/api/src/modules/swing-plan/domain/{rules,strength,exits}.spec.ts`

**Interfaces - Produces:**

```ts
interface DayBar { d: string /* YYYYMMDD */; o: number; h: number; l: number; c: number; avg: number; v: number; rawV: number }
interface WeekBar { key: string /* Monday */; h: number; l: number; c: number }
interface Series { symbol: string; days: DayBar[] /* last 400 */; weeks: WeekBar[]; months: { key: string; c: number }[]; bars: number; shares: number | null }
passesRules(s: Series, netProfitCr: number | null): { pass: boolean; profitUnknown: boolean; failed: string[] }
marketStrength(all: Iterable<Series>, day: string): { above: number; total: number; ratio: number }
stepTrade(t: { buy: number; day: number }, bar: DayBar, isBuyDay: boolean): { exit: null | { price: number; reason: 'STOP' | 'DAY_120' }; day: number }
splitFactor(prevClose: number, open: number): number | null
```

- [ ] **Step 1:** Copy the raw NSE files from the session scratchpad `v7/days` to `research/anand-swing/days/` and add that folder to `.gitignore`. If they are gone, run `research/anand-swing/fetch.js`.
- [ ] **Step 2: Write failing tests**

```ts
expect(stepTrade({ buy: 100, day: 1 }, bar({ o: 75, l: 74, c: 76 }), false).exit).toEqual({ price: 75, reason: 'STOP' }); // opened below the stop
expect(stepTrade({ buy: 100, day: 0 }, bar({ o: 100, l: 79, c: 90 }), true).exit).toEqual({ price: 80, reason: 'STOP' });
expect(stepTrade({ buy: 100, day: 119 }, bar({ o: 110, l: 108, c: 112 }), false).exit).toEqual({ price: 112, reason: 'DAY_120' });
expect(stepTrade({ buy: 100, day: 118 }, bar({ o: 110, l: 108, c: 112 }), false).exit).toBeNull();
expect(splitFactor(100, 50)).toBeCloseTo(0.5);
expect(splitFactor(100, 85)).toBeNull();
expect(passesRules(goodSeries, null)).toMatchObject({ pass: false, profitUnknown: true });
```

- [ ] **Step 3:** Run `cd apps/api && npx jest swing-plan/domain`. Expected: FAIL, modules not found.
- [ ] **Step 4:** Implement by porting the formulas in `research/anand-swing/settings-search-2026-12-16/eng.js` and the rule values in `lib.js`. Weekly and monthly values include the current unfinished week and month. Market strength follows `loss-cut-2026-12-17/ls.js` (close x volume at least 2,00,00,000; more than 60 bars). Run the tests again. Expected: PASS.
- [ ] **Step 5:** Write the replay script. It must use only the 400-day and weekly arrays, not the full history. Run `npx ts-node scripts/swing-plan-replay.ts --from 20241216 --to 20261214`. Expected, valued at the 15 Dec 2026 close:

```
signals 833 | weak market 399 | trades 178 | open 37 | win 43.3% | profit 1064624
strength 20261215: 629 / 1336
with the 2% opening check: trades 176
```

**Stop and tell the owner if these don't match.** List each different stock and why.
- [ ] **Step 6:** Commit `feat(swing-plan): rules that reproduce the backtest`.

---

### Task 2: Prices, database and the evening job

**Files:**
- Create: `prisma/migrations/<next>_swing_plan/migration.sql`; modify `prisma/schema.prisma`
- Create: `swing-plan/{swing-plan.module.ts,services/nse-eod.client.ts,services/swing-plan-nightly.service.ts,repositories/swing-plan.repository.ts}`
- Create: `apps/api/scripts/swing-plan-seed.ts`; modify `apps/api/src/app.module.ts`
- Test: `nse-eod.client.spec.ts`, `swing-plan-nightly.service.spec.ts`

**Interfaces:**
- Consumes: everything from Task 1.
- Produces:

```ts
NseEodClient.dayFile(d: string): Promise<{ status: 'OK'; rows: EodRow[] } | { status: 'NOT_READY' | 'WRONG_DATE' }>
SwingPlanNightly.run(now: Date): Promise<{ processed: string[] }>
SwingPlanRepository.openTrades(): Promise<SwingTrade[]>
SwingPlanRepository.signalsFor(d: string): Promise<SwingSignal[]>
// SwingSignal.result: 'BUY' | 'WEAK_MARKET' | 'ALREADY_HOLDING' | 'PROFIT_UNKNOWN' | 'WEAK_OPEN' | 'NOT_TRADED'
```

Tables: `swing_plan_series` (one row per stock, arrays stored as bytes), `swing_plan_days`, `swing_plan_signals` (unique: version + date + stock), `swing_plan_trades`, `swing_plan_profit`.

- [ ] **Step 1: Write failing tests** using three small daily files and an in-memory repository:
  - `rejects a file whose inside date is not the requested day`
  - `running twice on the same day creates no second signal or trade`
  - `an error after trades are opened leaves the day unprocessed and nothing saved`
  - `two missed days are processed oldest first`
  - `opens the paper trade at the next day's open, and marks WEAK_OPEN at -2.1% but not at -2.0%`
  - `a stock with no price for 5 trading days becomes NOT_TRADED`
  - `ignores a new signal while a trade in that stock is open`
  - `a split while a trade is open halves the buy price and keeps the profit %`
  - `follows a changed stock name`
- [ ] **Step 2:** Run `npx jest swing-plan`. Expected: FAIL.
- [ ] **Step 3:** Implement. Cron `swing-plan-nightly`: every 30 minutes from 18:30 to 23:00 Monday to Friday, plus 07:30. Work in the order given in spec section 6, saving each day in one database transaction. Read market-cap shares from NSE's `PR` zip on the first trading day of each month.
- [ ] **Step 4:** Write the seed script: raw files plus `fund7.json` in, one compressed file out, and `--load` to put it in the database. It must refuse to load with less than 700 MB of free disk.
- [ ] **Step 5:** Run `npx jest swing-plan` and `npx tsc --noEmit -p apps/api`. Expected: PASS, no errors. Load the seed into a local database and confirm that the last day's signals equal the replay's.
- [ ] **Step 6:** Commit `feat(swing-plan): evening job and storage`.

---

### Task 3: Telegram, morning check and safety

**Files:**
- Create: `swing-plan/services/{swing-plan-messages.ts,swing-plan-morning.service.ts}`
- Modify: `trade-core/risk-wall/kill-gate.ts`, `trade-core/risk-wall/services/silo-square-off.adapter.ts`, `ops-manager/contracts/jobs.ts`
- Test: `swing-plan-messages.spec.ts`, `swing-plan-morning.service.spec.ts`, `swing-plan-boundary.spec.ts`, and the changed files' own specs

**Interfaces - Produces:** `eveningText(day)`, `morningText(checks)`, `SwingPlanMorning.check(now): Promise<{ symbol: string; open: number | null; verdict: 'BUY' | 'SKIP' | 'UNKNOWN' }[]>`

- [ ] **Step 1: Write failing tests:** evening text matches spec section 8 exactly for a strong and a weak day; a late day says `LATE - too late to buy at the open`; an unreadable price gives `UNKNOWN` and the text never contains `BUY`; no new paper trade while the kill switch is on; the kill switch closes open paper trades; the health check is red when the last trading day is missing at 08:00; the boundary test fails if a forbidden module is imported.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement with `sendOpsAlert`, key `swing-plan:<date>`. Cron `swing-plan-morning` at 09:16 on trading days. Add `'swing-plan'` to `GuardedEntry`.
- [ ] **Step 4:** Run `npx jest swing-plan trade-core ops-manager`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(swing-plan): Telegram, morning check, kill switch, health check`.

---

### Task 4: The page

**Files:**
- Create: `swing-plan/controllers/swing-plan.controller.ts` (`@AdminOnly()`, `GET api/swing-plan/summary`, `/signals`, `/trades`)
- Create: `apps/web/src/pages/swing-plan/SwingPlanPage.tsx`, `apps/web/src/services/swingPlan.ts`, `apps/web/src/hooks/useSwingPlan.ts`
- Modify: `apps/web/src/App.tsx`, `apps/web/src/components/layout/navItems.ts`
- Test: `swing-plan.controller.spec.ts`, `SwingPlanPage.test.tsx`

- [ ] **Step 1: Write failing tests:** shows market strength with BUY or DON'T BUY; open, closed and skipped tabs; a red banner when the data is old; "Too early to judge" below 30 closed trades; non-admins are refused.
- [ ] **Step 2:** Run the API test with `npx jest swing-plan.controller` and the web test with `cd apps/web && npx vitest run swing-plan`. Expected: FAIL.
- [ ] **Step 3:** Implement the layout in spec section 9, following `BreakoutSwingPage.tsx`. Refresh once a minute.
- [ ] **Step 4:** Run both tests and `npm run build`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(swing-plan): page`.

---

### Task 5: Start paper trading (needs the owner's OK)

- [ ] **Step 1:** Show the owner the replay result and the page. **Ask before pushing.**
- [ ] **Step 2:** Push after 15:35 IST with `SWING_PLAN=off`. Confirm the deploy and that existing trading works.
- [ ] **Step 3:** Load the seed on the server. Record disk and memory before and after.
- [ ] **Step 4:** **Ask before** setting `SWING_PLAN=paper`. That evening, check the Telegram message, the strength and the saved day.

---

### Task 6: Settings and real buying (stays locked)

**Files:**
- Create: `swing-plan/live/{live-settings.service.ts,live-limits.ts,swing-order.service.ts,swing-buttons.handler.ts}`
- Create: migration for `swing_plan_settings`, `swing_plan_settings_history`, `swing_plan_orders`
- Modify: `exit-authority/telegram/owner-buttons.service.ts` (pass taps starting `sw:` to the swing handler after the existing owner check), the controller and the page (Settings panel)
- Test: one spec per new file, plus `owner-buttons.service.spec.ts`

**Interfaces:**
- Consumes: `OwnerBrokerSessionProvider.withOwnerSession`, `placeOrderClassified`, `cancelOrderClassified`, `getOrderBookEnvelope`.
- Produces:

```ts
type LiveMode = 'OFF' | 'BUTTON' | 'AUTO'
interface LiveSettings { mode: LiveMode; paused: boolean; perTrade: number; maxTotal: number; maxPerDay: number; keepFree: number; dailyLoss: number }
// first values: OFF, false, 20000, 500000, 3, 100000, 10000
checkLimits(s: LiveSettings, f: { used: number; buysToday: number; freeCash: number | null; lossToday: number; price: number }): { ok: true; qty: number } | { ok: false; reason: string }
SwingOrderService.buy(signalId: string, via: 'BUTTON' | 'AUTO'): Promise<'PLACED' | 'DUPLICATE' | 'BLOCKED' | 'REJECTED' | 'UNCERTAIN'>
```

- [ ] **Step 1: Write failing tests**

```ts
expect(checkLimits(S, { ...F, price: 415 })).toEqual({ ok: true, qty: 48 });
expect(checkLimits(S, { ...F, price: 20001 })).toEqual({ ok: false, reason: 'PRICE_TOO_HIGH' });
expect(checkLimits(S, { ...F, used: 490000 })).toEqual({ ok: false, reason: 'MAX_TOTAL' });
expect(checkLimits(S, { ...F, freeCash: null })).toEqual({ ok: false, reason: 'CASH_UNKNOWN' });
```

  Also: double tap places one order; a restart after saving but before the answer never sends again; an unclear answer looks up the tag and does not resend; a tap by someone else is refused; Confirm expires after 2 minutes; Buy now stops at 15:00; an evening approval buys only if the morning check says BUY; a setting changed overnight is used at 09:16; unreadable settings mean no buy; BE stocks are refused; a part-filled order keeps the shares bought; every mode is refused while `SWING_PLAN_LIVE_ALLOWED=false`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement spec sections 16.1 to 16.3. Follow the order-safety steps in `SignalExecutorService.place` without calling it. Send a delivery LIMIT buy at up to 0.5% above the live price and cancel the rest after 2 minutes.
- [ ] **Step 4:** Compare "highest traded value first" with random choice at 3 buys a day in the replay script. Report it to the owner before Automatic is offered.
- [ ] **Step 5:** Run `npx jest swing-plan exit-authority`. Expected: PASS. Commit `feat(swing-plan): settings, Buy button and automatic buying (locked)`.

---

### Task 7: Stop and selling (stays locked)

**Files:**
- Create: `swing-plan/live/{swing-stop.service.ts,swing-live-check.service.ts,swing-held.port.ts}`
- Modify: `auto-execution/services/per-user-broker-session.factory.ts` (add `createGtt`, `cancelGtt`, `getGtt` over the SDK's `createRule`, `cancelRule`, `ruleDetails`)
- Modify: `trade-sentinel/services/roster.service.ts`, `desk-manager/services/desk-state.service.ts`, `reentry-watch/reentry-watch.service.ts`, `silo-square-off.adapter.ts`
- Test: one spec per new file, plus the changed files' specs

**Interfaces:**
- Consumes: Task 6's orders table and settings.
- Produces: `SWING_HELD` port with `isHeld(userId: string, token: string): Promise<boolean>`, and `SwingStopService.ensureStop(tradeId: string): Promise<'ACTIVE' | 'MISSING'>`

- [ ] **Step 1: Write failing tests:** a buy of 48 at 415.40 sets a stop for 48 at 332.30 (rounded down to the 0.05 tick); a refused stop sends an urgent message, retries and blocks new buys; a missing stop is found at 09:05; selling never exceeds the plan's own share count; if the owner sells by hand, the trade closes and the stop is cancelled; day 120 sells at 15:15 and puts the stop back if unfilled by 15:25; a price below the stop with shares still held offers Sell now; the sentinel, desk manager and re-entry watch all ignore a swing share; the kill switch stops buys and sells only swing shares.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement spec sections 16.4 and 16.5. Remember that Angel One's library does not throw on failure: an empty answer means "unknown", not "refused".
- [ ] **Step 4:** Run the full API test suite. Expected: no new failures against `origin/main`. Commit `feat(swing-plan): stop, day-120 sale and protection (locked)`.
- [ ] **Step 5:** Get an independent code review of Tasks 6 and 7. Then **ask before pushing**, with the lock still on.

---

### Task 8: Turn on real trading (with the owner, last)

- [ ] **Step 1:** Check DDPI with the owner (spec 16.7).
- [ ] **Step 2:** One-share test with the owner present: buy, set the stop, cancel it, sell. The owner approves each order.
- [ ] **Step 3:** After 10 good paper days, the owner chooses **Button** on the page.
- [ ] **Step 4:** After 10 correct real buys and one completed sale, the owner may choose **Automatic**.
