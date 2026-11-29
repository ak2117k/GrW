import { RecentLogBuffer, RecordingConsoleLogger, redactLogLine, RECENT_LOG_CAPACITY, RECENT_LOG_LINE_MAX } from './recent-log-buffer';

describe('redactLogLine', () => {
  it('masks a Bearer token', () => {
    const out = redactLogLine('call failed: Authorization: Bearer abc');
    expect(out).not.toContain('abc');
    expect(out).toContain('Bearer <redacted>');
  });

  it('masks token= and key= values and JSON secret keys', () => {
    const out = redactLogLine('GET /x?token=s3cr3t&api_key=k1 key=zz {"jwtToken":"eyJhbGciOi.payload.sig"}');
    expect(out).not.toMatch(/s3cr3t|k1|zz|eyJhbGciOi/);
    expect(out).toContain('token=<redacted>');
  });

  it('keeps an all-digit instrument token (evidence) but masks a digit pin', () => {
    expect(redactLogLine('stale feed token=26000')).toBe('stale feed token=26000');
    expect(redactLogLine('login pin=1234')).toBe('login pin=<redacted>');
  });
});

describe('RecentLogBuffer', () => {
  it('keeps only the last N lines, oldest first', () => {
    const b = new RecentLogBuffer(3, 400);
    for (let i = 1; i <= 5; i++) b.push('warn', `m${i}`, 'Ctx');
    expect(b.lines().map((l) => l.message)).toEqual(['m3', 'm4', 'm5']);
  });

  it('defaults to 2,000 lines of 400 chars', () => {
    expect(RECENT_LOG_CAPACITY).toBe(2000);
    expect(RECENT_LOG_LINE_MAX).toBe(400);
    const b = new RecentLogBuffer();
    b.push('error', 'x'.repeat(5000));
    expect(b.lines()[0].message.length).toBeLessThanOrEqual(400);
  });

  it('stores lines redacted', () => {
    const b = new RecentLogBuffer();
    b.push('error', 'upstream said Bearer abc', 'Http');
    expect(b.lines()[0].message).not.toContain('abc');
  });

  it('never throws on odd input (objects, errors, circular)', () => {
    const b = new RecentLogBuffer();
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(() => b.push('warn', circ)).not.toThrow();
    expect(() => b.push('error', new Error('boom'))).not.toThrow();
    expect(() => b.push('warn', undefined)).not.toThrow();
    expect(b.lines()).toHaveLength(3);
    expect(b.lines()[1].message).toContain('boom');
  });

  it('filters by any key on message or context (case/punctuation-insensitive), newest last, limited', () => {
    const b = new RecentLogBuffer();
    b.push('warn', 'feed stale', 'MarketDataGateway');
    b.push('warn', 'unrelated', 'Billing');
    b.push('error', 'hub-candle-fixup wrote 0 bars', 'Cron');
    b.push('warn', 'market-data again', 'X');
    expect(b.matching(['market-data'], 10).map((l) => l.message)).toEqual(['feed stale', 'market-data again']);
    expect(b.matching(['market-data', 'HubCandleFixup'], 2).map((l) => l.message)).toEqual(['hub-candle-fixup wrote 0 bars', 'market-data again']);
    expect(b.matching([], 10)).toEqual([]);
  });
});

describe('RecordingConsoleLogger', () => {
  it('records warn/error (not log) and still prints them', () => {
    const buffer = new RecentLogBuffer();
    const logger = new RecordingConsoleLogger(buffer);
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let printed = 0;
    try {
      logger.log('info line', 'Ctx');
      logger.warn('warn line', 'Ctx');
      logger.error('error line', 'stack...', 'Ctx');
      printed = err.mock.calls.length + out.mock.calls.length;
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(buffer.lines().map((l) => [l.level, l.message, l.context])).toEqual([
      ['warn', 'warn line', 'Ctx'],
      ['error', 'error line', 'Ctx'],
    ]);
    expect(printed).toBeGreaterThanOrEqual(3);
  });

  it('a broken buffer never breaks logging', () => {
    const broken = { push: () => { throw new Error('buffer down'); } } as unknown as RecentLogBuffer;
    const logger = new RecordingConsoleLogger(broken);
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(() => logger.warn('still printed')).not.toThrow();
      expect(() => logger.error('still printed')).not.toThrow();
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });
});
