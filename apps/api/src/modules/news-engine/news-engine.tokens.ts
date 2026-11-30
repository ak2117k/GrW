/**
 * News engine DI tokens. The canonical sibling-service tokens live in domain/news-engine.types.ts (binding names);
 * re-exported here so modules can import tokens without the domain types.
 */
export {
  NEWS_THREADER,
  NEWS_CORROBORATOR,
  NEWS_MARKET_CHECK,
  NEWS_HISTORY,
  NEWS_THREAD_AGENT,
  NEWS_GRADER,
  NEWS_KIND_STATUS,
} from './domain/news-engine.types';

/** The parsed NEWS_ENGINE flag (NewsEngineMode), provided by NewsEngineModule. */
export const NEWS_ENGINE_MODE = 'NEWS_ENGINE_MODE';

/** The parsed NEWS_DESK flag (NewsDeskMode), provided by NewsEngineModule (final fix I1). */
export const NEWS_DESK_MODE = 'NEWS_DESK_MODE';

/**
 * The grading price lines (CandleGradeMarket.recentlyPriced) for the thread agent's data reader (final fix I4). A
 * string token, not the class: the class is not yet defined when the agent's decorators run (module import cycle).
 */
export const NEWS_PRICE_LINES = 'NEWS_PRICE_LINES';
