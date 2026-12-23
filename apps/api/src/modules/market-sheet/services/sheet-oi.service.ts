import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { istYmd } from '../../market-cues/fetchers/ist-dates';
import { lookupHubLiveChain } from '../../market-hub/hub-live-chain';
import type { HubChain } from '../../market-hub/chain/chain.types';
import { istDayStart } from '../../signal-trader/domain/execution';
import { chainBlockValue, mcxChainSnapshot, mcxExpiryOrder, type McxChainInput } from '../../signal-trader/domain/mcx-chain';
import { SignalTraderRepository } from '../../signal-trader/repositories/signal-trader.repository';

/** The hub stores its chains every 3 minutes: up to this age a stored one is as good as a fresh one. */
const FRESH_MIN = 10;
/** A held option is stored on its own; fewer strikes than this is not a chain. */
const MIN_STRIKES = 5;
const FETCH_MS = 5_000;

type OiValue = { status: 'present'; from: 'stored' | 'fetched'; strikes: number } & ReturnType<typeof chainBlockValue>;
export type SheetOi = OiValue | { status: 'none' | 'unavailable'; reason: string };

/**
 * OI for the market sheet, NSE / BSE / MCX alike (2026-12-23). The signal judge reads mbm_chain_snapshots, which has no
 * SENSEX and few stocks, while the hub already stores SENSEX and its other chains in oi_snapshots: read those first, and
 * only when there is no recent one ask the hub for a chain from live quotes (not price history, so not throttled with it).
 */
@Injectable()
export class SheetOiService {
  constructor(
    private readonly repo: SignalTraderRepository,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Never throws. `none` = the instrument has no options, so there is no OI to miss. */
  async read(underlying: string, tradedExpiry: string | null, price: number | null, now: Date): Promise<SheetOi> {
    const name = underlying.trim().toUpperCase();
    try {
      const expiries = await this.repo.optionExpiries(name, istDayStart(now));
      if (!expiries.length) return { status: 'none', reason: `${name} has no listed options` };
      const order = mcxExpiryOrder(expiries, istYmd(now), tradedExpiry);

      let older: OiValue | null = null;
      for (const expiry of order) {
        const contracts = await this.repo.optionContracts(name, expiry);
        const cap = await this.repo.latestOiCapture(contracts.map((c) => c.instrumentId), istDayStart(now));
        const v = cap && value({ underlying: name, expiry, capturedAt: cap.at, contracts, rows: cap.rows, futBar: price }, 'stored', now);
        if (v && v.ageMin <= FRESH_MIN) return v;
        older ??= v;
      }

      const live = await this.fetch(name, order[0]);
      const fetched = live.chain && value(fromHub(live.chain, name, order[0], price), 'fetched', now);
      return fetched ?? older ?? { status: 'unavailable', reason: `no OI stored today for ${name}; ${live.miss ?? 'the live chain has too few strikes'}` };
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async fetch(name: string, expiry: string): Promise<{ chain: HubChain | null; miss?: string }> {
    const hub = lookupHubLiveChain(this.moduleRef);
    if (!hub) return { chain: null, miss: 'the market hub is not running' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<{ chain: null; miss: string }>((resolve) => {
      timer = setTimeout(() => resolve({ chain: null, miss: `the live chain timed out after ${FETCH_MS} ms` }), FETCH_MS);
    });
    const read = hub.liveChain(name, expiry).then((chain) => ({ chain, ...(chain ? {} : { miss: 'the broker gave no live chain (or the market is closed)' }) }));
    return Promise.race([read, limit]).finally(() => clearTimeout(timer));
  }
}

/** PCR, walls and max pain by the same calculator the judge's chain block uses. Null = not a usable chain. */
function value(input: McxChainInput, from: OiValue['from'], now: Date): OiValue | null {
  const r = mcxChainSnapshot(input);
  return r.ok && r.strikes >= MIN_STRIKES ? { status: 'present', from, strikes: r.strikes, ...chainBlockValue(r.row, now) } : null;
}

function fromHub(chain: HubChain, underlying: string, expiry: string, price: number | null): McxChainInput {
  const legs = chain.entries.flatMap((e) =>
    (['CE', 'PE'] as const).flatMap((optionType) => {
      const d = optionType === 'CE' ? e.ceData : e.peData;
      return d ? [{ instrumentId: `${e.strikePrice}:${optionType}`, strike: e.strikePrice, optionType, oi: d.oi, oiChange: d.oiChange, volume: d.volume, ltp: d.ltp }] : [];
    }),
  );
  return { underlying, expiry, capturedAt: new Date(chain.at), contracts: legs, rows: legs, futBar: chain.spot ?? price };
}
