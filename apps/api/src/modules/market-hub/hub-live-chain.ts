import type { ModuleRef } from '@nestjs/core';
import type { HubChain } from './chain/chain.types';
import type { ExtraTargetOutcome } from './chain/chain-service';

/**
 * A live option chain on demand (2026-12-08), for checks that must not act on an old OI snapshot.
 * Resolved lazily by token (MarketHubModule imports MarketDataModule, so a direct injection would cycle).
 */
export const HUB_LIVE_CHAIN = 'HUB_LIVE_CHAIN';

export interface HubLiveChain {
  /** A chain built from broker quotes now (market open only); null when the hub is off, the market is closed or the build fails. */
  liveChain(underlying: string, expiry: string): Promise<HubChain | null>;
  /** Keep snapshotting this stock's chain every 3 minutes for the rest of the day. Never throws. */
  captureOptionChain(underlying: string): Promise<ExtraTargetOutcome>;
}

export function lookupHubLiveChain(moduleRef: Pick<ModuleRef, 'get'> | null | undefined): HubLiveChain | null {
  if (!moduleRef) return null;
  try {
    return moduleRef.get<HubLiveChain>(HUB_LIVE_CHAIN, { strict: false }) ?? null;
  } catch {
    return null;
  }
}
