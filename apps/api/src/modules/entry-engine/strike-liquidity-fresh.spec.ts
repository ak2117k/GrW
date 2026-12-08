import { EntryEngineRepository } from './entry-engine.repository';
import { HUB_LIVE_CHAIN } from '../market-hub/hub-live-chain';

jest.mock('../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendOpsAlert } = require('../../common/utils/ops-alert');

const MIN = 60_000;
const ce = (strike: number, volume: number) => ({ strikePrice: strike, expiryDate: '2026-12-29', ceData: { ltp: 80, volume }, peData: null });

function setup(rows: Array<{ strike: number; volume: number; moves: number; lastAgoMin: number | null }>, chain: unknown) {
  const now = Date.now();
  const prisma = {
    $queryRaw: jest.fn(async () =>
      rows.map((r) => ({ strike: r.strike, volume: r.volume, moves: r.moves, last_at: r.lastAgoMin === null ? null : new Date(now - r.lastAgoMin * MIN) })),
    ),
  };
  const hub = { liveChain: jest.fn(async () => chain), captureOptionChain: jest.fn(async () => 'added') };
  const moduleRef = { get: jest.fn((token: string) => (token === HUB_LIVE_CHAIN ? hub : null)) };
  const repo = new EntryEngineRepository(prisma as never, moduleRef as never);
  const read = (recentAgoMin = 30) => repo.strikeLiquidity('SYRMA', 'CE', '2026-12-29', [1660, 1640], new Date(now - 4 * 60 * MIN), new Date(now - recentAgoMin * MIN));
  return { repo, hub, read };
}

describe('strikeLiquidity: stale snapshots ask the market (SYRMA 2026-12-07)', () => {
  beforeEach(() => (sendOpsAlert as jest.Mock).mockClear());

  it('fresh snapshots are used as they are, no broker read', async () => {
    const { hub, read } = setup([{ strike: 1660, volume: 500, moves: 4, lastAgoMin: 2 }], null);
    expect((await read()).get(1660)).toEqual({ volume: 500, moves: 4 });
    expect(hub.liveChain).not.toHaveBeenCalled();
  });

  it('a 3-hour-old snapshot is replaced by the live chain; volume grown since ⇒ moving; the stock stays captured', async () => {
    const { hub, read } = setup(
      [
        { strike: 1660, volume: 0, moves: 0, lastAgoMin: 222 },
        { strike: 1640, volume: 245050, moves: 0, lastAgoMin: 222 },
      ],
      { entries: [ce(1660, 110175), ce(1640, 245050)] },
    );
    const liq = await read();
    expect(liq.get(1660)).toEqual({ volume: 110175, moves: 2 });
    expect(liq.get(1640)).toEqual({ volume: 245050, moves: 0 }); // no trade since the last look
    expect(hub.captureOptionChain).toHaveBeenCalledWith('SYRMA');
  });

  it('no snapshot at all: a strike with volume today counts as traded', async () => {
    const { read } = setup([], { entries: [ce(1660, 900)] });
    expect((await read()).get(1660)).toEqual({ volume: 900, moves: 2 });
  });

  it('no fresh chain: the old read stands and the owner is alerted', async () => {
    const { read } = setup([{ strike: 1660, volume: 0, moves: 0, lastAgoMin: 222 }], null);
    expect((await read()).get(1660)).toEqual({ volume: 0, moves: 0 });
    expect(sendOpsAlert).toHaveBeenCalledWith('liquidity-stale:SYRMA', expect.stringContaining('222 min old'));
  });

  it('a replay (window not ending now) never asks the market', async () => {
    const { hub, read } = setup([{ strike: 1660, volume: 0, moves: 0, lastAgoMin: 300 }], { entries: [ce(1660, 1)] });
    await read(24 * 60);
    expect(hub.liveChain).not.toHaveBeenCalled();
  });
});
