// Automatic NAS backups while the app is open and has no server.
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackupSchedule } from './backupSchedule';
import type { InvokeFn } from './bridge';
import { enabledTargets, offsite, type OffsiteState } from './offsite';

export function useAutoBackup(invoke: InvokeFn, standalone: boolean, paused: boolean) {
  const [state, setState] = useState<OffsiteState | null>(null);
  const schedule = useRef<BackupSchedule | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  /** A backup was due under the lock screen. */
  const skipped = useRef(false);

  useEffect(() => {
    if (!standalone) {
      setState(null);
      return;
    }
    const api = offsite(invoke);
    let alive = true;
    const attempt = async () => {
      if (pausedRef.current) {
        skipped.current = true;
        return true;
      }
      try {
        await api.run(false);
      } finally {
        // Failures are part of the state; they are shown there and not as a toast.
        const next = await api.state();
        if (alive) setState(next);
        if (enabledTargets(next).some((k) => next[k].status.error !== null)) throw new Error('target failed');
      }
      return true;
    };
    const current = new BackupSchedule(attempt);
    schedule.current = current;
    current.started();
    const onVisible = () => {
      if (document.visibilityState === 'visible') current.visible();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      current.stop();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [invoke, standalone]);

  useEffect(() => {
    if (paused || !skipped.current) return;
    skipped.current = false;
    schedule.current?.changed();
  }, [paused]);

  const changed = useCallback(() => schedule.current?.changed(), []);
  const settingsChanged = useCallback(() => schedule.current?.settingsChanged(), []);
  return { state, changed, settingsChanged };
}
