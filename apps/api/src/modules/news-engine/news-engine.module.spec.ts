import { NEWS_DESK_MODE, NEWS_ENGINE_MODE } from './news-engine.tokens';
import { newsDeskModeProvider, newsEngineModeProvider } from './news-engine.module';

describe('NewsEngineModule flag', () => {
  const saved = process.env.NEWS_ENGINE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NEWS_ENGINE;
    else process.env.NEWS_ENGINE = saved;
  });
  const mode = () => (newsEngineModeProvider as { provide: string; useFactory: () => string }).useFactory();

  it('provides NEWS_ENGINE_MODE', () => {
    expect((newsEngineModeProvider as { provide: string }).provide).toBe(NEWS_ENGINE_MODE);
  });

  it('is off when NEWS_ENGINE is unset or unknown', () => {
    delete process.env.NEWS_ENGINE;
    expect(mode()).toBe('off');
    process.env.NEWS_ENGINE = 'yes';
    expect(mode()).toBe('off');
  });

  it('reads shadow / on', () => {
    process.env.NEWS_ENGINE = 'shadow';
    expect(mode()).toBe('shadow');
    process.env.NEWS_ENGINE = 'on';
    expect(mode()).toBe('on');
  });
});

describe('NEWS_DESK flag (final fix I1)', () => {
  const saved = process.env.NEWS_DESK;
  afterEach(() => {
    if (saved === undefined) delete process.env.NEWS_DESK;
    else process.env.NEWS_DESK = saved;
  });
  const desk = () => (newsDeskModeProvider as { provide: string; useFactory: () => string }).useFactory();

  it('provides NEWS_DESK_MODE', () => {
    expect((newsDeskModeProvider as { provide: string }).provide).toBe(NEWS_DESK_MODE);
  });

  it('is off when NEWS_DESK is unset or unknown; on only for on', () => {
    delete process.env.NEWS_DESK;
    expect(desk()).toBe('off');
    process.env.NEWS_DESK = 'shadow';
    expect(desk()).toBe('off');
    process.env.NEWS_DESK = 'On';
    expect(desk()).toBe('on');
  });
});
