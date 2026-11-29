import { ArrowDownRight, ArrowUpRight, CalendarClock, ChevronDown, ShieldCheck } from 'lucide-react';
import { cn } from '@/utils/cn';
import type { NewsKindTrack, NewsThreadDetail, NewsThreadSummary, ThreadUnderlyingView } from '@/services/newsEngine';

/** "in 2d 3h" / "in 45m" / "started 1h ago" relative to `now`. */
export function eventCountdown(startsAt: string, now: Date): string {
  const ms = Date.parse(startsAt) - now.getTime();
  if (!Number.isFinite(ms)) return '';
  const abs = Math.abs(ms);
  const d = Math.floor(abs / 86_400_000);
  const h = Math.floor((abs % 86_400_000) / 3_600_000);
  const m = Math.floor((abs % 3_600_000) / 60_000);
  const span = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return ms >= 0 ? `in ${span}` : `started ${span} ago`;
}

/** 0.684 → "68%". */
export const pct = (p: number | null | undefined): string => (typeof p === 'number' && Number.isFinite(p) ? `${Math.round(p * 100)}%` : '—');

const STATE_CHIP: Record<NewsKindTrack['state'], string> = {
  context: 'bg-gray-500/15 text-gray-400 border-gray-500/30',
  paper: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  live: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
};

/** One line on the kind's record: "rates · paper · 14 graded · hit 64% · Brier 0.21". */
export function trackLine(t: NewsKindTrack): string {
  const parts = [t.kind, t.state, `${t.graded} graded`];
  if (t.hitRate !== null) parts.push(`hit ${pct(t.hitRate)}`);
  if (t.brier !== null) parts.push(`Brier ${t.brier.toFixed(2)}`);
  return parts.join(' · ');
}

function ViewRow({ v }: { v: ThreadUnderlyingView }) {
  const up = v.direction === 'UP';
  return (
    <li className="flex flex-wrap items-center gap-2 text-xs">
      <span className="font-mono font-medium text-[var(--color-text-primary)]">{v.underlying}</span>
      <span className={cn('inline-flex items-center gap-0.5 font-semibold', up ? 'text-emerald-400' : 'text-red-400')}>
        {up ? <ArrowUpRight size={12} /> : <ArrowDownRight size={12} />}
        {v.direction} {pct(v.probability)}
      </span>
      <span className="text-[var(--color-text-muted)]">
        {v.moveBand?.toLowerCase() ?? 'unknown'} move · {pct(v.pricedIn)} priced in
      </span>
    </li>
  );
}

export interface ThreadCardProps {
  thread: NewsThreadSummary;
  /** Loaded when the card is expanded: full member list and view history. */
  detail?: NewsThreadDetail | null;
  expanded?: boolean;
  onToggle?: () => void;
  now?: Date;
}

/** A news thread: event countdown, current probability per underlying, sources / corroboration, kind track record. */
export default function ThreadCard({ thread, detail, expanded = false, onToggle, now = new Date() }: ThreadCardProps) {
  const view = thread.latestView;
  const corr = view?.corroboration;
  const track = thread.kindTrack;
  // Sources: the members (with each article) once loaded, else the names on the latest view's corroboration.
  const sourceNames = detail
    ? [...new Set(detail.members.map((m) => m.source).filter((s): s is string => !!s))]
    : (corr?.sources ?? []).map((s) => s.name);

  return (
    <div className="rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-card)] p-4" data-thread-id={thread.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-semibold text-[var(--color-text-primary)]">{thread.title}</h3>
        <span className={cn('shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium', STATE_CHIP[track.state])}>
          {thread.kind} · {track.state}
        </span>
      </div>

      {thread.event && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--color-text-secondary)]">
          <CalendarClock size={12} className="text-[var(--color-accent-blue)]" />
          {thread.event.title} {eventCountdown(thread.event.startsAt, now)}
        </p>
      )}

      {view && view.views.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {view.views.map((v) => (
            <ViewRow key={`${v.underlying}-${v.direction}`} v={v} />
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-[var(--color-text-muted)]">No view yet</p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--color-text-muted)]">
        {corr && (
          <span className="inline-flex items-center gap-1">
            {corr.official && <ShieldCheck size={12} className="text-emerald-400" />}
            {corr.independent} independent source{corr.independent === 1 ? '' : 's'}
            {corr.official ? ' (official)' : ''}
          </span>
        )}
        {sourceNames.length > 0 && <span>· {sourceNames.join(', ')}</span>}
      </div>

      <p className="mt-1 text-[11px] text-[var(--color-text-muted)]">Track record: {trackLine(track)}</p>

      {onToggle && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-accent-blue)]"
        >
          <ChevronDown size={12} className={cn('transition-transform', expanded && 'rotate-180')} />
          {expanded ? 'Hide stories' : 'Stories and history'}
        </button>
      )}

      {expanded && detail && (
        <div className="mt-2 space-y-2 border-t border-[var(--color-border-subtle)] pt-2">
          <ul className="space-y-1">
            {detail.members.map((m) => (
              <li key={m.articleId} className="text-xs text-[var(--color-text-secondary)]">
                {m.url ? (
                  <a href={m.url} target="_blank" rel="noreferrer" className="hover:text-[var(--color-accent-blue)]">
                    {m.title ?? m.articleId}
                  </a>
                ) : (
                  <span>{m.title ?? 'Article no longer available'}</span>
                )}
                {m.source && <span className="ml-1 text-[var(--color-text-muted)]">— {m.source}</span>}
              </li>
            ))}
          </ul>
          {detail.views.length > 1 && (
            <p className="text-[11px] text-[var(--color-text-muted)]">
              {detail.views.length} view revisions; earlier:{' '}
              {detail.views
                .slice(1)
                .map((r) => `r${r.revision} ${r.views.map((v) => `${v.underlying} ${v.direction} ${pct(v.probability)}`).join(', ') || 'no call'}`)
                .join(' · ')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
