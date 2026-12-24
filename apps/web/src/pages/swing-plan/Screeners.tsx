import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import {
  addScreener, askAi, type ExitRule, getMatches, getScreener, getScreeners, linkChartink, makeReport, refreshScreeners, type ScreenerDetail, type ScreenerOverview,
  type ScreenerPick, type ScreenerReport, type ScreenerResult, type ScreenerStatus, type ScreenerTrade, startScreener, stopScreener, unlinkChartink,
} from '../../services/screeners';
import { colour, day, name, reason, rupees, signed, Table } from './swingPlanParts';

const box = 'rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-4 text-sm';
const muted = 'text-[var(--color-text-muted)]';
const field = 'rounded border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] px-2 py-1';
const main = 'rounded bg-[var(--color-accent-blue)] px-3 py-1.5 text-sm text-white disabled:opacity-50';
const plain = 'rounded bg-[var(--color-bg-tertiary)] px-3 py-1.5 text-sm disabled:opacity-50';

const PICKS: Record<ScreenerPick['result'], string> = {
  BUY: 'Bought', ALREADY_HOLDING: 'Already holding', SOLD_TODAY: 'Sold today, not bought again', FULL: 'Skipped: 20 trades are open',
  KILL_SWITCH: 'Skipped: kill switch is on', NO_SELLERS: 'Skipped: locked at the upper limit', NO_PRICE: 'Skipped: no usable price',
};
const STATUS: Record<ScreenerStatus, string> = { OFF: 'Not started', RUNNING: 'Running on paper', RULES_CHANGED: 'Stopped buying: its rules on Chartink changed' };
const WHY = { STOP: 'stop', TARGET: 'target', TIME: 'time up', KILL_SWITCH: 'kill switch' };

const pct = (x: number) => `${+(x * 100).toFixed(1)}%`;
export function exitText(r: ExitRule): string {
  return [
    `Stop ${pct(r.stop)}`, r.target === null ? 'no target' : `target ${pct(r.target)}`, r.lock && `at +${pct(r.lock.at)} stop moves to +${pct(r.lock.to)}`,
    r.trail && `from +${pct(r.trail.from)} trails ${pct(r.trail.by)}`, r.buyBack && `buys back at +${pct(r.buyBack.at)}`, `${r.maxDays} days`,
  ].filter(Boolean).join(', ');
}
const same = (a: ExitRule, b: ExitRule) => exitText(a) === exitText(b) && a.buyBack?.stop === b.buyBack?.stop;
const money = (x: number) => <span className={colour(x)}>{signed(x)}</span>;

function tradeStatus(t: ScreenerTrade) {
  if (t.state === 'HOLDING') return `Stop ${rupees(t.stop ?? 0, 2)}${t.target ? `, target ${rupees(t.target, 2)}` : ''}`;
  if (t.state === 'WAITING') return `Sold. Buys back at ${rupees(t.buyBackAt ?? 0, 2)}`;
  if (t.state === 'PROFIT_LEFT_IN') return 'Sold, profit still in';
  return `Closed${t.closedDay ? ` ${day(t.closedDay)}` : ''}${t.why ? `, ${WHY[t.why]}` : ''}`;
}

// ---- the exit form ----

type Draft = Record<'stop' | 'target' | 'maxDays' | 'lockAt' | 'lockTo' | 'trailFrom' | 'trailBy' | 'againAt' | 'againStop', string>;
const show = (x?: number | null) => (x === null || x === undefined ? '' : String(+(x * 100).toFixed(2)));
export const toDraft = (r: ExitRule): Draft => ({
  stop: show(r.stop), target: show(r.target), maxDays: String(r.maxDays), lockAt: show(r.lock?.at), lockTo: show(r.lock?.to),
  trailFrom: show(r.trail?.from), trailBy: show(r.trail?.by), againAt: show(r.buyBack?.at), againStop: show(r.buyBack?.stop),
});
const part = (x: string) => +(Number(x) / 100).toFixed(4);
/** Null when a pair is only half filled in. */
export function fromDraft(d: Draft): ExitRule | null {
  const half = (a: string, b: string) => (a === '') !== (b === '');
  if (d.stop === '' || d.maxDays === '' || half(d.lockAt, d.lockTo) || half(d.trailFrom, d.trailBy) || half(d.againAt, d.againStop)) return null;
  return {
    stop: part(d.stop), target: d.target === '' ? null : part(d.target), maxDays: Number(d.maxDays),
    lock: d.lockAt === '' ? null : { at: part(d.lockAt), to: part(d.lockTo) }, trail: d.trailFrom === '' ? null : { from: part(d.trailFrom), by: part(d.trailBy) },
    buyBack: d.againAt === '' ? null : { at: part(d.againAt), stop: part(d.againStop) },
  };
}

