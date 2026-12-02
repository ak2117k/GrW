import { planVenue } from './plan-venue';

describe('planVenue', () => {
  it("the underlying's line first, then the contract's", () => {
    expect(planVenue({ underlying: 'GOLD', body: { underlyingRef: { exchange: 'mcx' }, contract: { exchange: 'NFO' } } })).toBe('MCX');
    expect(planVenue({ underlying: 'NIFTY', body: { underlyingRef: null, contract: { exchange: 'NFO' } } })).toBe('NFO');
  });

  it('with neither resolved, an MCX underlying name (main or mini) is MCX, anything else NSE', () => {
    expect(planVenue({ underlying: 'CRUDEOIL', body: { underlyingRef: null, contract: null } })).toBe('MCX');
    expect(planVenue({ underlying: ' goldm ', body: null })).toBe('MCX');
    expect(planVenue({ underlying: 'NATGASMINI', body: { underlyingRef: { exchange: '' }, contract: { exchange: '' } } })).toBe('MCX');
    expect(planVenue({ underlying: 'RELIANCE', body: null })).toBe('NSE');
    expect(planVenue({ underlying: null, body: undefined })).toBe('NSE');
  });
});
