# News engine — AI decides by probability, money follows only proven kinds of news (design)

Date: 2026-11-29 · Owner decisions: "make the agent choose the right decision based on the probability … we have the data … we can run it always" and "the news section now has the AI, we can take use of that".

## Why

Traced on 2026-11-29 with the SBI Research "near-certain 50 bps RBI hike in December" story: the app ingests and
AI-reads news quickly, but (a) nothing cross-checks a story against other sources (97 % of clusters are single-source;
one IANS wire became a market-wide brief headline), (b) the story is not tied to the RBI MPC (4 Dec 10:00, already in
`market_events`) and its view expires after 1–6 h, (c) the call never sees price/OI/VIX, (d) related stories
(22 Oct, 26 Oct, 26–27 Nov, 29 Nov RBI-hike theme) are never linked, (e) the live supreme desk packet has no news at
all, and (f) the graded record is a coin flip — 52 % on 268 decisive NEWS_IMPACT calls, BEAR calls 35 %.

The owner wants the AI to make the call from all the data we have and say how likely it is, and the app to act on
that likelihood. The guard that makes this safe: a probability only moves money once the record shows that
probabilities of that kind come true at the stated rate.

## Goals

1. **One news view per story thread**, kept up to date, not three disconnected conclusions (read / impact / brief).
2. **Corroboration:** each view says how many independent trusted sources carry the claim and how reliable each
   source has been.
3. **Event link and horizon:** a view that is about a scheduled event (RBI MPC, Fed, CPI, results, expiry) is tied to
   that `market_events` row and holds until the event (+ a set settle time), instead of expiring in hours.
4. **Market check at call time:** price, OI and VIX reaction since publish are inputs, so "already priced in" is
   measured, not guessed.
5. **History:** for each new view, the app retrieves how similar past views (same kind, same underlying, same event
   type) moved the market, and gives that to the model.
6. **Probability:** the agent outputs, per affected underlying: direction, probability (0–1), move size band,
   horizon end (time), and the reasons — not a fixed BULL/BEAR label.
7. **Grading and calibration:** every view is graded at its own horizon end (never before the event), and per kind of
   news the app tracks calibration (when it says ~70 %, how often it is right) and the profit a trade on it would
   have made.
8. **Promotion by evidence:** a kind of news moves from *context* → *paper trades* → *live trades* only when its
   graded record clears an owner-set bar; it drops back automatically when the record slips.
9. **Use from day one, without new money risk:** the supreme desk packet gets a `news` block (open views with
   probability, event time, corroboration) and an event-risk note (e.g. "RBI MPC in 5 days — banks/NBFCs exposed");
   the sentinel gets the same for the instruments it watches.

## Non-goals

- No new paid data vendor. Use the existing 23 RSS/NSE sources, `news_ai_reads`, `news_briefs`, `market_events`,
  candles, OI and VIX we already store.
- No change to exit authority, risk limits or lot sizing (owner: "loss is a loss, do not shrink lots" — the event-risk
  use is fewer/skipped entries, not smaller lots).
- No live news-triggered trade until a kind is promoted (§Promotion).

## Anti-goals

- A confident-sounding probability that is not calibrated driving real orders.
- Grading a view before its event (the current DAYS-horizon calls graded on 1 Dec for a 4 Dec event).
- Treating many copies of one wire story as many sources.
- Burning the AI budget on low-importance noise (NSE announcements are ~45 % of articles).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | News only as a risk input (event caution) | Safe, but the owner wants the AI to decide by probability |
| B | News triggers trades now | Unproven: 52 % hit rate, BEAR 35 % |
| **C (chosen, refined by owner)** | AI decides with probability on every story thread from day one; the probability is used as context + event risk immediately; trades follow per kind of news only after its probabilities are proven calibrated and profitable, paper first | Uses the AI on all our data continuously, and lets the record — not the model's confidence — decide how much money follows |

Build on the AI news section (owner): `news_ai_reads` (per-article AI read since 2026-11-23, ~400/day, direction,
strength, importance, affected) and `news_briefs` are the base layer; the new engine sits on top as the *thread view*
and does not replace them.

## Design

### 1. Story threads
A thread groups stories about the same claim over days/weeks (e.g. "RBI hike in December"), wider than today's 6-hour
cluster: match by AI-extracted *claim key* (subject + event + direction, e.g. `RBI|DEC-MPC|HIKE`) plus embedding/title
similarity, window up to the linked event or 21 days. Each thread keeps its stories, sources and every view revision.

### 2. Sources and corroboration
- A source registry: each outlet with a type (wire, newspaper, broker research, regulator/exchange, aggregator) and a
  learned reliability score from graded history (self-review already computes per-source hit rates — read them back).
- Independence: copies of the same wire (IANS/PTI/Reuters reprints) count once; detected by wire credit and text
  similarity.
- A thread's corroboration = number of independent sources + weighted reliability; official sources (RBI, NSE, SEBI,
  company filings) count as confirmation.

### 3. Event link
The thread view names the `market_events` row it is about (or none). Horizon end = event time + settle window (by
event type, e.g. MPC +1 trading day), else the model's stated horizon capped by kind.

