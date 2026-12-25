// One place that runs syncs, shared by the manual button and the automatic
// timer: they must never run at the same time, and both feed the same status.
import { useCallback, useRef, useState } from 'react';
import { SyncEngine } from '../../../clients/core/src/sync';
import type { ConnectDeps } from '../../../clients/core/src/connect';
import { wipeServerData } from '../../../clients/core/src/wipe';
import type { DesktopDeps } from '../components/LicenseDialog';

/** manual = sync button, auto = start and timer, change = right after the user saved something. */
export type SyncTrigger = 'manual' | 'auto' | 'change';

export type SyncAttempt = 'ok' | 'fail' | null;

export function useSync(opts: {
  deps: DesktopDeps;
  connectDeps: ConnectDeps;
  /** Reload list and status after a run. */
  onSynced: () => void;
  onToast: (message: string, isError: boolean) => void;
  /** The server ordered the deletion of its data and it is gone from this device. */
  onWiped: () => Promise<void>;
}) {
  const [running, setRunning] = useState(false);
  const [lastAttempt, setLastAttempt] = useState<SyncAttempt>(null);
  const depsRef = useRef(opts);
  depsRef.current = opts;
  const current = useRef<Promise<void> | null>(null);
  const again = useRef(false);

  /**
   * Only a manual run complains about failures (an unreachable server is normal; the sync
   * button turns amber). An automatic run stays quiet unless something changed; after a save
   * the user expects the upload, so only news from the server is reported.
   */
  const run = async (trigger: SyncTrigger): Promise<void> => {
    const { deps, connectDeps, onSynced, onToast, onWiped } = depsRef.current;
    const report = await new SyncEngine({
      store: deps.store,
      repo: deps.repo,
      api: deps.api,
      pageSize: 100,
    }).sync();
    setLastAttempt(report.ok ? 'ok' : 'fail');
    if (report.wipe) {
      // False: connected anew meanwhile. A failure changes nothing, the order comes again.
      if (await wipeServerData(connectDeps, deps.api, report.wipe)) {
        await onWiped();
        return;
      }
    } else if (report.ok) {
      const rejected = report.rejected.length;
      const news = report.pulled + report.conflicts + rejected > 0;
      if (trigger === 'manual' || news || (trigger === 'auto' && report.pushed > 0)) {
        onToast(
          `${trigger === 'manual' ? 'Sync' : 'Auto-Sync'} ok: ${report.pushed} gesendet, ${report.pulled} empfangen, ${report.conflicts} Konflikte` +
            (rejected ? `, ${rejected} abgelehnt` : ''),
          false,
        );
      }
    } else if (trigger === 'manual') {
      onToast(`Sync fehlgeschlagen: ${report.error ?? 'unbekannter Fehler'}`, true);
    }
    onSynced();
  };
  const runRef = useRef(run);
  runRef.current = run;

  /** Resolves when the sync is over, also if one was already running. */
  const sync = useCallback((trigger: SyncTrigger): Promise<void> => {
    if (current.current) {
      // The running sync may already have collected its changes: run once more afterwards.
      if (trigger === 'change') again.current = true;
      return current.current;
    }
    setRunning(true);
    current.current = runRef.current(trigger)
      .catch((e) => {
        setLastAttempt('fail');
        if (trigger === 'manual') depsRef.current.onToast(`Sync fehlgeschlagen: ${String(e)}`, true);
      })
      .finally(() => {
        current.current = null;
        setRunning(false);
        if (again.current) {
          again.current = false;
          void sync('change');
        }
      });
    return current.current;
  }, []);

  return { running, lastAttempt, sync };
}
