import { normaliseUnderlyingKey } from './packet-blocks';
import type { DeskPacket, ManagerDecision, Proposal } from './desk.types';

/**
 * SIGNALS ONLY (owner 2026-12-24): a desk entry needs a real signal behind it: a channel CALL, a planned AI setup, a
 * judged signal or an entry-engine ENTER, on the same underlying and the same side. An event, a headline, a channel
 * UPDATE ("target done") or the manager's own idea is not a signal. DESK_SIGNALS_ONLY=on enforces it in code.
 */
export type OpenLike = Pick<Extract<ManagerDecision, { action: 'OPEN' }>, 'underlying' | 'side'> & { proposalRef?: string | null };

export const signalsOnlyOn = (env: Record<string, string | undefined>): boolean => String(env.DESK_SIGNALS_ONLY ?? '').trim().toLowerCase() === 'on';

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => String(v ?? '').trim().toUpperCase();
const sideWord = (v: unknown): 1 | -1 | null => (/^(BUY|LONG)$/.test(text(v)) ? 1 : /^(SELL|SHORT)$/.test(text(v)) ? -1 : null);
/** Option type first (buying a PE is a bearish signal), then the plain side. A SOLD option turns it round. */
function optionDir(type: unknown, side: unknown): 1 | -1 | null {
  const t = text(type);
  const s = sideWord(side);
  if (t !== 'CE' && t !== 'PE') return s;
  const d = t === 'CE' ? 1 : -1;
  return s === -1 ? (-d as 1 | -1) : d;
}

/** The signal's direction on the underlying, or why it is no entry signal. */
function signalDir(p: Proposal): { dir: 1 | -1 } | { why: string } {
  const d = isRec(p.detail) ? p.detail : {};
  let dir: 1 | -1 | null = null;
  switch (p.kind) {
    case 'engine':
      if (d.action !== 'ENTER_CE' && d.action !== 'ENTER_PE') return { why: `the entry engine says ${text(d.action) || 'nothing'}, not ENTER` };
      dir = d.action === 'ENTER_CE' ? 1 : -1;
      break;
    case 'reading': {
      if (text(d.kind) !== 'CALL' || !isRec(d.call)) return { why: `a channel ${text(d.kind) || 'post'} is not a CALL` };
      dir = optionDir(d.call.optionType, d.call.side);
      break;
    }
    case 'setup': {
      if (!isRec(d.setup) || text(d.status) === 'SKIPPED') return { why: 'the AI setup has no plan' };
      dir = optionDir(isRec(d.setup.instrument) ? d.setup.instrument.optionType : null, d.setup.side);
      break;
    }
    case 'signal_decision': {
      if (text(d.decision) === 'SKIP' || !isRec(d.plan)) return { why: 'the signal was skipped or has no plan' };
      const m = /\d(CE|PE)$/.exec(text(d.plan.tradingsymbol));
      dir = optionDir(m?.[1], d.plan.side);
      break;
    }
    default:
      return { why: `${p.kind} is not an entry signal` };
  }
  return dir === null ? { why: 'its side cannot be read' } : { dir };
}

/** Why `p` is no basis for this OPEN; null = it is. */
export function signalProblem(d: OpenLike, p: Proposal | null | undefined): string | null {
  if (!d.proposalRef) return 'no signal behind it (proposalRef is empty)';
  if (!p) return `signal ${d.proposalRef} is not in the packet`;
  const u = normaliseUnderlyingKey(d.underlying);
  if (!u || normaliseUnderlyingKey(p.underlying) !== u) return `signal ${p.ref} is on ${p.underlying ?? 'no underlying'}, not ${d.underlying}`;
  const s = signalDir(p);
  if ('why' in s) return `${p.ref}: ${s.why}`;
  return s.dir === (d.side === 'BUY_PE' ? -1 : 1) ? null : `signal ${p.ref} points the other way`;
}

/** The refusal of an OPEN with no signal in this packet (null = it has one). */
export function signalRefusal(d: OpenLike, packet: DeskPacket | null | undefined): string | null {
  const list = packet?.proposals?.status === 'present' && Array.isArray(packet.proposals.value) ? packet.proposals.value : [];
  const why = signalProblem(d, d.proposalRef ? list.find((p) => p.ref === d.proposalRef) : null);
  return why ? `signals only: ${why}` : null;
}