### 4. The thread agent (AI)
Runs whenever a thread gets a new story, its corroboration changes, or the market moves materially, and once before
each session for every open thread. Input packet:
- the thread's stories (AI reads + takeaways), sources with independence/reliability;
- linked event and time to it;
- market check since first story: price change in ATR, 15 m trend, option OI change at nearby strikes, VIX (15 m is the
  smallest unit — no 1 m decisions);
- history: the N most similar past threads (same kind / underlying / event type) and what the market did by their
  horizon end, with their calibration;
- the current calibration table for this kind.
Output (validated schema): per affected underlying — direction, probability, move band, horizon end, priced-in
estimate, and short reasons; plus thread-level importance. Model routing: existing AI gateway, background group;
budget-capped like other jobs.

### 5. Grading and calibration
At each view's horizon end: realised move vs. the view (direction hit, move vs band, priced-in check). Per kind of news
(e.g. `rates/RBI`, `results`, `global-cues`, `commodity-supply`, `flows/FPI`, `regulatory`) keep: n graded, Brier
score, calibration buckets (50–60 %, 60–70 %, …), and the P&L of a standard paper trade per view.

### 6. Promotion
Per kind: `context` (default) → `paper` → `live`.
- `paper` → news views of that kind may open paper trades through the entry engine path (existing paper machinery).
- `live` only when: ≥ owner-set n graded views (proposed 30), calibration error within a set bound (proposed
  ±10 pts per bucket with ≥ 5 views), positive paper P&L after costs, and the owner's OK on the promotion message.
- Automatic demotion to `paper` when the rolling record breaks the bar.

### 7. Use
- **Supreme desk packet:** new `news` block — open thread views for packet underlyings (probability, horizon end, event,
  corroboration, kind status) and an `eventRisk` line per underlying with time to event. Prompt rule: within the
  event-risk window (default 1 trading day before a high-importance event for affected underlyings), prefer no new
  OPEN unless the setup is independent of the event; never use news alone to OPEN while the kind is `context`.
- **Sentinel / trade agents:** the same view for their instrument; a high-probability, corroborated, promoted-kind view
  against an open position is a reason to look now (rejudge trigger), not an automatic exit.
- **News section UI:** shows the thread, sources, corroboration, event countdown, the current probability and its
  kind's track record.

## Decisions after the builder check (controller's calls unless marked owner)

- **Order path (controller):** the supreme desk manager stays the only entry decider. A news thread view becomes a
  proposal source ("news leads") in the desk packet with its own quota. For a kind in `paper`, the desk's decision on a
  news lead is recorded as a paper trade (tagged `source=news`, its own ledger — never mixed with the entry engine's
  paper scoring); for a kind in `live`, the desk may OPEN on it through the existing live path and code guard. No live
  mode is added to the entry engine.
- **Standard graded trade (controller):** the instrument the desk would actually trade for that underlying (1 lot,
  ATM option of the near expiry, or the MCX mini where one exists), entry at the next closed 15 m bar after the view,
  exit at the horizon end or earlier by the existing exit rules (₹2k loss exit, AI exits), with real costs. Separately
  every view also gets a direction/move grade on the underlying itself, which is what calibration uses.
- **Backfill (controller):** rebuild threads from `news_impacts` (since 2026-10-24) and `news_ai_reads` (since
  2026-11-23) for the *history* input only, with a no-outcome-knowledge rule in the prompt; backfilled grades never
  count toward promotion. Promotion counts only views made live by the engine.
- **context → paper (controller):** automatic per kind once it has ≥ 10 graded live-made views with a Brier score
  better than a coin flip; owner is told on Telegram. paper → live needs the owner's OK (as above).
- **Affected underlyings (controller):** probability and grading only on tradeable F&O / MCX underlyings. Sectors map
  to their tradeable index where one exists (banks → BANKNIFTY, financials → FINNIFTY); otherwise kept as context, not
  graded.
- **Threading (controller):** no embeddings for now — AI claim key + title/text similarity (Postgres trigram); revisit
  only if threading quality is measured as poor.
- **Event-risk rule (OWNER 2026-11-29: "watch the news rule to having backtest"):** ships in **shadow** — the desk
  packet shows the event-risk line as context only and the rule does not block any OPEN. Every OPEN the rule *would*
  have blocked is recorded with what it went on to make. Before it may act, it is **backtested**: over all past
  high-importance events in `market_events` / known calendar dates (RBI MPC, Fed, CPI, budget, results of F&O names)
  with stored candles, compare trades/entries inside the rule's window vs outside (the app's own past decisions where
  available — signal_decisions, desk_manager_runs, paper trades — plus a mechanical baseline). The owner switches it to
  acting only when the backtest and the shadow record both show that skipping helped.

## Left to the builder
Claim-key extraction prompt, similarity method and thresholds, the exact kinds taxonomy, the settle windows per event
type, schema/table shapes, budgets, UI layout, and how existing `news_impacts` / entry-engine news inputs migrate onto
thread views (keep them running until the thread view is graded better).
