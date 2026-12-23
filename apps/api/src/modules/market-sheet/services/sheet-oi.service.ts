import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { OptionsChainEntry } from '@td/shared/types';
import { istYmd } from '../../market-cues/fetchers/ist-dates';
import { lookupHubLiveChain } from '../../market-hub/hub-live-chain';
import { istDayStart } from '../../signal-trader/domain/execution';
import { NseOptionsChainService } from '../../options-chain/services/nse-options-chain.service';
import { chainBlockValue, mcxChainSnapshot, mcxExpiryOrder, type McxChainInput } from '../../signal-trader/domain/mcx-chain';
import { SignalTraderRepository } from '../../signal-trader/repositories/signal-trader.repository';

/** The hub stores its chains every 3 minutes: up to this age a stored one is as good as a fresh one. */
const FRESH_MIN = 10;
/** A held option is stored on its own; fewer strikes than this is not a chain. */
const MIN_STRIKES = 5;
/** The broker's and NSE's limit each. */
const FETCH_MS = 4_000;

type OiValue = { status: 'present'; from: 'stored' | 'fetched' | 'nse'; strikes: number } & ReturnType<typeof chainBlockValue>;
export type SheetOi = OiValue | { status: 'none' | 'unavailable'; reason: string };

/**
 * OI for the market sheet, NSE / BSE / MCX alike (2026-12-23). The signal judge reads mbm_chain_snapshots, which has no
 * SENSEX and few stocks, while the hub already stores SENSEX and its other chains in oi_snapshots: read those first, and
 * only when there is no recent one ask the hub for a chain from live quotes (not price history, so not throttled with it),
 * and last NSE's own chain (NSE stocks and indices only). `from` says which. NSE counts OI in lots and the broker in
 * shares: only ratios and strikes are carried, never a raw OI figure.
 */
@Injectable()
export class SheetOiService {
  constructor(
    private readonly repo: SignalTraderRepository,
    private readonly moduleRef: ModuleRef,
    private readonly nse: NseOptionsChainService,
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

      const hub = lookupHubLiveChain(this.moduleRef);
      const live = await inTime(hub?.liveChain(name, order[0]));
      const fetched = live && value(fromEntries(live.entries, live.at, name, order[0], live.spot ?? price), 'fetched', now);
      if (fetched) return fetched;

      const nse = await this.fromNse(name, order[0], price, now);
      // Outside market hours NSE answers with the last session's chain, so its own time decides.
      const best = nse && older ? (nse.ageMin < older.ageMin ? nse : older) : nse ?? older;
      return best ?? { status: 'unavailable', reason: `no OI for ${name}: none stored today, and neither the broker nor NSE gave a usable chain in time` };
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async fromNse(name: string, expiry: string, price: number | null, now: Date): Promise<OiValue | null> {
    // SENSEX (BSE) and commodities (MCX) are not on NSE.
    if ((await this.repo.nearestFuture(name, istDayStart(now)))?.exchange !== 'NFO') return null;
    const r = await inTime(this.nse.getChain(name, expiry));
    return r?.at ? value(fromEntries(r.chain, r.at.getTime(), name, expiry, r.spotPrice || price), 'nse', now) : null;
  }
}

/** The answer, or null when there is none within FETCH_MS. */
async function inTime<T>(work: Promise<T | null> | undefined): Promise<T | null> {
  if (!work) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FETCH_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** PCR, walls and max pain by the same calculator the judge's chain block uses. Null = not a usable chain. */
function value(input: McxChainInput, from: OiValue['from'], now: Date): OiValue | null {
  const r = mcxChainSnapshot(input);
  return r.ok && r.strikes >= MIN_STRIKES ? { status: 'present', from, strikes: r.strikes, ...chainBlockValue(r.row, now) } : null;
}

function fromEntries(entries: readonly OptionsChainEntry[], at: number, underlying: string, expiry: string, price: number | null): McxChainInput {
  const legs = entries.flatMap((e) =>
    (['CE', 'PE'] as const).flatMap((optionType) => {
      const d = optionType === 'CE' ? e.ceData : e.peData;
      return d ? [{ instrumentId: `${e.strikePrice}:${optionType}`, strike: e.strikePrice, optionType, oi: d.oi, oiChange: d.oiChange, volume: d.volume, ltp: d.ltp }] : [];
    }),
  );
  return { underlying, expiry, capturedAt: new Date(at), contracts: legs, rows: legs, futBar: price };
}
