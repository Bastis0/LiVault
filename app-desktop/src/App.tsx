// Desktop shell: sidebar, license list and license dialog on the local
// repository, plus the server connection via the core: the real ServerApi is
// loaded from the stored token/secret state, the connect and conflict dialogs
// build and resolve the connection.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ServerApi } from '../../clients/core/src/api';
import { loadServerApi, getSyncStatus, type ConnectDeps, type SyncStatus } from '../../clients/core/src/connect';
import { LocalRepository, type LicenseOverview, type LocalLicense } from '../../clients/core/src/repository';
import { isOfflineExpired } from '../../clients/core/src/offline';
import { clearWipeNotice, getWipeNotice, type WipeNotice as WipeReason } from '../../clients/core/src/wipe';
import { migrate } from '../../clients/core/src/schema';
import { SettingsDialog, type SettingsTab } from './components/SettingsDialog';
import { ManualDialog } from './components/ManualDialog';
import { LicenseDialog, type DesktopDeps } from './components/LicenseDialog';
import { LockOffer } from './components/LockOffer';
import { LicenseDetail } from './components/LicenseDetail';
import { LicenseList, LicenseToolbar, type ListView } from './components/LicenseList';
import { emptyListText, filterLicenses, NO_FILTER, type LicenseFilter } from '../../app/src/shared/fields';
import { LicenseFilterBar } from '../../app/src/shared/LicenseFilterBar';
import { CostOverview } from '../../app/src/shared/CostOverview';
import { ExpiryNotice } from '../../app/src/shared/ExpiryNotice';
import { isNoticeDue, noticeKeys, soonLicenses } from '../../app/src/shared/expiry';
import { SOON_DAYS } from '../../app/src/shared/visuals';
import { applyDesign, type Design } from '../../app/src/shared/design';
import { SyncPanel } from './components/SyncPanel';
import { Sidebar, type Page } from './components/Sidebar';
import { WipeNotice } from './components/WipeNotice';
import { invokeHttpClient, invokeSecretStore, invokeSqlStore } from './lib/bridge';
import { tauriInvoke } from './lib/tauri';
import { DEFAULT_AUTO_SYNC, getAutoSyncMinutes, getDesign, getHiddenExpiry, getLockAfter, getLockOffered, getShownDesign, getStandalone, rememberShownDesign, setAutoSyncMinutes, setDesign, setHiddenExpiry, setLockOffered, type AutoSyncMinutes } from './lib/settings';
import { useAutoBackup } from './lib/useAutoBackup';
import { useBackClose } from './lib/useBackClose';
import { useAutoSync } from './lib/useAutoSync';
import { overdueTargets, TARGET_TITLES } from './lib/offsite';
import { useOfflineGuard } from './lib/useOfflineGuard';
import { syncBeforeShow, type AppLock } from './lib/useLock';
import { useSync } from './lib/useSync';

export const APP_VERSION = __APP_VERSION__;

interface DialogState {
  mode: 'create' | 'edit';
  uuid: string | null;
}

interface ToastState {
  message: string;
  isError: boolean;
}

interface AppProps {
  lock: AppLock;
  /** Covered by the lock screen: the app keeps its state but does nothing by itself. */
  paused: boolean;
  /** Goes up with every unlock. */
  unlocks: number;
}

/** Mounted on the pages beside the list: Back leads to the list instead of leaving the app. */
function PageBackClose({ onBack }: { onBack: () => void }) {
  useBackClose(onBack);
  return null;
}

