import { Inject, Logger, Module, type OnModuleInit, type Provider } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { newsEngineModeFrom, type NewsEngineMode } from './domain/news-engine.types';
import { NEWS_ENGINE_MODE } from './news-engine.tokens';
import { NewsEngineRepository } from './repositories/news-engine.repository';

/** NEWS_ENGINE parsed once at boot (unset / unknown → off). */
export const newsEngineModeProvider: Provider = {
  provide: NEWS_ENGINE_MODE,
  useFactory: (): NewsEngineMode => newsEngineModeFrom(process.env.NEWS_ENGINE),
};

/**
 * News engine (2026-11-29, docs/superpowers/specs/2026-11-29-news-engine-design.md, plan
 * docs/superpowers/plans/2026-11-29-news-engine.md): story threads with corroboration, event link, market check and
 * history feed an AI view with a probability per tradeable underlying; every view is graded at its horizon end and
 * each kind of news earns context → paper → live by evidence.
 *
 * NEWS_ENGINE = off (default) | shadow | on.
 *  - off: nothing runs — no cron, no AI call, no desk block, no row written.
 *  - shadow: threads, views, grading, calibration, desk `news` block as context, event-risk shadow — no trades.
 *  - on: shadow + paper trades for kinds in `paper`, live eligibility for kinds in `live`.
 *
 * Task 1 shell: the flag and the repository only. Services (threader, corroborator, market check, history, thread
 * agent, grader, kind status, desk provider, sentinel wake, controllers) are wired by Task 10; every scheduled one
 * must be a null provider when the mode is `off` (ops-manager pattern) so the scheduler mounts nothing.
 */
@Module({
  imports: [PrismaModule],
  providers: [newsEngineModeProvider, NewsEngineRepository],
  exports: [NEWS_ENGINE_MODE, NewsEngineRepository],
})
export class NewsEngineModule implements OnModuleInit {
  private readonly logger = new Logger(NewsEngineModule.name);

  constructor(@Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode) {}

  onModuleInit(): void {
    this.logger.log(
      `NEWS_ENGINE=${this.mode}: ${this.mode === 'off' ? 'nothing runs' : this.mode === 'shadow' ? 'threads, views and grading as context only, no trades' : 'shadow + paper/live by kind'}`,
    );
  }
}
