# Supreme trader + trading agents, and the fix track — design

Date: 2026-11-30 · Status: DRAFT for owner review · Code base: prod main 2bfaf1ed
Evidence files (read-only research, 2026-11-30): `m0-root-causes.md` (8 problems, file:line) and `m1-code-map.md` (architecture map), kept with the SDD workspace of this plan.

## 1. Intent (owner's words, condensed)

"The agent should act as a trader, not an agent, with all the skills." The Supreme agent is the head trader: it watches the
whole application, and when a trade is taken it **dispatches a trading agent** that carries every trading skill plus the
knowledge of every problem we have already solved. That agent **manages the trade completely**: stop-loss and target that move
with the market, adding lots when the profit:risk allows, booking, and **re-entering when the same setup comes back** (LUPIN
ranged 40–44 three to four times today; 425 qty × 4 pts ≈ ₹1.7k a turn). It keeps in sync with the Supreme. When news arrives,
the Supreme dispatches a news agent, which reports back; the Supreme routes the result to ingestion and to the trading agents it
touches. "A distributed architecture — simple."

Owner also asked: **plan the fixes of the current problems too**, because they cost money now.

### Why now (evidence, 2026-11-30)
- NIFTY trended 25,750 → 26,150 (close). The re-entry watcher raised "re-enter same direction" 25 times between 11:42 and 15:00;
  the AI entry judge vetoed every one. At 12:04 it said "wait for a 15m close above 25,909 that holds a retest"; that came true
  12:45–13:15; at 13:00 it moved the goalpost to 26,000. It has no memory of its own condition.
- Since 2026-11-23 the re-entry watcher has opened **0 trades** (739 signals, judge said ENTER 0 times) and nobody noticed.
  Before the judge: 34 paper re-entries, +₹41,790.
- November, 256 positions: actual −₹69,810. 22 positions showed +₹2,000 and still closed red. Profit management, not direction,
  is where the money leaks.
- LUPIN / MAZDOCK were never watched for re-entry (stocks are outside the re-entry universe), and an exited contract stops
  being recorded as soon as its position closes.

## 2. Goals, non-goals, anti-goals

**Goals**
1. One owner of every trade's life: a trading agent with a **stored plan** it reads and updates on every look.
2. The plan covers entry, SL, target, trail, add, book, re-entry and stand-aside, decided by profit:risk on 15m structure.
3. The Supreme dispatches agents, receives their reports, and keeps the master view; agents never act on stale or private state.
4. Every decision **and every block / stand-aside** is recorded and graded nightly against what the market did next.
5. The fix track (M0) removes today's known money leaks before the new agents depend on the same plumbing.

**Non-goals (this design)**
- Brand-new trade ideas from the trading agent. New ideas stay with today's entry path (desk manager / signal trader) until the
  trading agent has a graded record. The agent manages trades and their re-entries.
- A new LLM provider or new containers. The AI-agent containers stay a stateless transport.
- Changing the hard limits' values (₹ per trade, day loss) — only where they are enforced.

**Anti-goals (failure even if it "works")**
- An agent that is safe because it never trades. Zero entries for a whole session with signals present is an alarm, not success.
- Two deciders on one trade (the plan owner and a legacy path both moving the SL or both exiting).
- A plan or "wait for X" that lives only in memory and vanishes on deploy (push = deploy, ~4 min).
- Any decision on 1m (or 3m) bars. 15m is the smallest unit.
- Exits starved by plan looks on the 1 vCPU VPS.

## 3. Constraints (binding)
- Hard limits are code the AI cannot override (CLAUDE.md §9): kill switch, max daily loss, max position size, per-trade risk.
- New strategies start in paper. Live needs the graded record + owner's OK.
- Credentials encrypted, never logged. Never print secrets.
- Push to main = prod deploy; never push with an open-position decision pending; market-hours deploys need FORCE + owner OK.
- 15m minimum for every decision, measure and test (owner rule, repeated). The current 3m timeframe in the sentinel and entry
  judge (`multi-timeframe.ts`) violates it and is removed.
- One VPS (1 vCPU, ~2 GB), one Vertex project; global AI limiter 16 with a trading reserve.
- Broker holds **one net position per contract**; SmartAPI SDK never rejects (errors resolve to `{}`) — every order and cancel is
  confirmed from the order book.

