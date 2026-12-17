import { stepTrade } from './exits';

const bar = (b: { o: number; l: number; c: number }) => b;

describe('stepTrade', () => {
  it('sells at the open when it opens below the stop', () => expect(stepTrade({ buy: 100, day: 1 }, bar({ o: 75, l: 74, c: 76 }), false).exit).toEqual({ price: 75, reason: 'STOP' }));
  it('can be stopped on the buy day, at the stop price', () => expect(stepTrade({ buy: 100, day: 0 }, bar({ o: 100, l: 79, c: 90 }), true).exit).toEqual({ price: 80, reason: 'STOP' }));
  it('sells at the close of day 120', () => expect(stepTrade({ buy: 100, day: 119 }, bar({ o: 110, l: 108, c: 112 }), false).exit).toEqual({ price: 112, reason: 'DAY_120' }));
  it('holds on day 119', () => expect(stepTrade({ buy: 100, day: 118 }, bar({ o: 110, l: 108, c: 112 }), false)).toEqual({ exit: null, day: 119 }));
  it('uses the stop, not the close, when both happen on day 120', () => expect(stepTrade({ buy: 100, day: 119 }, bar({ o: 90, l: 80, c: 95 }), false).exit).toEqual({ price: 80, reason: 'STOP' }));
});
