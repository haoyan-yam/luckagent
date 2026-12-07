import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Poll a fetcher on an interval. Pauses while the tab is hidden; tracks
 * consecutive failures so the caller can surface a "连接中断" banner.
 *
 * Only the response of the most recently STARTED request is applied, and a
 * change of `deps` clears the previous data at once. Before, a slow response
 * for the previous deps (e.g. the run you just navigated away from) could land
 * after the new one, so the page showed — and acted on — the wrong run.
 */
export function usePoll<T>(fetcher: () => Promise<T>, intervalMs: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failCount, setFailCount] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seqRef = useRef(0);

  const tick = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const result = await fetcherRef.current();
      if (seq !== seqRef.current) return; // a newer request superseded this one
      setData(result);
      setError(null);
      setFailCount(0);
    } catch (err: any) {
      if (seq !== seqRef.current) return;
      setError(err?.message || '请求失败');
      setFailCount((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    // New deps: drop the old data so nothing acts on it while the new loads.
    setData(null);
    setError(null);
    setFailCount(0);
    void tick();
    const timer = setInterval(() => {
      if (!document.hidden) void tick();
    }, intervalMs);
    return () => {
      clearInterval(timer);
      // Invalidate anything still in flight for these deps. Reading the ref's
      // CURRENT value at cleanup time is the point here (not a DOM ref).
      // eslint-disable-next-line react-hooks/exhaustive-deps
      seqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, ...deps]);

  return { data, error, failCount, refresh: tick };
}
