// caas/dashboard/src/hooks/useFetch.js
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Hook mínimo de fetch con estados loading/error/data y cancelación.
 * `fn` debe ser estable o pasarse en deps.
 */
export function useFetch(fn, deps = []) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);

  const run = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fn();
      if (alive.current) setData(res);
      return res;
    } catch (err) {
      if (alive.current) setError(err);
      return null;
    } finally {
      if (alive.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    alive.current = true;
    run();
    return () => {
      alive.current = false;
    };
  }, [run]);

  return { data, error, loading, reload: run, setData };
}