function ExitForm({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }) {
  const input = (k: keyof Draft, label: string) => (
    <input aria-label={label} type="number" min={0} step="any" value={draft[k]} onChange={(e) => onChange({ ...draft, [k]: e.target.value })} className={`${field} w-20 tabular-nums`} />
  );
  const row = (label: string, body: ReactNode) => (
    <div className="flex flex-wrap items-center gap-2"><span className="w-40">{label}</span>{body}</div>
  );
  return (
    <div className="flex flex-col gap-2">
      {row('Stop loss', <>{input('stop', 'Stop loss %')} % below the buy price</>)}
      {row('Target', <>{input('target', 'Target %')} % above the buy price (empty: no target)</>)}
      {row('Longest time', <>{input('maxDays', 'Trading days')} trading days</>)}
      {row('Lock profit', <>at +{input('lockAt', 'Lock at %')} % move the stop to +{input('lockTo', 'Lock to %')} % (0 is the buy price, empty: off)</>)}
      {row('Trailing stop', <>from +{input('trailFrom', 'Trail from %')} % stay {input('trailBy', 'Trail by %')} % below the high (empty: off)</>)}
      {row('Buy back', <>at +{input('againAt', 'Buy back at %')} % after a locked sale, with a {input('againStop', 'Buy back stop %')} % stop (empty: off)</>)}
    </div>
  );
}

// ---- the report ----

const ROWS: [string, (r: ScreenerResult) => ReactNode][] = [
  ['Trades', (r) => `${r.trades}${r.open ? ` (${r.open} still open)` : ''}`],
  ['Won', (r) => (r.trades ? `${r.won} (${Math.round((100 * r.won) / r.trades)}%)` : '—')],
  ['Profit after charges', (r) => money(r.total)],
  ['Average a trade', (r) => money(r.average)],
  ['Without the best two', (r) => money(r.withoutBest2)],
  ['Older half, average', (r) => money(r.older)],
  ['Newer half, average', (r) => money(r.newer)],
  ['Worst trade', (r) => money(r.worst)],
  ['Most money in use', (r) => rupees(r.mostOpen * 1_00_000)],
];

function Differences({ title, list }: { title: string; list: ScreenerReport['onlyApp'] }) {
  if (!list.length) return null;
  return (
    <details>
      <summary className="cursor-pointer">{title} ({list.length})</summary>
      <ul className={`mt-1 list-disc pl-5 ${muted}`}>{list.map((x) => <li key={`${x.day}${x.symbol}`}>{x.symbol}, {day(x.day)}: {x.why}</li>)}</ul>
    </details>
  );
}

