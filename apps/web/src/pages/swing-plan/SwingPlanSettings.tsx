import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { getSwingPlanSettings, saveSwingPlanSettings, type SwingPlanSettings as Settings, type SwingPlanSettingsInfo } from '../../services/swingPlan';

const MODES: [Settings['mode'], string][] = [['OFF', 'Off'], ['BUTTON', 'Button'], ['AUTO', 'Automatic']];
const NAMES: Record<keyof Settings, string> = {
  mode: 'real buying',
  paused: 'pause buying',
  perTrade: 'money per trade',
  maxTotal: 'total money in trades',
  maxPerDay: 'new buys per day',
  keepFree: 'keep free',
  dailyLoss: 'daily loss limit',
};
const FIELDS = ['perTrade', 'maxTotal', 'maxPerDay', 'keepFree', 'dailyLoss'] as const;
const STOP = 0.2;

const number = (x: number) => x.toLocaleString('en-IN');
const show = (x: unknown) => (typeof x === 'number' ? number(x) : typeof x === 'boolean' ? (x ? 'on' : 'off') : (MODES.find(([id]) => id === x)?.[1] ?? '—'));
const buttonClass = 'rounded px-3 py-1.5 text-sm disabled:opacity-50';

function lastChangeText({ at, before, after }: NonNullable<SwingPlanSettingsInfo['lastChange']>): string {
  const when = new Date(at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const changes = (Object.keys(NAMES) as (keyof Settings)[]).filter((k) => before[k] !== after[k]).map((k) => `${NAMES[k]} ${show(before[k])} → ${show(after[k])}`);
  return `Last changed ${when}: ${changes.join(', ')}`;
}

interface FormProps {
  info: SwingPlanSettingsInfo;
  /** Changes waiting for a yes. */
  confirm: string[];
  busy: boolean;
  message: string | null;
  onSave: (s: Settings, confirmed: boolean) => void;
  onCancel: () => void;
}

export function SwingPlanSettingsForm({ info, confirm, busy, message, onSave, onCancel }: FormProps) {
  const [draft, setDraft] = useState<Settings>(info.settings);
  const note: Partial<Record<(typeof FIELDS)[number], string>> = {
    perTrade: `one stop loses about ₹${number(Math.round(draft.perTrade * STOP))}`,
    maxTotal: draft.perTrade > 0 ? `room for ${Math.floor(draft.maxTotal / draft.perTrade)} trades, ${info.trades} used` : undefined,
    keepFree: 'cash left for your other trading',
    dailyLoss: 'no new buys once swing trades closed that day lost this much',
  };
  const closed = (mode: Settings['mode']) => (mode !== 'OFF' && info.locked) || (mode === 'AUTO' && !info.autoAllowed);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(draft, false);
  };

  return (
    <form onSubmit={submit} className="flex max-w-2xl flex-col gap-4 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-4 text-sm">
      {info.locked && <p className="rounded bg-[var(--color-bg-tertiary)] px-3 py-2">Real buying is locked. The plan runs on paper only. You can still set the amounts.</p>}
      <fieldset disabled={busy || confirm.length > 0} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-4">
          <span className="w-48">Real buying</span>
          {MODES.map(([id, label]) => (
            <label key={id} className={closed(id) ? 'opacity-50' : undefined}>
              <input type="radio" name="mode" value={id} disabled={closed(id)} checked={draft.mode === id} onChange={() => setDraft({ ...draft, mode: id })} /> {label}
            </label>
          ))}
        </div>
        {FIELDS.map((k) => (
          <label key={k} className="flex flex-wrap items-center gap-4">
            <span className="w-48 first-letter:uppercase">{NAMES[k]}</span>
            <input
              type="number"
              min={0}
              step={1}
              required
              value={Number.isNaN(draft[k]) ? '' : draft[k]}
              onChange={(e) => setDraft({ ...draft, [k]: e.target.valueAsNumber })}
              className="w-36 rounded border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] px-2 py-1 tabular-nums"
            />
            <span className="text-xs text-[var(--color-text-muted)]">{note[k]}</span>
          </label>
        ))}
        <div className="flex gap-2">
          <button type="submit" className={`${buttonClass} bg-[var(--color-accent-blue)] text-white`}>Save</button>
          {info.settings.mode !== 'OFF' && (
            <button type="button" onClick={() => onSave({ ...info.settings, paused: !info.settings.paused }, false)} className={`${buttonClass} bg-[var(--color-bg-tertiary)]`}>
              {info.settings.paused ? 'Start buying again' : 'Pause buying'}
            </button>
          )}
        </div>
      </fieldset>
      {confirm.length > 0 && (
        <div role="alert" className="flex flex-col gap-2 rounded bg-red-600/20 px-3 py-2">
          <p>This raises the risk. Save it?</p>
          <ul className="list-disc pl-5">{confirm.map((c) => <li key={c}>{c}</li>)}</ul>
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => onSave(draft, true)} className={`${buttonClass} bg-red-600 text-white`}>Yes, save</button>
            <button type="button" disabled={busy} onClick={onCancel} className={`${buttonClass} bg-[var(--color-bg-tertiary)]`}>No</button>
          </div>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {info.lastChange && <p className="text-xs text-[var(--color-text-muted)]">{lastChangeText(info.lastChange)}</p>}
    </form>
  );
}

const reason = (err: unknown) => {
  const told = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof told === 'string' ? told : err instanceof Error ? err.message : 'unknown error';
};

export function SwingPlanSettings() {
  const [info, setInfo] = useState<SwingPlanSettingsInfo | null>(null);
  const [confirm, setConfirm] = useState<string[]>([]);
  const [asked, setAsked] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => getSwingPlanSettings().then(setInfo, (err) => setMessage(`Could not load the settings: ${reason(err)}`)), []);
  useEffect(() => void load(), [load]);

  const save = async (next: Settings, confirmed: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      // Saves exactly what was asked about, which for "Start buying again" is not what the form shows.
      const r = await saveSwingPlanSettings(confirmed && asked ? asked : next, confirmed);
      setConfirm(r.saved ? [] : (r.confirm ?? []));
      setAsked(r.saved ? null : next);
      if (r.saved) {
        await load();
        setMessage('Saved. It applies from the next buy.');
      }
    } catch (err) {
      setConfirm([]);
      setMessage(`Not saved: ${reason(err)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!info) return <p className="text-sm text-[var(--color-text-muted)]">{message ?? 'Loading…'}</p>;
  return <SwingPlanSettingsForm key={info.lastChange?.at ?? 'first'} info={info} confirm={confirm} busy={busy} message={message} onSave={(s, c) => void save(s, c)} onCancel={() => setConfirm([])} />;
}
