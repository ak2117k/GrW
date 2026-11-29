import { ENGINE_NEWS_UNIVERSE, RELEVANT_AT, relevanceOf } from './relevance';

const ctx = { fno: new Set(['RELIANCE', 'TATAMOTORS', 'DIXON', 'ABCAPITAL']), held: new Set(['DIXON', 'NIFTY']) };
const r = (o: Partial<Parameters<typeof relevanceOf>[0]>) => relevanceOf({ instruments: [], indices: [], text: '', sourceCount: 1, ...o }, ctx);

describe('relevance', () => {
  it('held symbol is fully relevant', () => {
    expect(r({ instruments: ['DIXON'] })).toMatchObject({ score: 1 });
    expect(r({ instruments: ['DIXON'] }).reasons[0]).toBe('held:DIXON');
  });

  it('F&O stock alone is relevant; a non-F&O small cap is not', () => {
    expect(r({ instruments: ['ABCAPITAL'] }).score).toBeGreaterThanOrEqual(RELEVANT_AT);
    expect(r({ instruments: ['VIJIFIN'] }).score).toBe(0);
  });

  it('heavyweights, index tags and macro add up (capped at 1)', () => {
    expect(r({ instruments: ['RELIANCE'] }).score).toBe(1);
    expect(r({ text: 'Rupee falls to record low as crude surges' })).toMatchObject({ score: 0.5 });
    expect(r({ text: 'RBI keeps repo rate unchanged' }).reasons).toContain('macro:rbi');
    expect(r({ indices: ['NIFTY'] }).score).toBe(1); // index + held NIFTY
    expect(r({ indices: ['BANKNIFTY'] }).score).toBe(0.5);
  });

  it('coverage adds a little', () => {
    expect(r({ instruments: ['ABCAPITAL'], sourceCount: 3 }).score).toBe(0.5);
  });
});

describe('relevance — entry-engine MCX universe (2026-11-29)', () => {
  const uctx = { ...ctx, universe: ENGINE_NEWS_UNIVERSE };
  const ru = (o: Partial<Parameters<typeof relevanceOf>[0]>) => relevanceOf({ instruments: [], indices: [], text: '', sourceCount: 1, ...o }, uctx);

  it('the universe map is the MCX underlyings of ENGINE_UNIVERSE plus their aliases, nothing else', () => {
    expect(Object.fromEntries(ENGINE_NEWS_UNIVERSE)).toEqual({
      CRUDEOIL: 'CRUDEOIL', CRUDEOILM: 'CRUDEOIL', GOLD: 'GOLD', GOLDM: 'GOLD', SILVER: 'SILVER', SILVERM: 'SILVER',
      NATURALGAS: 'NATURALGAS', NATGASMINI: 'NATURALGAS',
    });
  });

  // The four prod natural-gas price stories (10-25 Nov) that scored 0 and were never read by the model,
  // with the instruments the tagger stored on their clusters.
  it.each([
    ['Natural gas surges 8% as record short position unwinds on cooler forecasts', ['NATURAL', 'NATURALGAS']],
    ['UBS cuts U.S. natural gas price forecasts as supply set to outpace demand in 2027', ['NATURALGAS']],
    ['Natural gas prices fall as mild HDD readings weigh on heating demand outlook', ['NATURAL', 'NATURALGAS']],
    ['European natural gas prices drop amid forecasts for milder temperatures', ['NATURALGAS']],
  ])('prod story "%s" now clears the bar', (headline, instruments) => {
    expect(r({ instruments, text: headline }).score).toBe(0); // before: no weight for MCX underlyings
    const got = ru({ instruments, text: headline });
    expect(got.score).toBeGreaterThanOrEqual(RELEVANT_AT);
    expect(got.reasons).toContain('universe:NATURALGAS');
  });

  it('an alias counts for its underlying, once per underlying', () => {
    expect(ru({ instruments: ['GOLDM', 'GOLD', 'SILVERM'] })).toMatchObject({ score: 0.5, reasons: ['universe:GOLD,SILVER'] });
    expect(ru({ instruments: ['NATGASMINI'] }).reasons).toEqual(['universe:NATURALGAS']);
  });

  it('index underlyings and stocks get no universe weight', () => {
    expect(ru({ instruments: ['VIJIFIN', 'BANKNIFTY'] }).score).toBe(0);
  });
});
