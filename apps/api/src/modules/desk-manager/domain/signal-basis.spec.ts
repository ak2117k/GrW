import type { DeskPacket, Proposal } from './desk.types';
import { signalRefusal, signalsOnlyOn } from './signal-basis';

const prop = (kind: Proposal['kind'], detail: Record<string, unknown>, underlying: string | null = 'CRUDEOIL'): Proposal => ({ ref: 'x:1', kind, at: '', underlying, text: '', detail });
const packet = (...value: Proposal[]) => ({ proposals: { status: 'present', source: 't', value } }) as unknown as DeskPacket;
const open = (side: 'BUY_CE' | 'BUY_PE' | 'BUY_FUT' = 'BUY_CE', proposalRef: string | null = 'x:1', underlying = 'CRUDEOILM') => ({ side, proposalRef, underlying });
const plan = (tradingsymbol: string, side = 'BUY') => ({ decision: 'PAPER', plan: { tradingsymbol, side } });

describe('signalRefusal', () => {
  it.each<[string, Proposal, 'BUY_CE' | 'BUY_PE']>([
    ['engine ENTER_CE', prop('engine', { action: 'ENTER_CE' }), 'BUY_CE'],
    ['engine ENTER_PE', prop('engine', { action: 'ENTER_PE' }), 'BUY_PE'],
    ['a channel CALL to buy a PE', prop('reading', { kind: 'CALL', call: { side: 'BUY', optionType: 'PE' } }), 'BUY_PE'],
    ['a channel CALL to buy the future', prop('reading', { kind: 'CALL', call: { side: 'BUY', optionType: null } }), 'BUY_CE'],
    ['an AI setup', prop('setup', { status: 'WATCHING', setup: { side: 'BUY', instrument: { optionType: 'CE' } } }), 'BUY_CE'],
    ['a judged signal', prop('signal_decision', plan('CRUDEOIL15JAN277600PE')), 'BUY_PE'],
  ])('%s is a signal, on the mini too, and never for the other side', (_n, p, side) => {
    expect(signalRefusal(open(side), packet(p))).toBeNull();
    expect(signalRefusal(open(side === 'BUY_CE' ? 'BUY_PE' : 'BUY_CE'), packet(p))).toMatch(/other way/);
  });

  it.each<[string, Proposal, RegExp]>([
    ['a channel UPDATE ("target done")', prop('reading', { kind: 'UPDATE', call: { side: 'BUY', optionType: 'CE' } }), /not a CALL/],
    ['engine NO_TRADE', prop('engine', { action: 'NO_TRADE' }), /not ENTER/],
    ['a skipped signal', prop('signal_decision', { ...plan('X7600CE'), decision: 'SKIP' }), /skipped/],
    ['a setup without a plan', prop('setup', { status: 'SKIPPED', setup: null }), /no plan/],
    ['news', prop('news', {}), /not an entry signal/],
    ['another underlying', prop('engine', { action: 'ENTER_CE' }, 'GOLD'), /on GOLD/],
    ['no underlying', prop('engine', { action: 'ENTER_CE' }, null), /no underlying/],
    ['an unreadable side', prop('reading', { kind: 'CALL', call: {} }), /cannot be read/],
  ])('%s is refused', (_n, p, why) => expect(signalRefusal(open(), packet(p))).toMatch(why));

  it('its own idea, an event key or an unknown ref is refused', () => {
    expect(signalRefusal(open('BUY_CE', null), packet())).toMatch(/no signal behind it/);
    expect(signalRefusal(open('BUY_CE', 'news_high:abc'), packet(prop('engine', { action: 'ENTER_CE' })))).toMatch(/not in the packet/);
    expect(signalRefusal(open(), null)).toMatch(/not in the packet/);
  });

  it('off unless DESK_SIGNALS_ONLY=on', () => expect([signalsOnlyOn({}), signalsOnlyOn({ DESK_SIGNALS_ONLY: 'yes' }), signalsOnlyOn({ DESK_SIGNALS_ONLY: ' ON ' })]).toEqual([false, false, true]));
});