## 4. Approaches considered
| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | **Supreme + one trading agent per trade, with a stored plan** (owner's architecture) | Biggest build; removes the seams where today failed | **Chosen by the owner** |
| B | Keep sentinel / entry judge / re-entry / desk separate; add a shared plan and new actions | Less rewrite; the seams between four deciders stay | Rejected — the seams lost today's money |
| C | Fixed formulas, AI only reviews | Earlier spikes found no rule edge; not what the owner asked | Rejected |

## 5. Milestone 0 — the fix track (ships first, each fix independently)

Every fix has a proven cause (file:line in `m0-root-causes.md`), a failing spec first, and its own deploy after market close.

| # | Problem | Proven cause | Fix | Owner OK needed? |
|---|---|---|---|---|
| F1 | Exited contract stops recording (LUPIN blind after exit) | Hub keeps a contract only while its tracker is OPEN (`market-hub.service.ts:385-419`, `hub-engine.ts:336`); polled quotes build bars only for pinned lines (`hub-engine.ts:421`) | Watch today's exits under a `recent-exit` owner (contract P2, underlying pinned P1) until venue close, capped to the last N exits; polled refs of that owner build bars | No |
| F2 | "NIFTY froze 15:15–15:29" | **Not our feed**: NSE closing auction since 2026-08-03; F&O-stock and index prints stop at 15:15, F&O trades to 15:40; 26,150.55 is the real close | Mark/drop index and F&O-stock bars 15:15–15:29 from N15/ATR/trend math; read index underlyings from the near future after 15:15; move NFO/BFO close to 15:40 (`market-sessions.ts:51`) after checking the circular | No (close-time change gets its own review) |
| F3 | Owner's resting order blocks hard-loss exits (12 skips on GOLDM, −₹2,880) | Cancel-then-exit exists but is switched off for every non-owner exit under `TRADE_AGENT_AUTHORITY=live` (`sentinel-exit-executor.service.ts:317-320`, 2026-11-27) | Re-enable cancel for **hard-risk exits only** (HARD_LOSS / HARD_LOSS_FAST / money-based SUPREME_EXIT), exit-side orders on the same contract only, cancel confirmed from the order book, owner told after; collapse blocked-exit alerts to 1 per tracker per 10 min | **Yes** (reverses an 11-27 decision) |
| F4 | risk_manager blocks are text-only; paper counted against live | No structured limit fields; duplicate check (`risk-manager.service.ts:408-433`) counts open paper trades; paper-cash check (`:124`) runs on live orders because `paperTrading=true` | Store `limitName/limitValue/exposureUsed` on the decision; one owner alert per session after >2 blocks; exclude paper from live checks; record (not change) the futures ₹2L cap block | No (closes the 5 top fix_tickets) |
| F5 | "Trade closed" duplicated | One process edits one message once per alarm row (`escalation-runner` `closeGone` :164, :243-251) | One edit per tracker per sweep | No |
| F6 | NO_BARS GOLDM / NO_CHAIN CRUDEOILM | inputs-health checks the wrong future month and the mini's own chain | Resolve futures the way the hub does; map minis to the parent's chain | No |
| F7 | Re-entry opened 0 trades since 11-23 | Rules fire after ≥1–2 N15 and keep re-firing as the move grows; judge prompt calls >1.5 N15 "chasing" (`entry-judge.ts:24`) and keeps no memory | **Replaced in M1** by plan re-entry rules. In M0 only: a result alarm "signals > 10 and entries = 0 in a session" + nightly grade of every judge veto | No |
| F8 | Floor / ladder trail the premium (expiry-eve decay fires them) | `floor.ts:6-22` fed premium by `cycle-floor.ts:44-62`; underlying confirm uses the 1m noise unit (`sentinel-cycle.service.ts:1808`) | M0: confirm on the **underlying's N15** (input swap + `FLOOR_NOISE_CONFIRM_N`), same for the ladder, replayed on November first. Full 15m-structure trail moves to the trading agent (M1) | Replay result shown before deploy |
| F9 | 3m timeframe in sentinel / entry judge | `multi-timeframe.ts` builds 3m from 1m | Remove 3m from packets and prompts; 15m is the smallest frame | No |
| F10 | Silent zeros (re-entry dead 6 sessions, unnoticed) | Nothing watches outcomes | Switch the ops manager to `observe`; add outcome contracts: entries vs signals, gate-block counts, flat-feed in continuous session | No (ops flag flip after a close) |

Order: F3 (needs OK) and F4 first (money), then F1, F2, F8, F9, F5, F6, F7-alarm, F10.

## 6. Milestone 1 — Supreme and the trading agent

### 6.1 Who is who
- **Supreme** = the existing **desk manager**, extended. It already runs live every 3–10 min, has the code guard and the OPEN path.
  New: a `plans` block in its packet, the action `DISPATCH_PLAN` (create a plan for a trade or a setup and assign a trading
  agent), report intake from agents, and memory that keeps WATCH notes and reasons (not only the last 30 statuses).
- **Trading agent** = the existing **sentinel cycle** as its body (sensors, tripwires, alarms, per-tracker wake, executor,
  escalation), made plan-aware. One agent instance per plan, not per process. Its looks read the plan, decide, and write the
  plan back.
- **Entry judge and re-entry watcher are folded in.** Their packet builders and OI/room readings are kept; their stateless
  yes/no is replaced by the plan's WATCHING state with machine-checkable conditions.
- **News agent** = the news engine (M2), **ops agent** = the ops manager (M2); both report into the same event stream.

### 6.2 Shared state (new tables, expand-only migration)
- `trade_plans` — one row per setup: underlying, direction, status
  (`WATCHING | ENTRY_PENDING | IN_TRADE | STOOD_ASIDE | DONE | CANCELLED`), owner agent, plan JSON (entry trigger, SL rule,
  target ladder, add rule, book rule, re-entry rule, stand-aside condition, expiry), current SL, current targets, lots open,
  lots max, re-entries used, `version` (optimistic lock), `next_look_at`.
- `trade_plan_legs` — every ENTRY / ADD / BOOK / EXIT / REENTRY fill with its order, tracker, lots, price, decider.
- `trade_plan_events` — append-only history and the sync channel: `PLAN_SET`, `SL_MOVED`, `TARGET_MOVED`, `WAIT_FOR`
  (machine-readable condition on closed 15m bars), `STAND_ASIDE`, `REPORT`, `INSTRUCTION`, `ACK`, each stamped with the 15m bar it
  read.
- `agent_instances` — agent kind, subject (plan / thread / incident), status, heartbeat, last error: restart recovery and the
  "silent agent" alarm.

**Sync rule:** the plan row is the only source of truth for SL, targets, adds and re-entries. Supreme writes `INSTRUCTION`
events; the agent writes `REPORT` events and plan updates; both use the `version` lock. Nothing that matters lives only in a
process.

### 6.3 What the trading agent decides (each with a stated profit:risk)
`HOLD`, `MOVE_SL`, `MOVE_TARGET`, `ADD`, `BOOK` (whole position; partial only when lots > 1), `EXIT`, `RE_ENTER`,
`WAIT_FOR <condition>`, `STAND_ASIDE <until>`.
- SL / target / trail are set on the **underlying's 15m structure** (swing lows/highs, range edges, N15 units), never on premium
  alone.
- `WAIT_FOR` conditions are stored and **evaluated by code** on each closed 15m bar. When the condition is met the agent acts
  on its own earlier word; it does not re-argue the setup. A new look may cancel a WAIT_FOR only by writing a reason.
- Two setup types to start: **range** (≥2 touches each edge on 15m; buy near support, target near resistance, SL outside the
  range) and **trend pullback** (enter when a pullback holds a level; trail under each new 15m swing low). A range break ends
  range trades and opens the trend watch.

### 6.4 Hard limits — one code gate for every order source
All entries, adds and re-entries go through **one** gate called by `SignalExecutorService.place()` (today the caps are copied
per caller). The gate enforces:
- per-trade ₹ risk (₹2,000 per order as today) and the day loss stop (desk guard ₹8,000, 3 losers in a row);
- **ADD only when the SL on the existing lots is at or above entry** (the combined worst case never exceeds the first lot's
  original risk) and lots ≤ the plan's max lots;
- re-entries per plan and per day (today: 4 per trade, 6 per day, stop after 3 losers);
- no new entries, re-entries or adds in the last 30 minutes of the venue session (today's rule, unchanged), and none in
  F&O stocks after 15:10 (closing auction); kill switch and `LIVE_TRADING_ENABLED` unchanged.
The agent may ask; only the gate says yes.

### 6.5 Adding lots on one broker net position
The broker averages fills into one position. The plan therefore tracks legs itself (`trade_plan_legs`), the tracker keeps the
broker's average, and the executor's hand-off must **not** overwrite the plan's SL / thesis on an ADD fill. Exits always close
the whole net quantity unless the agent asked for a BOOK of N lots. This is the riskiest piece; it ships behind its own flag
(`TRADE_PLAN_ADD`) after the rest of M1 runs clean.

### 6.6 One decider per trade
A per-plan switch says who may act: once a plan owns a tracker, the legacy writers (desk EXIT/TIGHTEN, re-entry watch,
target-watch, entry engine) are read-only on it. Exit authority's hard-loss backstop and the kill switch stay above everyone.

### 6.7 Capacity
Exit looks keep a reserved lane in the AI limiter; WATCHING plans are looked at on 15m bar closes (not every 2 min) and only
when a WAIT_FOR is near or a bar closes at a level. Max live plans per user is a setting (start 8).

### 6.8 Restart recovery
On boot a recovery pass re-arms every non-terminal plan from the DB (next look, WAIT_FOR conditions, triggers). A plan with no
look for 2× its cadence raises the silent-agent alarm.

## 7. Milestone 2 — news and ops agents report to the Supreme
- News engine in `shadow` (already deployed, off): a high-probability view on an underlying with a plan writes a `REPORT` event
  to that plan; the Supreme sees it in its packet. Money use stays behind the news engine's own promotion rules.
- Ops manager in `observe` → `on`: a read port gives the Supreme open TRADING-severity incidents (stale feed, missing chain).

## 8. Grading and rollout
- **Every decision and every block is a graded row.** Nightly: what each WAIT, STAND_ASIDE, veto and gate-block would have
  made or lost (15m bars, net of charges). A gate whose blocks cost more than they save over 10 sessions is flagged to the owner.
- **Result alarms (same day, Telegram):** signals present and 0 entries in a session; a gate blocked > N times; a plan silent
  > 2 looks; flat feed in continuous session.
- **Rollout:** (1) replay the plan rules on November's 15m history — read-only, results in hours; (2) paper alongside the
  owner's trades, one Telegram per decision so he can take it by hand — a few sessions; (3) live per setup type with the
  owner's OK; adds last.

## 9. Owner decisions (APPROVED by the owner 2026-11-30, together with this spec)
1. **F3: yes** — a hard-risk exit (HARD_LOSS / HARD_LOSS_FAST / money-based SUPREME_EXIT) cancels the owner's resting
   exit-side order on the same contract, confirmed from the order book; the owner is told after.
2. **Max lots per plan when adding: 2.**
3. **Paper before live: 5 sessions or 20 graded decisions, whichever is later.**

## 9a. Decisions after the builder check (designer's calls — owner may overrule)
1. **Owner's manual trades are included.** Every open tracker gets a plan, app-opened or the owner's. The owner always wins:
   an owner order or fill on the plan's contract is adopted as a leg (quantity follows the broker); an owner-initiated exit ends
   the position and the plan moves to re-entry WATCHING; while the owner has a resting order on the contract the agent does not
   MOVE_SL/ADD on it (hard-risk exits keep F3's rule).
2. **Plans are created by code, refined by the Supreme.** On every tracker open, `handOff()` creates a default plan from the
   existing thesis/brief (SL, targets as today), so no trade is ever without an owner. `DISPATCH_PLAN` is for setups without a
   position (WATCHING re-entries, ranges) and for the Supreme's refinements.
3. **Paper stage = shadow on live trades + paper re-entries.** On live trades the plan agent runs in shadow: legacy writers keep
   acting, the plan's decisions are recorded and graded against what the legacy path did. Re-entries and adds open PAPER legs in
   the plan's own ledger. A Telegram suggestion the owner takes by hand binds to the plan by rule 1.
4. **Legacy exit alarms (floor/GREEN_TO_RED, ladder, trigger-watch, giveback) stay active through paper.** At go-live they are
   muted only on plan-owned trades, only for setup types whose replay + paper grade beat them, and with the owner's OK. The
   hard-loss backstop and kill switch are never muted. F8 still ships in M0: it protects every trade until then.
5. **Stock options join in M1**: any F&O stock the owner or app traded that session, plus setups the Supreme dispatches. Risk
   is SL distance × qty; if one lot's risk on the plan's SL exceeds the ₹ per-trade cap the agent stands aside (no lot shrink).
6. **The entry judge stays for new-idea sources** (entry engine, signal trader). It is removed only from re-entry, which the plan
   owns. 3m is removed from its packet too (F9).
7. **Last-30-minutes rule unchanged** (see §6.4); no profit exception.
8. **F8 pass rule:** on the November replay, ≥30 floor/ladder trips, the underlying-N15 confirm must save ≥ ₹0 net (exits avoided
   that recovered minus extra losses held, charges included). Otherwise F8 is reported NO-GO and not deployed.

## 10. Left to the builder
Table and column names beyond §6.2, prompt wording, the exact replay harness, the slot cap N for recent exits, and the order
of M1 tasks — within the constraints above.
