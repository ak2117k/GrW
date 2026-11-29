import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { getNewsThread, getNewsThreads, type NewsEngineMode, type NewsThreadSummary } from '@/services/newsEngine';
import ThreadCard from './ThreadCard';

const POLL_MS = 2 * 60_000;

export interface NewsThreadsViewProps {
  threads: NewsThreadSummary[];
  mode?: NewsEngineMode;
  deployed?: boolean;
  isLoading?: boolean;
  error?: string | null;
  now?: Date;
}

const note = (text: string) => <p className="text-xs text-[var(--color-text-muted)]">{text}</p>;

/** Pure list (tested without the query client); expanding a card loads its detail. */
export function NewsThreadsView({ threads, mode = 'shadow', deployed = true, isLoading, error, now }: NewsThreadsViewProps) {
  const [open, setOpen] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ['news-engine', 'thread', open],
    queryFn: () => getNewsThread(open as string),
    enabled: open !== null,
  });

  if (!deployed) return note('Story threads are not available on this server yet.');
  if (isLoading) return <Loader2 size={16} className="animate-spin text-[var(--color-text-muted)]" />;
  if (error) return note(error);
  return (
    <div className="space-y-3">
      {mode === 'off' && note('The news engine is off — threads below are from earlier runs.')}
      {mode === 'shadow' && note('Shadow mode: views are graded but trade nothing.')}
      {threads.length === 0 ? (
        note('No open story threads.')
      ) : (
        threads.map((t) => (
          <ThreadCard
            key={t.id}
            thread={t}
            now={now}
            expanded={open === t.id}
            detail={open === t.id ? (detail.data ?? null) : null}
            onToggle={() => setOpen(open === t.id ? null : t.id)}
          />
        ))
      )}
    </div>
  );
}

/** Threads tab of the news page. */
export default function NewsThreads() {
  const q = useQuery({ queryKey: ['news-engine', 'threads'], queryFn: () => getNewsThreads(), refetchInterval: POLL_MS });
  return (
    <NewsThreadsView
      threads={q.data?.threads ?? []}
      mode={q.data?.mode}
      deployed={q.data?.deployed ?? true}
      isLoading={q.isLoading}
      error={q.error ? (q.error as Error).message : null}
    />
  );
}
