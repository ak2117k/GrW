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