export function ReportView({ report: r, onUse }: { report: ScreenerReport; onUse: (rule: ExitRule) => void }) {
  const picked = r.advice && r.options.find((o) => o.id === r.advice!.ruleId);
  const columns: [string, ScreenerResult | null | undefined][] = [["Chartink's list", r.chartink], ["App's list", r.app], ["AI's exit", picked?.result]];
  const base = r.app ?? r.chartink;
  return (
    <div className="flex flex-col gap-4">
      {r.outdated && <p role="alert" className="rounded-lg bg-red-600/20 px-4 py-2 text-sm text-red-300">The rules on Chartink changed after this report. Make a new one.</p>}
      <section className={`${box} flex flex-col gap-3`}>
        <h3 className="font-semibold">Three reports, {day(r.from)} to {day(r.to)}</h3>
        <p className={muted}>
          The first two use this exit: {exitText(r.rule)}. {rupees(1_00_000)} a trade. Chartink applies today&apos;s company figures to past days, so its list looks better than it was.
          The app&apos;s list uses the market cap and profit known on each day.
        </p>
        <Table heads={['', ...columns.map(([h]) => h)]} empty="" rows={ROWS.map(([label, of]) => ({ key: label, cells: [label, ...columns.map(([, x]) => (x ? of(x) : '—'))] }))} />
        {!r.app && <p>The app could not make its own list: the rules contain groups or an &quot;or&quot; it can&apos;t take apart safely.</p>}
        {r.others && (
          <p>
            Other stocks bought on the same days, same exit: average {money(r.others.average)} a trade, against {money(base.average)} here.
            {base.average <= r.others.average && ' The screener did not beat them.'}
          </p>
        )}
        {r.options.some((o) => same(o.rule, r.rule)) && <p>This exit was chosen from {r.tried} tried on the same trades, so expect less from it in future.</p>}
        {base.trades < 30 && <p>Only {base.trades} trades. That is too few to trust.</p>}
        <Differences title="Only on Chartink's list" list={r.onlyChartink} />
        <Differences title="Only on the app's list" list={r.onlyApp} />
        <Differences title="The app's company figures disagree with Chartink's, so Chartink's were used" list={r.disagree} />
        {r.unchecked.length > 0 && <p className={muted}>Not checked with past figures: {r.unchecked.join('; ')}</p>}
        {r.unknown > 0 && <p className={muted}>{r.unknown} signals were kept although a company figure is missing.</p>}
        {r.leftOut > 0 && <p className={muted}>{r.leftOut} possible signals were left out because a company figure is missing.</p>}
        {base.noPrice > 0 && <p className={muted}>{base.noPrice} signals have no price in the app and were not tested.</p>}
      </section>
      {r.advice && (
        <section className={`${box} flex flex-col gap-2`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">AI suggestion: {exitText(r.advice.rule)}</h3>
            <button type="button" className={main} onClick={() => onUse(r.advice!.rule)}>Use this exit</button>
          </div>
          <p className={muted}>Confidence {r.advice.confidence} of 100. {day(r.to)} data.</p>
          <p>{r.advice.why}</p>
          <p><b>What the reports say.</b> {r.advice.verdict}</p>
          <p><b>Why they differ.</b> {r.advice.differences}</p>
          <p><b>Risks.</b> {r.advice.risks}</p>
          {r.advice.suggestions.length > 0 && (
            <div>
              <b>Worth testing next</b>
              <ul className="list-disc pl-5">{r.advice.suggestions.map((x) => <li key={x.change}>{x.change} <span className={muted}>{x.why}</span></li>)}</ul>
            </div>
          )}
        </section>
      )}
      <details>
        <summary className="cursor-pointer text-sm">Best of {r.tried} exits tried (a typical one made {signed(r.typical)})</summary>
        <div className="mt-2">
          <Table
            heads={['Exit', 'Trades', 'Won', 'Profit', 'Average', 'Without best two', '']}
            empty="No signals to test."
            rows={r.options.map((o) => ({ key: String(o.id), cells: [exitText(o.rule), o.result.trades, o.result.won, money(o.result.total), money(o.result.average), money(o.result.withoutBest2), <button type="button" className={plain} onClick={() => onUse(o.rule)}>Use</button>] }))}
          />
        </div>
      </details>
    </div>
  );
}

// ---- one screener ----

export function DetailView({ data, busy, act }: { data: ScreenerDetail; busy: string | null; act: (what: string, fn: () => Promise<ScreenerDetail>) => void }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [now, setNow] = useState<string | null>(null);
  const { report } = data;
  const base = data.rule ?? report?.advice?.rule ?? report?.rule;
  const shown = draft ?? (base ? toDraft(base) : null);
  const rule = shown && fromDraft(shown);
  const running = data.status === 'RUNNING';
  const total = data.trades.reduce((sum, t) => sum + t.profit, 0);
  const closed = data.trades.filter((t) => t.state === 'CLOSED');
  const matches = () => {
    setNow('Asking Chartink…');
    getMatches(data.id).then((m) => setNow(m.symbols.length ? m.symbols.join(', ') : 'No stock matches now.'), (err) => setNow(`Could not ask: ${reason(err)}`));
  };
  return (
    <div className="flex flex-col gap-4">
      <section className={`${box} flex flex-col gap-2`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{data.name} <span className={`text-sm font-normal ${running ? 'text-emerald-400' : muted}`}>{STATUS[data.status]}</span></h2>
          <a className="underline" href={`https://chartink.com/screener/${data.slug}`} target="_blank" rel="noreferrer">Open on Chartink</a>
        </div>
        {data.rules.length > 0 && <details><summary className="cursor-pointer">Rules ({data.rules.length})</summary><ul className={`mt-1 list-disc pl-5 ${muted}`}>{data.rules.map((r) => <li key={r}>{r}</li>)}</ul></details>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={plain} onClick={matches}>Stocks matching now</button>
          <button type="button" className={report ? plain : main} disabled={!!busy} onClick={() => act('Making the report…', () => makeReport(data.id))}>{report ? 'Make a new report' : 'Make the report'}</button>
          {report && !report.outdated && <button type="button" className={report.advice ? plain : main} disabled={!!busy} onClick={() => act('The AI is reading the reports. This can take a few minutes…', () => askAi(data.id))}>{report.advice ? 'Ask the AI again' : 'Ask the AI'}</button>}
        </div>
        {now && <p role="status">{now}</p>}
      </section>

      {shown && report && (
        <section className={`${box} flex flex-col gap-3`}>
          <h3 className="font-semibold">Stop and target</h3>
          <ExitForm draft={shown} onChange={setDraft} />
          {!rule && <p>Fill in both numbers of a line, or leave both empty.</p>}
          {running && rule && data.rule && !same(rule, data.rule) && <p>Running now with: {exitText(data.rule)}. Press Save to change it. Open trades keep their old exit.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={plain} disabled={!!busy || !rule} onClick={() => rule && act('Testing this exit…', () => makeReport(data.id, rule))}>Test this exit</button>
            <button type="button" className={main} disabled={!!busy || !rule || report.outdated} onClick={() => rule && act('Saving…', () => startScreener(data.id, rule))}>{running ? 'Save' : 'Start on paper'}</button>
            {running && <button type="button" className="rounded bg-red-600 px-3 py-1.5 text-sm text-white disabled:opacity-50" disabled={!!busy} onClick={() => act('Stopping…', () => stopScreener(data.id))}>Stop buying</button>}
          </div>
          <p className={muted}>Paper trades only. Buys about 15:10 at {rupees(1_00_000)} each, at most 20 at once. After Stop, open trades are still followed to their exit.</p>
        </section>
      )}

      {report && <ReportView report={report} onUse={(r) => setDraft(toDraft(r))} />}

      {(data.trades.length > 0 || data.scans.length > 0) && (
        <>
          <p className="text-sm">Paper profit after charges {money(total)}. Closed trades: {closed.length}, won {closed.filter((t) => t.profit > 0).length}.</p>
          <Table
            heads={['Stock', 'Bought on', 'Buy price', 'Last price', 'Day', 'Status', 'Profit']}
            empty="No paper trades yet."
            rows={data.trades.map((t) => ({ key: t.id, cells: [name(t.symbol), day(t.buyDay), rupees(t.buy, 2), rupees(t.price, 2), `${t.days}/${t.maxDays}`, tradeStatus(t), money(t.profit)] }))}
          />
          <Table
            heads={['Date', 'Signal', 'Price', 'What happened']}
            empty="No signals yet."
            rows={data.scans.flatMap((s) => s.picks.map((p) => ({ key: `${s.day}${p.symbol}`, cells: [day(s.day), name(p.symbol), p.price ? rupees(p.price, 2) : '—', PICKS[p.result]] })))}
          />
        </>
      )}
    </div>
  );
}

// ---- the tab ----

export function LinkBox({ link, busy, onLink, onUnlink, onRefresh, onAdd }: {
  link: ScreenerOverview['link']; busy: boolean; onLink: (email: string, password: string) => void; onUnlink: () => void; onRefresh: () => void; onAdd: (url: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [url, setUrl] = useState('');
  const submit = (fn: () => void) => (e: FormEvent) => { e.preventDefault(); fn(); };
  return (
    <section className={`${box} flex flex-col gap-3`}>
      {link.connected ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>Chartink account {link.email} is linked.</span>
          <button type="button" className={plain} disabled={busy} onClick={onRefresh}>Read my screeners again</button>
          <button type="button" className={plain} disabled={busy} onClick={onUnlink}>Unlink</button>
        </div>
      ) : (
        <form className="flex flex-wrap items-center gap-2" onSubmit={submit(() => { onLink(email, password); setPassword(''); })}>
          <span>Link your Chartink account:</span>
          <input aria-label="Chartink email" type="email" required autoComplete="off" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
          <input aria-label="Chartink password" type="password" required autoComplete="off" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
          <button type="submit" className={main} disabled={busy}>Link</button>
          <span className={`text-xs ${muted}`}>Saved encrypted. Used only to read your screeners.</span>
        </form>
      )}
      {link.lastError && <p role="alert" className="text-red-300">Last time: {link.lastError}</p>}
      <form className="flex flex-wrap items-center gap-2" onSubmit={submit(() => { onAdd(url); setUrl(''); })}>
        <span>Or paste a screener link:</span>
        <input aria-label="Screener link" required placeholder="https://chartink.com/screener/…" value={url} onChange={(e) => setUrl(e.target.value)} className={`${field} w-80 max-w-full`} />
        <button type="submit" className={plain} disabled={busy}>Add</button>
      </form>
    </section>
  );
}

export function Screeners() {
  const [list, setList] = useState<ScreenerOverview | null>(null);
  const [id, setId] = useState('');
  const [detail, setDetail] = useState<ScreenerDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const choose = useCallback((next: string) => {
    setId(next);
    setDetail(null);
  }, []);
  useEffect(() => {
    getScreeners().then((o) => {
      setList(o);
      setId((now) => now || (o.screeners.find((s) => s.status === 'RUNNING')?.id ?? ''));
    }, (err) => setError(reason(err)));
  }, []);
  useEffect(() => {
    if (!id) return undefined;
    let gone = false;
    const load = () => getScreener(id).then((d) => { if (!gone) setDetail(d); }, (err) => { if (!gone) setError(reason(err)); });
    void load();
    const t = window.setInterval(load, 60_000);
    return () => { gone = true; window.clearInterval(t); };
  }, [id]);

  const run = async <T,>(what: string, fn: () => Promise<T>, done: (x: T) => void) => {
    setBusy(what);
    setError(null);
    try {
      done(await fn());
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(null);
    }
  };
  const lists = (what: string, fn: () => Promise<ScreenerOverview>) => void run(what, fn, setList);

  if (!list) return <p className={`text-sm ${muted}`}>{error ? `Could not load the screeners: ${error}` : 'Loading…'}</p>;
  return (
    <div className="flex flex-col gap-4">
      <LinkBox
        link={list.link}
        busy={!!busy}
        onLink={(e, p) => lists('Signing in to Chartink…', () => linkChartink(e, p))}
        onUnlink={() => lists('Unlinking…', unlinkChartink)}
        onRefresh={() => lists('Reading your screeners…', refreshScreeners)}
        onAdd={(url) => void run('Reading the screener…', () => addScreener(url), (o) => { setList(o); choose(o.id); })}
      />
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Screener
        <select value={id} disabled={!!busy} onChange={(e) => choose(e.target.value)} className={`${field} min-w-64`}>
          <option value="">{list.screeners.length ? 'Choose one' : 'No screeners yet'}</option>
          {list.screeners.map((s) => <option key={s.id} value={s.id}>{s.name}{s.status === 'RUNNING' ? ' (running)' : ''}</option>)}
        </select>
      </label>
      {busy && <p role="status" className="text-sm">{busy}</p>}
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      {id && (detail
        ? <DetailView key={detail.id} data={detail} busy={busy} act={(what, fn) => void run(what, fn, (d) => { setDetail(d); getScreeners().then(setList, () => undefined); })} />
        : <p className={`text-sm ${muted}`}>Loading…</p>)}
    </div>
  );
}
