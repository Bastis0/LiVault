// Too many days without contact to the server (limit set by its administrator): hides the
// entries, tries to reach the server once more so that unsent changes still get out, and
// deletes the server data if that fails. Checked at start, every few minutes and when the app
// returns to the front.
import { useEffect, useRef } from 'react';
import { isOfflineExpired, wipeExpiredData } from '../../../clients/core/src/offline';
import type { SqlStore } from '../../../clients/core/src/store';

const CHECK_MS = 5 * 60 * 1000;
/** An open edit dialog may still be saved for this long; after that its changes are lost. */
const GRACE_MS = 5 * 60 * 1000;

export function useOfflineGuard(opts: {
  /** The start of the app is through: database migrated, connection loaded. */
  ready: boolean;
  store: SqlStore;
  /** The edit dialog is open, its changes are not saved yet. */
  blocked: boolean;
  /** Hides everything while the check runs. */
  setLocked: (locked: boolean) => void;
  /** One sync attempt; resolves in any case. */
  trySync: () => Promise<void>;
  onWiped: () => Promise<void>;
  onError: (message: string) => void;
}): void {
  const { ready, blocked } = opts;
  const latest = useRef(opts);
  latest.current = opts;
  const checking = useRef(false);
  const waitingSince = useRef<number | null>(null);

  const check = useRef(async () => {
    const { store, setLocked, trySync, onWiped, onError } = latest.current;
    if (checking.current) return;
    checking.current = true;
    try {
      if (!(await isOfflineExpired(store))) {
        waitingSince.current = null;
        setLocked(false);
        return;
      }
      if (latest.current.blocked) {
        waitingSince.current ??= performance.now();
        if (performance.now() - waitingSince.current < GRACE_MS) return;
      }
      waitingSince.current = null;
      setLocked(true);
      await trySync();
      // Looks again: after contact nothing is expired any more.
      if (await wipeExpiredData(store)) await onWiped();
      setLocked(false);
    } catch (e) {
      // Stays locked; the next check tries again.
      onError(String(e));
    } finally {
      checking.current = false;
    }
  });

  useEffect(() => {
    if (!ready) return;
    const run = () => void check.current();
    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
    };
    run();
    const timer = setInterval(run, CHECK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // Checks again as soon as the dialog has closed.
  }, [ready, blocked]);
}
