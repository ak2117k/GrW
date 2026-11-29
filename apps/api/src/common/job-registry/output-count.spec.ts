import { markRunnerEntered, reportOutput, runInOutputScope, type RunScope } from './output-count';

describe('reportOutput', () => {
  it('is a no-op outside a recorded run', () => {
    expect(() => reportOutput(5)).not.toThrow();
    expect(() => markRunnerEntered()).not.toThrow();
  });

  it('sets the count on the current scope across awaits; last call wins', async () => {
    const scope: RunScope = {};
    await runInOutputScope(scope, async () => {
      reportOutput(2);
      await new Promise((r) => setImmediate(r));
      reportOutput(7);
    });
    expect(scope.outputCount).toBe(7);
  });

  it('ignores bad values and rounds fractions', () => {
    const scope: RunScope = {};
    runInOutputScope(scope, () => {
      reportOutput(3.6);
      reportOutput(Number.NaN);
      reportOutput(-1);
      reportOutput(Infinity);
    });
    expect(scope.outputCount).toBe(4);
  });

  it('a nested scope keeps its own count', async () => {
    const outer: RunScope = {};
    const inner: RunScope = {};
    await runInOutputScope(outer, async () => {
      markRunnerEntered();
      await runInOutputScope(inner, async () => reportOutput(3));
    });
    expect(outer).toEqual({ runnerEntered: true });
    expect(inner).toEqual({ outputCount: 3 });
  });

  it('returns the wrapped function result unchanged', () => {
    expect(runInOutputScope({}, () => 42)).toBe(42);
  });
});
