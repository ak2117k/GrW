import { MARKET_READ_FIELD_LINE, MARKET_READ_LINES, MARKET_READ_VERSION_SUFFIX, sentinelPromptVersion, sentinelSystemPrompt } from './sentinel-system-prompt';

describe('correctness review F2/F3: flow.oiRead + indicators prompt lines (SENTINEL_MARKET_READ)', () => {
  const base = { cues: true, triggers: false, discipline: true, news: true } as const;
  it('off: the prompt is exactly the prompt without the switch', () => {
    expect(sentinelSystemPrompt({ ...base, marketRead: false })).toBe(sentinelSystemPrompt(base));
  });
  it('on: adds the field line and both reading lines, and nothing else', () => {
    const on = sentinelSystemPrompt({ ...base, marketRead: true });
    expect(on).toContain(MARKET_READ_FIELD_LINE);
    expect(on).toContain(MARKET_READ_LINES);
    expect(on.replace(MARKET_READ_FIELD_LINE, '').replace(MARKET_READ_LINES, '')).toBe(sentinelSystemPrompt(base));
  });
  it('F9: the indicators lines name no 3m frame (15m is the smallest) and say four timeframes', () => {
    expect(MARKET_READ_LINES).not.toMatch(/\b3m\b/);
    expect(MARKET_READ_FIELD_LINE).not.toMatch(/\b3m\b/);
    expect(MARKET_READ_LINES).toContain('15m, 30m, 1h and 1d');
    expect(MARKET_READ_FIELD_LINE).toContain('four timeframes');
  });
  it('F9: the market-read text is stamped (+r2) only when it is rendered', () => {
    expect(MARKET_READ_VERSION_SUFFIX).toBe('+r2');
    expect(sentinelPromptVersion({ ...base, marketRead: false })).toBe(sentinelPromptVersion(base));
    expect(sentinelPromptVersion({ ...base, marketRead: true })).toBe(`${sentinelPromptVersion(base)}+r2`);
    expect(sentinelPromptVersion({ ...base, marketRead: true, authority: true })).toBe(`${sentinelPromptVersion(base)}+r2+x1`);
  });
});
