// Sync-Panel in der Sidebar: Verbindungsstand, dirty- und Konfliktzähler,
// der Sync-Knopf (deaktiviert während des Laufs) und die Wege in den
// Connect- und Conflict-Dialog.
import { useState } from 'react';
import type { SyncAttempt } from '../lib/useSync';
import type { DesktopDeps } from './LicenseDialog';
import type { SyncStatus } from '../../../clients/core/src/connect';
import { ConflictList } from './ConflictList';

interface SyncPanelProps {
  deps: DesktopDeps;
  status: SyncStatus;
  /** Frischt Sync-Status und Lizenzliste nach einem Konfliktlauf auf. */
  onSynced: () => void;
  /** Resolving a conflict can create a local change that has to go out. */
  onLocalChange: () => void;
  running: boolean;
  lastAttempt: SyncAttempt;
  onSync: () => void;
  onToast: (message: string, isError: boolean) => void;
}

function formatWhen(iso: string | null): string {
  if (!iso) return 'noch nie';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? iso : t.toLocaleString('de-DE');
}

export function SyncPanel({
  deps,
  status,
  onSynced,
  onLocalChange,
  running,
  lastAttempt,
  onSync,
  onToast,
}: SyncPanelProps) {
  const [conflictsOpen, setConflictsOpen] = useState(false);

  // Ampel auf dem Sync-Knopf: gruen = letzter Sync ok (oder noch keiner), gelb = der letzte Versuch
  // scheiterte (Server nicht erreichbar, Netz).
  const failed = lastAttempt === 'fail';

  return (
    <div className="text-sm text-side-ink">
      <p className="break-all text-side-muted">{status.serverUrl}</p>
      {failed && <p className="mt-1 font-semibold">Server nicht erreichbar</p>}
      <p className="mt-1">Letzter Sync: {formatWhen(status.lastSyncAt)}</p>
      <p>
        Geändert: {status.dirtyLicenses} Lizenzen, {status.dirtyAttachments} Anhänge
      </p>
      <p className={status.pendingConflicts > 0 ? 'mt-1 font-semibold' : 'mt-1'}>
        Konflikte: {status.pendingConflicts}
      </p>
      {status.fieldsWaiting > 0 && (
        <p className="mt-1">
          {status.fieldsWaiting === 1 ? '1 Eintrag hat' : `${status.fieldsWaiting} Einträge haben`} Angaben, die der Server erst ab
          Version 1.7.0 speichert. Sie bleiben auf diesem Gerät und gehen nach dem Server-Update von selbst hinaus.
        </p>
      )}
      {status.pendingConflicts > 0 && (
        <button
          type="button"
          onClick={() => setConflictsOpen(true)}
          className="mt-1 font-semibold underline underline-offset-4"
        >
          Konflikte anzeigen
        </button>
      )}
      <button
        type="button"
        onClick={onSync}
        disabled={running}
        className={`mt-2 h-9 w-full rounded-md px-3 text-sm font-medium text-white disabled:opacity-50 ${
          failed ? 'bg-amber-700 hover:bg-amber-800' : 'bg-brand hover:bg-brand-dark'
        }`}
      >
        {running ? '...' : 'Synchronisieren'}
      </button>
      {conflictsOpen && (
        <ConflictList
          deps={deps}
          onClosed={(changed) => {
            setConflictsOpen(false);
            if (changed) {
              onSynced();
              onLocalChange();
            }
          }}
          onToast={onToast}
        />
      )}
    </div>
  );
}