export default function App({ lock, paused, unlocks }: AppProps) {
  // The invocation-based stack lives for the whole window (memo, not state:
  // the repository is stateless over the store connection).
  const { store, repo, secrets, http } = useMemo(() => {
    const store = invokeSqlStore(tauriInvoke);
    const repo = new LocalRepository(store);
    const secrets = invokeSecretStore(tauriInvoke);
    const http = invokeHttpClient(tauriInvoke);
    return { store, repo, secrets, http };
  }, []);

  // The connect call needs a different slice of the stack than the dialogs.
  const connectDeps = useMemo<ConnectDeps>(() => ({ store, secrets, http }), [store, secrets, http]);

  const [api, setApi] = useState<ServerApi | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [licenses, setLicenses] = useState<LocalLicense[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<ListView | 'costs'>('active');
  // All entries whatever is searched for or shown: counter, expiry notice and costs.
  const [overview, setOverview] = useState<LicenseOverview[]>([]);
  const [hiddenExpiry, setHiddenExpiryState] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<LicenseFilter>(NO_FILTER);
  const shownLicenses = useMemo(() => filterLicenses(licenses, filter), [licenses, filter]);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [selectedUuid, setSelectedUuid] = useState<string | null>(null);
  const [design, setDesignState] = useState<Design>(getShownDesign);
  const [settingsOpen, setSettingsOpen] = useState<SettingsTab | null>(null);
  // No server address stored: only then the app backs up by itself.
  const [standalone, setStandalone] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [lockOffer, setLockOffer] = useState(false);
  const [autoSync, setAutoSync] = useState<AutoSyncMinutes>(DEFAULT_AUTO_SYNC);
  const [toast, setToast] = useState<ToastState | null>(null);
  // Server data was deleted without the user asking for it; shown until confirmed.
  const [wipeNotice, setWipeNotice] = useState<WipeReason | null>(null);
  // Too long without contact: nothing is shown until the server answered or the data is gone.
  const [locked, setLocked] = useState(false);
  const [booted, setBooted] = useState(false);
  const [bootFailed, setBootFailed] = useState(false);
  // The unlock whose sync is through. Until then the entries stay hidden: the server may have
  // ordered their deletion while the app was locked. Switching the lock on is no unlock.
  const [checkedUnlock, setCheckedUnlock] = useState(lock.state.enabled ? -1 : unlocks);
  const syncOwed = useRef(false);
  const setLockAfter = lock.setAfter;
  const lockEnabled = lock.state.enabled;
  // Migrate once per mount; every search/view change reloads just the list.
  const migrated = useRef(false);

  // Without a connection the dialogs never reach the API; the stub only
  // surfaces a clear error if the core ever tries to download remotely.
  const desktopDeps = useMemo<DesktopDeps>(() => {
    const serverApi = api;
    const stub = {
      async downloadAttachment() {
        throw new Error('Nicht mit dem Server verbunden');
      },
    } as unknown as ServerApi;
    return { store, repo, api: serverApi ?? stub };
  }, [store, repo, api]);

  // A sync keeps the refresh it started with. Whatever was opened meanwhile counts, and only the
  // latest request may fill the list.
  const shown = useRef({ search, view });
  shown.current = { search, view };
  const refreshes = useRef(0);
  const refresh = useCallback(
    async () => {
      const id = ++refreshes.current;
      setError(null);
      setLoading(true);
      try {
        const all = await repo.listOverview();
        if (id !== refreshes.current) return;
        setOverview(all);
        const { search, view } = shown.current;
        if (view === 'costs') return;
        const list = await repo.listLicenses({ search, view: view === 'archive' ? 'archive' : 'active' });
        if (id === refreshes.current) setLicenses(view === 'soon' ? soonLicenses(list) : list);
      } catch (e) {
        if (id === refreshes.current) setError(String(e));
      } finally {
        if (id === refreshes.current) setLoading(false);
      }
    },
    // search and view: a new refresh reloads the list, see the effect below.
    [repo, search, view],
  );

  const refreshStatus = useCallback(async () => {
    setSyncStatus(await getSyncStatus(store));
    setStandalone(await getStandalone(store));
    setWipeNotice(await getWipeNotice(store));
  }, [store]);

  const showToast = useCallback((message: string, isError = false) => {
    setToast({ message, isError });
  }, []);

  // Toasts fade out on their own; the timer only clears the last one.
  useEffect(() => {
    // Under the lock screen nobody can read it, so the time only counts afterwards.
    if (!toast || paused) return;
    // The one-time passphrase of a pre-restore backup must stay readable long enough to copy it.
    const timer = setTimeout(() => setToast(null), toast.message.includes('Passphrase') ? 45000 : 6000);
    return () => clearTimeout(timer);
  }, [toast, paused]);

  // Sync touches the server and the local list; refresh both afterwards.
  const handleSynced = useCallback(() => {
    void refreshStatus().catch((e) => setError(String(e)));
    void refresh();
  }, [refreshStatus, refresh]);

  // Boot and reload: migrate first, then restore the connection and list.
  useEffect(() => {
    void (async () => {
      try {
        if (!migrated.current) {
          await migrate(store);
          migrated.current = true;
          // Before the list is loaded for the first time; useOfflineGuard takes over from there.
          setLocked(await isOfflineExpired(store));
        }
        setAutoSync(await getAutoSyncMinutes(store));
        setDesignState(await getDesign(store));
        setHiddenExpiryState(await getHiddenExpiry(store));
        setLockAfter(await getLockAfter(store));
        setApi(await loadServerApi(connectDeps));
        await refreshStatus();
        await refresh();
        setBooted(true);
      } catch (e) {
        setError(String(e));
        setLoading(false);
        setBootFailed(true);
      }
    })();
  }, [store, connectDeps, refreshStatus, refresh, setLockAfter]);

  useEffect(() => {
    applyDesign(design);
    rememberShownDesign(design);
  }, [design]);

  const handleDesignChange = useCallback(
    (next: Design) => {
      setDesignState(next);
      void setDesign(store, next).catch((e) => setError(String(e)));
    },
    [store],
  );

  // Phones keep the app in the background for days; what ends soon changes with the date.
  useEffect(() => {
    if (!booted || paused) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void repo.listOverview().then(setOverview).catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [booted, paused, repo]);

  const soonCount = useMemo(() => soonLicenses(overview).length, [overview]);
  const expiryKeys = useMemo(() => noticeKeys(overview.map((license) => ({ key: license.uuid, license }))), [overview]);
  const hideExpiryNotice = () => {
    setHiddenExpiryState(expiryKeys);
    void setHiddenExpiry(store, expiryKeys).catch((e) => setError(String(e)));
  };
  const changeView = (next: ListView | 'costs') => {
    setSelectedUuid(null);
    if (next !== view) setFilter(NO_FILTER);
    setView(next);
  };
  const page: Page = view === 'soon' || view === 'costs' ? view : 'licenses';

  // Taken from the list, so edits, sync and deletions show up without extra loading.
  const selected = licenses.find((l) => l.uuid === selectedUuid) ?? null;

  const handleAutoSyncChange = useCallback(
    (minutes: AutoSyncMinutes) => {
      setAutoSync(minutes);
      void setAutoSyncMinutes(store, minutes).catch((e) => setError(String(e)));
    },
    [store],
  );

  const reloadConnection = useCallback(async () => {
    // No sync with the old access while the new one is loading.
    setApi(null);
    try {
      setApi(await loadServerApi(connectDeps));
      await refreshStatus();
    } catch (e) {
      setError(String(e));
    }
    await refresh();
  }, [connectDeps, refreshStatus, refresh]);

  const handleWiped = useCallback(async () => {
    // The entry being edited or shown may be gone.
    setDialog(null);
    setSelectedUuid(null);
    // Off the screen even if loading the list fails.
    setLicenses([]);
    setOverview([]);
    setHiddenExpiryState([]);
    await reloadConnection();
  }, [reloadConnection]);

  const { running, lastAttempt, sync } = useSync({
    deps: desktopDeps, connectDeps, onSynced: handleSynced, onToast: showToast, onWiped: handleWiped,
  });
  const connected = api !== null && syncStatus?.connected === true;
  const inDialog = dialog !== null || settingsOpen !== null || manualOpen;
  useEffect(() => {
    if (!booted || paused || checkedUnlock === unlocks) return;
    // An open dialog stays usable at once; its sync follows when it closes.
    if (inDialog) syncOwed.current = true;
    if (inDialog || !connected) {
      setCheckedUnlock(unlocks);
      return;
    }
    void syncBeforeShow(() => sync('auto')).then(() => setCheckedUnlock(unlocks));
  }, [booted, paused, unlocks, checkedUnlock, inDialog, connected, sync]);
  useEffect(() => {
    if (!syncOwed.current || inDialog || paused || !connected) return;
    syncOwed.current = false;
    void sync('auto');
  }, [inDialog, paused, connected, sync]);
  const checking = checkedUnlock !== unlocks && !inDialog && !bootFailed;

  useAutoSync({
    enabled: connected,
    minutes: autoSync,
    blocked: paused || inDialog,
    run: () => sync('auto'),
  });

  useOfflineGuard({
    ready: booted,
    store,
    blocked: dialog !== null,
    setLocked,
    trySync: async () => {
      if (api) await sync('auto');
    },
    onWiped: handleWiped,
    onError: setError,
  });

  const backup = useAutoBackup(tauriInvoke, standalone && api === null, paused);
  const { changed: backupChanged, settingsChanged: backupSettingsChanged } = backup;
  const overdue = backup.state ? overdueTargets(backup.state) : [];

  // Local changes go to the server right away, independent of the interval. Without a
  // reachable server they stay marked as changed and go out with the next sync.
  const handleLocalChange = useCallback(() => {
    void refreshStatus().catch((e) => setError(String(e)));
    if (connected) void sync('change');
    else backupChanged();
  }, [connected, refreshStatus, sync, backupChanged]);

  const handleDialogClosed = useCallback(
    (changed: boolean) => {
      setDialog(null);
      void refresh();
      if (changed) handleLocalChange();
    },
    [refresh, handleLocalChange],
  );

  const handleSettingsClosed = useCallback(
    async (changed: boolean) => {
      setSettingsOpen(null);
      backupSettingsChanged();
      if (!changed) return;
      await reloadConnection();
      try {
        const nowConnected = !(await getStandalone(store));
        if (nowConnected && !lockEnabled && !(await getLockOffered(store))) setLockOffer(true);
      } catch (e) {
        setError(String(e));
      }
    },
    [reloadConnection, backupSettingsChanged, store, lockEnabled],
  );

  const handleLockOffer = useCallback(
    (setUp: boolean) => {
      setLockOffer(false);
      void setLockOffered(store).catch((e) => setError(String(e)));
      // The offer hands its history entry back first, see useBackClose.
      if (setUp) window.setTimeout(() => setSettingsOpen('security'), 150);
    },
    [store],
  );

  const handleNoticeConfirmed = useCallback(() => {
    setWipeNotice(null);
    void clearWipeNotice(store).catch((e) => setError(String(e)));
  }, [store]);

  if (locked) {
    return (
      <main className="flex h-dvh flex-col items-center justify-center gap-2 bg-shell-bg p-6 text-center text-ink">
        <h1 className="text-lg font-semibold">Verbindung wird geprüft</h1>
        <p role="status" className="max-w-md text-sm text-stone-600">
          Dieses Gerät hatte lange keinen Kontakt zum Server. Ist er nicht erreichbar, werden die synchronisierten Daten
          von diesem Gerät gelöscht.
        </p>
        {error && <p role="alert" className="max-w-md text-sm text-red-700">{error}</p>}
      </main>
    );
  }

  return (
    <div className="flex h-dvh flex-col md:flex-row" inert={checking}>
      {checking && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-shell-bg p-6 text-ink">
          {connected && <p role="status">Verbindung wird geprüft …</p>}
        </div>
      )}
      <Sidebar
        active={page}
        onNavigate={(next) => changeView(next === 'licenses' ? 'active' : next)}
        soonCount={soonCount}
        version={APP_VERSION}
        onOpenSettings={() => setSettingsOpen('server')}
        onOpenManual={() => setManualOpen(true)}
        onLock={lock.state.enabled ? lock.lockNow : undefined}
        sync={
          api && syncStatus?.connected ? (
            <SyncPanel
              deps={desktopDeps}
              status={syncStatus}
              onSynced={handleSynced}
              running={running}
              lastAttempt={lastAttempt}
              onSync={() => void sync('manual')}
              onLocalChange={handleLocalChange}
              onToast={showToast}
            />
          ) : (
            <p className="text-xs text-side-muted">
              Nicht mit einem Server verbunden. Die App arbeitet eigenständig; den Server trägst du unter
              Einstellungen ein.
            </p>
          )
        }
      />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {dialog && (
          <LicenseDialog
            deps={desktopDeps}
            invoke={tauriInvoke}
            licenseUuid={dialog.uuid}
            onClosed={handleDialogClosed}
          />
        )}
        {settingsOpen && (
          <SettingsDialog
            initialTab={settingsOpen}
            deps={connectDeps}
            invoke={tauriInvoke}
            onToast={showToast}
            connected={api !== null}
            currentServerUrl={syncStatus?.serverUrl ?? null}
            autoSync={autoSync}
            onAutoSyncChange={handleAutoSyncChange}
            design={design}
            onDesignChange={handleDesignChange}
            lock={lock}
            onClosed={(changed) => void handleSettingsClosed(changed)}
          />
        )}
        {manualOpen && <ManualDialog onClosed={() => setManualOpen(false)} />}
        {overdue.length > 0 && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
            <span>
              {overdue.map(({ kind, days }) => `${TARGET_TITLES[kind]}: seit ${days} Tagen nicht gesichert.`).join(' ')}
            </span>
            <button type="button" onClick={() => setSettingsOpen('backup')} className="h-10 rounded-md border border-amber-400 bg-white px-3 hover:bg-amber-100">
              Sicherung öffnen
            </button>
          </div>
        )}
        {page !== 'licenses' && <PageBackClose onBack={() => changeView('active')} />}
        {view === 'active' && !selected && isNoticeDue(expiryKeys, hiddenExpiry) && (
          <ExpiryNotice count={expiryKeys.length} onShow={() => changeView('soon')} onHide={hideExpiryNotice} />
        )}
        {/* Wide windows show list and details together; the calendar design puts the details on top.
            On phones the details cover the list until the user goes back. */}
        {view === 'costs' ? <CostOverview entries={overview} /> : (
        <div className={`flex min-h-0 flex-1 flex-col ${design === 'classic' ? 'lg:flex-row' : ''}`}>
          <div className={`min-h-0 min-w-0 flex-1 flex-col ${selected ? 'hidden md:flex' : 'flex'} ${design === 'timeline' ? 'order-2' : ''}`}>
            <LicenseToolbar
              view={view}
              onViewChange={changeView}
              search={search}
              onSearchCommit={setSearch}
              onNew={() => setDialog({ mode: 'create', uuid: null })}
            />
            <LicenseFilterBar entries={licenses} filter={filter} onChange={setFilter} />
            <LicenseList
              key={view}
              licenses={shownLicenses}
              emptyText={view === 'soon' && !search && filter === NO_FILTER ? `In den nächsten ${SOON_DAYS} Tagen läuft nichts ab.` : emptyListText(filter)}
              loading={loading}
              error={error}
              selectedUuid={selectedUuid}
              onSelect={setSelectedUuid}
              onEdit={(uuid) => setDialog({ mode: 'edit', uuid })}
            />
          </div>
          <LicenseDetail
            design={design}
            deps={desktopDeps}
            invoke={tauriInvoke}
            license={selected}
            onBack={() => setSelectedUuid(null)}
            onEdit={(uuid) => setDialog({ mode: 'edit', uuid })}
            onToast={showToast}
          />
        </div>
        )}
      </main>
      {lockOffer && <LockOffer onAnswer={handleLockOffer} />}
      {wipeNotice && <WipeNotice reason={wipeNotice} onConfirm={handleNoticeConfirmed} />}
      {toast && (
        <div
          className={`fixed right-4 bottom-4 z-[60] max-w-md whitespace-pre-line rounded-md border px-4 py-2 text-sm shadow-lg ${
            toast.isError
              ? 'border-red-200 bg-red-50 text-red-700'
              : 'border-line-strong bg-white text-ink'
          }`}
        >
          {toast.message}
        </div>
      )}
    </div>
  );
}
