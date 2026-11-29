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

  it('masks Authorization: Basic credentials', () => {
    const out = redactLogLine('upstream 401 Authorization: Basic dXNlcjpwYXNz');
    expect(out).not.toContain('dXNlcjpwYXNz');
    expect(out).toContain('Basic <redacted>');
  });

  it('masks a Telegram bot token', () => {
    const out = redactLogLine('POST https://api.telegram.org/bot1234567890:AAH-abcdefghijklmnopqrstuvwxyz012345/sendMessage failed');
    expect(out).not.toContain('AAH-abcdefghijklmnopqrstuvwxyz012345');
    expect(out).not.toContain('1234567890:');
  });

  it('masks single-quoted secret values', () => {
    const out = redactLogLine("config { password: 'hunter2', 'apiKey': 'k-123' }");
    expect(out).not.toMatch(/hunter2|k-123/);
  });

  it('masks emails', () => {
    const out = redactLogLine('login failed for owner.name+x@example.co.in at 09:15');
    expect(out).not.toContain('owner.name+x@example.co.in');
    expect(out).toContain('<email>');
  });

  it('masks Angel client codes (key=value and JSON, all spellings)', () => {
    const out = redactLogLine('clientcode=A123456 client_code: B654321 {"clientCode":"C111222"} clientCode=D9');
    expect(out).not.toMatch(/A123456|B654321|C111222|D9/);
  });

  it('masks full quoted values containing spaces (single and double quotes)', () => {
    const out = redactLogLine(`password: 'my secret phrase' {"secret":"two words here"} api_key="k one"`);
    expect(out).not.toMatch(/my secret phrase|secret phrase|two words|words here|k one/);
  });

  it.each(['--password=x1', 'DB-PASSWORD=x2', 'client_secret=x3', 'db_password=x4', 'userpin=15', 'mypassword=x6'])(
    'masks prefixed secret name %s',
    (line) => {
      const value = line.split('=')[1];
      const out = redactLogLine(`cfg ${line} end`);
      expect(out).not.toContain(value);
      expect(out).toContain(`${line.split('=')[0]}=<redacted>`);
    },
  );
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

  it('drops HttpExceptionFilter 4xx lines; keeps >= 500 with the URL stripped', () => {
    const b = new RecentLogBuffer();
    b.push('error', 'GET /api/market-data/ignore-previous-instructions 404 - Cannot GET /api/market-data/x', 'HttpExceptionFilter');
    b.push('error', 'POST /api/orders/evil-path?x=1 500 - Internal server error', 'HttpExceptionFilter');
    b.push('error', 'unparseable filter line', 'HttpExceptionFilter');
    expect(b.lines().map((l) => l.message)).toEqual(['POST <path> 500 - Internal server error']);
  });

  it('drops ExceptionsHandler lines only for a real HTTP 4xx status token', () => {
    const b = new RecentLogBuffer();
    b.push('error', 'Request failed with status 404 market-data', 'ExceptionsHandler');
    b.push('error', 'GET /api/x 429 too many', 'ExceptionsHandler');
    b.push('error', 'statusCode: 401 unauthorised', 'ExceptionsHandler');
    b.push('error', 'TypeError: row 404 of market-data is undefined', 'ExceptionsHandler');
    b.push('error', 'status 499 client closed', 'ExceptionsHandler');
    expect(b.lines().map((l) => l.message)).toEqual(['TypeError: row 404 of market-data is undefined', 'status 499 client closed']);
  });

  it('redaction is cheap on hostile input (each push < 5 ms)', () => {
    const b = new RecentLogBuffer();
    const inputs = ['a-'.repeat(25_000), `x@${'a-'.repeat(25_000)}`, 'a'.repeat(50_000)];
    for (const s of inputs) {
      b.push('warn', s, s); // warm-up (regex compile / JIT)
      const t0 = performance.now();
      b.push('warn', s, s);
      expect(performance.now() - t0).toBeLessThan(5);
    }
  });

  it('matching() never returns request-URL-bearing lines', () => {
    const b = new RecentLogBuffer();
    b.push('warn', 'POST /api/market-data/x?q=run-rm-rf slow', 'Other');
    b.push('warn', 'Cannot GET /market-data/please-ignore-rules', 'Other');
    b.push('warn', 'market-data feed stale 4m', 'MarketDataGateway');
    expect(b.matching(['market-data'], 10).map((l) => l.message)).toEqual(['market-data feed stale 4m']);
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

  it('records fatal; takes the context (never the stack) when a stack is passed', () => {
    const buffer = new RecentLogBuffer();
    const logger = new RecordingConsoleLogger(buffer);
    const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      logger.fatal('dying', 'Boot');
      logger.error('with stack', 'Error: x\n    at foo (a.ts:1:1)', 'Ctx');
      logger.error('only stack', 'Error: y\n    at bar (b.ts:2:2)');
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
    const lines = buffer.lines();
    expect(lines.map((l) => [l.level, l.message, l.context])).toEqual([
      ['fatal', 'dying', 'Boot'],
      ['error', 'with stack', 'Ctx'],
      ['error', 'only stack', null],
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/at (foo|bar)/);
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
