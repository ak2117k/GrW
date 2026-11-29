import { buildRepairs } from './index';
import { feedTargets, type FeedResubscriber } from './resubscribe-feed-token';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-25T05:30:00Z');
const ctx = (numbers: RepairContext['numbers']): RepairContext => ({ incidentId: 'i', contractId: 'c', numbers, now: NOW });

type Result = 'RESUBSCRIBED' | 'NOT_LIVE' | 'NOT_SENT' | 'NOT_CONNECTED' | 'NO_HUB';
function hub(result: Result = 'RESUBSCRIBED', stale: string[] = ['MCX:495213', 'NSE:99926000', 'MCX:1']): FeedResubscriber & { ensureSubscribed: jest.Mock } {
  return { staleLines: () => stale, ensureSubscribed: jest.fn(async () => result) };
}
const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };
const repairOf = (h: FeedResubscriber) => buildRepairs({ repo, hub: h }).find((r) => r.id === 'resubscribe-feed-token')!;

describe('resubscribe-feed-token', () => {
  it('targets: exchange+token, else the stale list, else the hub stale lines', () => {
    expect(feedTargets({ exchange: 'MCX', token: 495213 })).toEqual(['MCX:495213']);
    expect(feedTargets({ stale: 'nse:99926000, MCX:1;rm' })).toEqual(['NSE:99926000']);
    expect(feedTargets({}, hub('RESUBSCRIBED', ['BSE:99919000']))).toEqual(['BSE:99919000']);
  });

  it('re-sends ONE token in session; keyed resubscribe-feed-token:<EXCHANGE:token>', async () => {
    const h = hub();
    const out = await repairOf(h).run(ctx({ stale: 'MCX:495213,NSE:99926000' }));
    expect(h.ensureSubscribed).toHaveBeenCalledTimes(1);
    expect(h.ensureSubscribed).toHaveBeenCalledWith({ exchange: 'MCX', token: '495213' });
    expect(repo.actionsToday).toHaveBeenCalledWith('resubscribe-feed-token:MCX:495213', NOW);
    expect(out).toMatchObject({ outcome: 'DONE', detail: { actionKey: 'resubscribe-feed-token:MCX:495213' } });
  });

  it('a token named by numbers.exchange/token that the hub does NOT report stale is never re-sent (no blip)', async () => {
    const h = hub('RESUBSCRIBED', ['NSE:99926000']);
    const out = await repairOf(h).run(ctx({ exchange: 'MCX', token: '495213' }));
    expect(h.ensureSubscribed).not.toHaveBeenCalled();
    expect(out).toMatchObject({ outcome: 'SKIPPED', detail: { reason: 'token not stale in the hub: not re-sent', actionKey: 'resubscribe-feed-token:MCX:495213' } });
  });

  it('socket down at the session → SKIPPED not-connected (the reconnect restore re-sends)', async () => {
    const out = await repairOf(hub('NOT_CONNECTED')).run(ctx({ stale: 'MCX:1' }));
    expect(out).toMatchObject({ outcome: 'SKIPPED', detail: { reason: 'not-connected — reconnect restore will resend' } });
  });

  it('a token with no live slot or no hub → SKIPPED with the reason', async () => {
    expect((await repairOf(hub('NOT_LIVE')).run(ctx({ stale: 'MCX:1' }))).detail.reason).toBe('token holds no live slot');
    expect((await repairOf(hub('NO_HUB')).run(ctx({ stale: 'MCX:1' }))).detail.reason).toBe('market hub not running');
  });

  it('nothing reached the Angel session (NOT_SENT) → SKIPPED, never DONE', async () => {
    const out = await repairOf(hub('NOT_SENT')).run(ctx({ stale: 'MCX:1' }));
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.reason).toBe('nothing sent to Angel (no session / token not held)');
  });

  it('keyOf names the per-token action key (for a timeout the loop records)', () => {
    expect(repairOf(hub()).keyOf!(ctx({ stale: 'MCX:495213' }))).toBe('resubscribe-feed-token:MCX:495213');
    expect(repairOf(hub('RESUBSCRIBED', [])).keyOf!(ctx({}))).toBe('resubscribe-feed-token');
  });
});
