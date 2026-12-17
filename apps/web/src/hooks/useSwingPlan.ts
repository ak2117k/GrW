import { useEffect, useState } from 'react';
import { getSwingPlan, type SwingPlanOverview } from '../services/swingPlan';

/** The swing plan, refreshed once a minute: it only changes after the evening job. */
export function useSwingPlan() {
  const [data, setData] = useState<SwingPlanOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      getSwingPlan().then(
        (d) => {
          setData(d);
          setError(null);
        },
        (err) => setError(err instanceof Error ? err.message : 'Could not load the swing plan'),
      );
    void load();
    const t = window.setInterval(load, 60_000);
    return () => window.clearInterval(t);
  }, []);

  return { data, error };
}
