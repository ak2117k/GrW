import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import type { TradeTracker } from '@/hooks/useTradeTrackers';
import api from '@/services/api';
import { exitErrorText } from '@/services/manualExit';
import { sellResultText, type StockSellResult } from '@/services/stockSell';

/** Owner-only "Sell" on a held stock. Places a REAL order after the confirm box. */
export function StockSellCell({ tracker: t }: { tracker: TradeTracker }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [qty, setQty] = useState('');
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const n = Number(qty);
  const valid = Number.isInteger(n) && n >= 1 && n <= t.qty;

  const sell = async () => {
    setOpen(false);
    setBusy(true);
    setNote(null);
    try {
      const { data } = await api.post<StockSellResult>(`/stock-sell/${encodeURIComponent(t.id)}`, { qty: n }, { timeout: 90_000 });
      setNote({ text: sellResultText(data), bad: data.status === 'REJECTED' || data.status === 'UNCERTAIN' });
    } catch (err) {
      setNote({ text: exitErrorText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-0.5">
      <button
        type="button"
        disabled={busy}
        onClick={() => { setQty(String(t.qty)); setOpen(true); }}
        className="inline-flex items-center gap-1 rounded border border-[var(--color-accent-red)]/50 px-2 py-0.5 text-[10px] font-semibold text-[var(--color-accent-red)] hover:bg-[var(--color-accent-red)]/10 disabled:cursor-not-allowed disabled:opacity-50"
        title="Sell these shares on Angel One"
      >
        {busy && <Loader2 size={10} className="animate-spin" />}
        Sell
      </button>
      {note && (
        <span className={`max-w-[16rem] break-words text-[10px] ${note.bad ? 'text-[var(--color-accent-red)]' : 'text-[var(--color-accent-green)]'}`}>
          {note.text}
        </span>
      )}
      <Modal isOpen={open} onClose={() => setOpen(false)} title={`Sell ${t.symbol}`} size="sm">
        <div className="flex flex-col gap-3 text-sm">
          <label className="flex items-center gap-2 text-[var(--color-text-primary)]">
            Shares
            <input
              type="number"
              min={1}
              max={t.qty}
              step={1}
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              className="w-24 rounded border border-[var(--color-border-default)] bg-transparent px-2 py-1"
            />
            <span className="text-xs text-[var(--color-text-muted)]">of {t.qty}</span>
          </label>
          <p className="text-xs text-[var(--color-text-muted)]">
            This places a REAL sell order on Angel One, with a limit 0.5% under the last price
            {t.lastLtp ? ` (₹${t.lastLtp})` : ''}. It cannot be undone.
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded border border-[var(--color-border-default)] px-3 py-1 text-xs text-[var(--color-text-secondary)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!valid}
              onClick={() => void sell()}
              className="rounded bg-[var(--color-accent-red)] px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
            >
              Sell {valid ? n : ''}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
