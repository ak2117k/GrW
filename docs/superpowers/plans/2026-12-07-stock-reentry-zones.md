# Stock re-entry by zones (paper) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An exited stock option position makes the re-entry watch watch that stock for the rest of the day, signalling a PAPER re-entry only on the owner's zone setups.

**Architecture:** The pure zone-plan rules (`findSetup`) come from feature/zone-plan unchanged. ZoneWatchService exposes its per-stock market (15m bars, zones, OI, volume) to the re-entry watch. `decideReentry` gains an optional `stock` input: the same gates (day, session, caps, cooldown, open position, last minutes), then the zone setups instead of the N15 move. Stock watches can never go live.

**Tech Stack:** NestJS, TypeScript, Jest, Prisma.

**Spec:** `docs/superpowers/specs/2026-12-07-stock-reentry-zones-design.md`

## Global Constraints
- Paper only for stocks: `isLiveSource` false whenever the underlying is not in REENTRY_UNIVERSE.
- Closed 15m bars only; ROOM_X 1.5; BOUNCE confirm within 3 bars; BREAK = 2 closes + volume (zone-plan.ts as on feature/zone-plan 907e60b4).
- OI older than 30 min = unknown (null), never a block.
- Only REAL exits get a stock watch; paper exits on stocks stay `SKIP not-in-universe`.
- Index / MCX behaviour byte-identical (existing reentry specs pass unchanged).
- Broker reads only through ZoneWatchService's existing load path (history budget, background).

## Review Focus
1. A stock with no zones yet (thin history): a recorded WAIT `stock-no-zones`, never an error or SKIP.
2. Both a bull and a bear setup on the same closed bar: the original direction (SAME) wins.
3. A setup formed BEFORE the exit (or the last re-entry's exit): never signals (afterTs).
4. REENTRY_WATCH=live with a stock REAL exit: still paper (live path never entered).
5. A paper (non-REAL) stock exit: unchanged SKIP not-in-universe.

---

### Task 1: Bring the pure zone rules to main
**Files:** Create `apps/api/src/modules/zone-plan/zone-plan.ts`, `apps/api/src/modules/zone-plan/zone-plan.spec.ts` (checked out from feature/zone-plan).
- [ ] `git checkout feature/zone-plan -- apps/api/src/modules/zone-plan/zone-plan.ts apps/api/src/modules/zone-plan/zone-plan.spec.ts`
- [ ] Run `npx jest src/modules/zone-plan` → PASS
- [ ] Commit `feat(zone-plan): the owner's zone setup rules (pure) on main`

### Task 2: ZoneWatchService.marketFor
**Files:** Modify `trade-sentinel/zones/zone-watch.service.ts`; Test `zone-watch.service.spec.ts`.
**Interfaces — Produces:**
`marketFor(u: string, ex: 'NSE' | 'MCX', userId: string, price: number, now: Date): Promise<StockMarket | null>` where
`StockMarket = { bars: ZoneBar[]; zones: Zone[]; oiChange(z: Zone, defenderBull: boolean): number | null; volumeX(ts: number): number | null; oiAt: Date | null }`.
Uses the cached market when younger than REFRESH_MS, else awaits `load` and caches it (same map `check` uses). OI change is null when `oiAt` is older than 30 min or `oiBefore` is empty.
- [ ] Tests: `marketFor returns the cached market without a second load`; `marketFor loads when absent and caches it for check()`; `oiChange is null when the OI is older than 30 minutes`.
- [ ] Implement; run zones specs → PASS; commit.

### Task 3: decideReentry stock branch
**Files:** Modify `reentry-watch/domain/reentry-rules.ts`; Test `reentry-rules.spec.ts`.
**Interfaces — Produces:** `ReentryFacts.stock?: { setups: { bull: Setup | null; bear: Setup | null } | null }` (null setups = no zones).
With `stock` present: the not-in-universe check is skipped; all later gates as today; then:
`setups === null` → WAIT `stock-no-zones`; setup in the original direction → SIGNAL `signal-stock-<bounce|break>-same`, direction SAME; else setup the other way → SIGNAL `signal-stock-<…>-opposite`, direction OPPOSITE; else WAIT `stock-no-setup`. Reasons carry `setup.why`, the zone band, stop band and the zone ahead.
- [ ] Tests: SAME bounce signals; OPPOSITE break signals; both → SAME wins; no zones → WAIT stock-no-zones; cooldown still applies; index facts without `stock` unchanged (existing spec).
- [ ] Implement; run `npx jest src/modules/reentry-watch/domain` → PASS; commit.

### Task 4: Re-entry watch wiring
**Files:** Modify `reentry-watch/reentry-watch.service.ts` (+ `alertText` in reentry-rules.ts); Test `reentry-watch.service.spec.ts`.
**Interfaces — Consumes:** `marketFor` (Task 2), `findSetup` (Task 1), `stock` facts (Task 3). Inject `@Optional() ZoneWatchService`.
- In `run`, a REAL exit whose underlying is not in REENTRY_UNIVERSE and not an MCX name gets a stock context: session/minutes from the clock on 'NSE', `marketFor(u,'NSE',ownerUserId,lastClose,now)`, `open` from `openOnUnderlying`, ref = `underlyingAt(bars, exitAt)`, price = last closed bar's close.
- `findSetup` for bull and bear on the market's closed bars, `afterTs` = max(exit, last re-entry exit).
- `isLiveSource` adds `REENTRY_UNIVERSE.includes(underlying)` (already) — keep; stock contexts skip the OPPOSITE OI read.
- Paper open via existing `openPaper`; alert says `zone <band> <bounce|break>, stop <band>, target <band>` for stock verdicts.
- [ ] Tests: SYRMA-shaped REAL exit → decision row written with a stock category (not SKIP); a paper stock exit → SKIP not-in-universe; REENTRY_WATCH=live + stock SIGNAL → paper open, live path not called; no ZoneWatchService → WAIT stock-no-zones.
- [ ] Implement; run reentry-watch + trade-sentinel/zones specs → PASS; commit.
