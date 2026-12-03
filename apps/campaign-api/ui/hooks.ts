import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';

export const POLL_MS = 5000;

/**
 * Runs load() now, then every everyMs while the tab is visible, and right away when the tab
 * comes back. Reports when it last succeeded and the latest error; a 401 signs the user out.
 * A slow request never overlaps the next one.
 */
export function usePoll(
  load: () => Promise<void>,
  deps: unknown[],
  opts: { onSignedOut: () => void; everyMs?: number },
) {
  const saved = useRef({ load, onSignedOut: opts.onSignedOut });
  saved.current = { load, onSignedOut: opts.onSignedOut };
  const busy = useRef(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      await saved.current.load();
      setUpdatedAt(Date.now());
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) saved.current.onSignedOut();
      else setError((err as Error).message);
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    setUpdatedAt(null);
    setError('');
    void refresh();
    const tick = () => document.visibilityState === 'visible' && void refresh();
    const timer = setInterval(tick, opts.everyMs ?? POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { refresh, updatedAt, error };
}

/** The current time, re-rendering every intervalMs (for "updated 3 s ago" and the ruler). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
