// "Sicherung" in the settings. Only rendered while no server is connected.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SqlStore } from '../../../../clients/core/src/store';
import type { InvokeFn } from '../../lib/bridge';
import { germanError } from '../../lib/errors';
import { enabledTargets, offsite, type OffsiteState } from '../../lib/offsite';
import { countEntryOrigins, getLastBackupAt, type EntryOrigins } from '../../lib/settings';
import { AutomaticPage } from './AutomaticPage';
import { FilePage } from './FilePage';
import { RestorePage } from './RestorePage';
import { ERROR_BOX } from './styles';

type Page = 'auto' | 'file' | 'restore';
const PAGES: readonly (readonly [Page, string])[] = [
  ['auto', 'Automatisch'],
  ['file', 'Datei erstellen'],
  ['restore', 'Einspielen'],
];

export function BackupPanel({ store, invoke, onToast, onBusy }: {
  store: SqlStore;
  invoke: InvokeFn;
  onToast: (message: string, isError?: boolean) => void;
  /** While true the dialog must stay open. */
  onBusy: (busy: boolean) => void;
}) {
  const api = useMemo(() => offsite(invoke), [invoke]);
  const [page, setPage] = useState<Page>('auto');
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<OffsiteState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [entries, setEntries] = useState<EntryOrigins>({ own: 0, server: 0 });
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setState(await api.state());
      setStateError(null);
    } catch (e) {
      setStateError(germanError(e));
    }
  }, [api]);
  const reloadFile = useCallback(async () => setLastBackupAt(await getLastBackupAt(store)), [store]);

  useEffect(() => {
    void reload();
    // Without these the page still works; only the counts and the reminder are missing.
    void countEntryOrigins(store).then(setEntries).catch(() => {});
    void reloadFile().catch(() => {});
  }, [store, reload, reloadFile]);

  const handleBusy = useCallback((value: boolean) => {
    setBusy(value);
    onBusy(value);
  }, [onBusy]);

  return (
    <div className="flex flex-col gap-3 px-6 pt-3 pb-6">
      {entries.server > 0 && (
        <p className="rounded-md bg-shell-surface px-3 py-2 text-sm text-stone-700" role="note">
          {entries.server === 1
            ? '1 Eintrag stammt von einem Server und wird nicht gesichert.'
            : `${entries.server} Einträge stammen von einem Server und werden nicht gesichert.`}
        </p>
      )}
      <div>
        {/* Folder tabs: the selected one runs into the sheet below. */}
        <div className="flex items-end">
          {PAGES.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={page === key}
              disabled={busy}
              onClick={() => setPage(key)}
              className={
                page === key
                  ? '-mb-px min-h-10 rounded-t-md border border-line-strong border-b-0 bg-white px-2 text-sm font-medium whitespace-nowrap text-stone-800 sm:px-3'
                  : 'min-h-10 rounded-t-md px-2 text-sm whitespace-nowrap text-stone-600 sm:px-3 hover:bg-shell-hover'
              }
            >
              {label}
            </button>
          ))}
        </div>
        <div className="rounded-b-md border border-line-strong bg-white p-3">
          {page === 'auto' && stateError && <p role="alert" className={ERROR_BOX}>{stateError}</p>}
          {page === 'auto' && !state && !stateError && <p className="text-sm text-stone-600">Lädt ...</p>}
          {page === 'auto' && state && <AutomaticPage api={api} state={state} onReload={reload} onToast={onToast} onBusy={handleBusy} />}
          {page === 'file' && (
            <FilePage
              invoke={invoke}
              lastBackupAt={lastBackupAt}
              automatic={state !== null && enabledTargets(state).length > 0}
              onExported={reloadFile}
              onToast={onToast}
              onBusy={handleBusy}
            />
          )}
          {page === 'restore' && <RestorePage api={api} invoke={invoke} state={state} entries={entries} onToast={onToast} onBusy={handleBusy} />}
        </div>
      </div>
    </div>
  );
}
