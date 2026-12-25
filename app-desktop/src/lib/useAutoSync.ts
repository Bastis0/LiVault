// Runs a sync by itself while the app is connected: once shortly after start (always),
// then every `minutes` (unless that is off), and as a catch-up when the window/app comes back to the
// front (phones freeze timers in the background). Unreachable servers are no
// reason to nag: the caller's `run(true)` is silent about failures.
import { useEffect, useRef } from 'react';
import type { AutoSyncMinutes } from './settings';

const START_DELAY_MS = 1000;

export function useAutoSync(opts: {
  /** Connected (token and server URL present). */
  enabled: boolean;
  minutes: AutoSyncMinutes;
  /** An edit dialog is open: syncing underneath it could surprise the user, so wait. */
  blocked: boolean;
  run: () => Promise<void>;
}): void {
  const { enabled, minutes, blocked } = opts;
  const run = useRef(opts.run);
  run.current = opts.run;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const skipped = useRef(false);
  const lastRun = useRef(0);

  const tick = useRef(async () => {});
  tick.current = async () => {
    if (blockedRef.current) {
      skipped.current = true;
      return;
    }
    skipped.current = false;
    lastRun.current = Date.now();
    await run.current();
  };

  // Start sync and periodic sync.
  useEffect(() => {
    if (!enabled) return;
    const start = setTimeout(() => void tick.current(), START_DELAY_MS);
    const interval = minutes > 0 ? setInterval(() => void tick.current(), minutes * 60_000) : null;
    return () => {
      clearTimeout(start);
      if (interval !== null) clearInterval(interval);
    };
  }, [enabled, minutes]);

  // Catch-up after the app was in the background for longer than one interval.
  useEffect(() => {
    if (!enabled || minutes <= 0) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastRun.current >= minutes * 60_000) void tick.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [enabled, minutes]);

  // A dialog that blocked a due sync has closed: do it now.
  useEffect(() => {
    if (!blocked && skipped.current && enabled) void tick.current();
  }, [blocked, enabled, minutes]);
}
