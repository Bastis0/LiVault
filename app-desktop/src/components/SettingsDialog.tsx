// Einstellungen: Server und Zugangsdaten (registriert diese Installation am
// LiVault-Server, das Gerätetoken wandert dabei nur in den Schlüsselbund, und
// bietet den Weg zurück) sowie der Rhythmus der automatischen Synchronisierung. Fehler bleiben hier im Dialog stehen; eine fehlgeschlagene
// Registrierung ändert lokal nichts.
import { useEffect, useState, type ReactNode } from 'react';
import { useBackClose } from '../lib/useBackClose';
import { backdropClose } from '../lib/backdrop';
import { BackupPanel } from './backup/BackupPanel';
import { Field } from './Field';
import { RemoveServerDataDialog } from './RemoveServerDataDialog';
import { SecurityPanel } from './SecurityPanel';
import { UpdatePanel } from './UpdatePanel';
import {
  connectToServer,
  countServerData,
  disconnect,
  loadServerApi,
  type ConnectDeps,
  type ServerDataCount,
} from '../../../clients/core/src/connect';
import {
  devicePlatform,
  formatConnectError,
  getOrCreateDeviceName,
  rememberDeviceName,
} from '../lib/connect';
import {
  AUTO_SYNC_OFF,
  AUTO_SYNC_PRESETS,
  MAX_AUTO_SYNC,
  MIN_AUTO_SYNC,
  getStandalone,
  isValidAutoSync,
  type AutoSyncMinutes,
} from '../lib/settings';
import type { InvokeFn } from '../lib/bridge';
import type { AppLock } from '../lib/useLock';
import type { Design } from '../../../app/src/shared/design';
import { DesignPicker } from '../../../app/src/shared/DesignPicker';

/** Placeholder shown in the empty URL field (no real server baked in). */
const SERVER_URL_PLACEHOLDER = 'http://mein-server:3001';

interface SettingsDialogProps {
  deps: ConnectDeps;
  /** Tauri invoke for the backup commands (same fn as the rest of the app). */
  invoke: InvokeFn;
  /** Toast channel of the app shell (showToast). */
  onToast: (message: string, isError?: boolean) => void;
  /** Verbindungsstand beim Öffnen; schaltet den Trennen-Knopf ein. */
  connected: boolean;
  currentServerUrl: string | null;
  autoSync: AutoSyncMinutes;
  /** Wird sofort beim Umstellen aufgerufen (kein Speichern-Knopf nötig). */
  onAutoSyncChange: (minutes: AutoSyncMinutes) => void;
  design: Design;
  onDesignChange: (design: Design) => void;
  lock: AppLock;
  initialTab?: SettingsTab;
  /** changed=true, wenn eine Verbindung auf- oder abgebaut wurde. */
  onClosed: (changed: boolean) => void;
}

export type SettingsTab = 'design' | 'server' | 'sync' | 'backup' | 'security' | 'update';

export function SettingsDialog({
  deps,
  invoke,
  onToast,
  connected,
  currentServerUrl,
  autoSync,
  onAutoSyncChange,
  design,
  onDesignChange,
  lock,
  initialTab = 'server',
  onClosed,
}: SettingsDialogProps) {
  useBackClose(() => {
    if (!busy && !panelBusy) onClosed(false);
  });
  const [serverUrl, setServerUrl] = useState(currentServerUrl ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Rhythm select: a preset, off, or "custom" with a free minutes field.
  const isPreset = AUTO_SYNC_PRESETS.some((c) => c.value === autoSync);
  const [customMode, setCustomMode] = useState(!isPreset && autoSync !== AUTO_SYNC_OFF);
  const [customText, setCustomText] = useState(!isPreset && autoSync !== AUTO_SYNC_OFF ? String(autoSync) : '30');
  const selectValue = customMode ? 'custom' : String(autoSync);
  const customValid = customText.trim() !== '' && isValidAutoSync(Number(customText)) && Number(customText) !== AUTO_SYNC_OFF;

  const [standalone, setStandalone] = useState(false);
  const [panelBusy, setPanelBusy] = useState(false);
  // Open question before server data is removed; resolve gets the answer.
  const [removal, setRemoval] = useState<{ data: ServerDataCount; reason: 'disconnect' | 'connect'; resolve: (ok: boolean) => void } | null>(null);
  const askRemoval = (data: ServerDataCount, reason: 'disconnect' | 'connect') =>
    new Promise<boolean>((resolve) => {
      setRemoval({ data, reason, resolve: (ok) => { setRemoval(null); resolve(ok); } });
    });

  // connected is false without a token; a stored server address still counts as connected here.
  useEffect(() => {
    let alive = true;
    void getStandalone(deps.store)
      .then((value) => {
        if (alive) setStandalone(value);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [deps.store]);

  // Vorgeschlagener Gerätename: einmal erzeugt, danach aus dem Schlüsselbund.
  useEffect(() => {
    let alive = true;
    void getOrCreateDeviceName(deps.secrets)
      .then((name) => {
        if (alive) setDeviceName(name);
      })
      .catch((e) => {
        if (alive) setError(formatConnectError(e));
      });
    return () => {
      alive = false;
    };
  }, [deps.secrets]);

  const ready = serverUrl.trim() !== '' && username.trim() !== '' && password !== '' && deviceName.trim() !== '';

  async function handleConnect() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await connectToServer(deps, {
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password,
        ...(totp.trim() ? { totp: totp.trim() } : {}),
        deviceName: deviceName.trim(),
        platform: devicePlatform(),
        confirmRemoval: (data) => askRemoval(data, 'connect'),
      });
      // Der (ggf. bearbeitete) Name bleibt pro Installation stabil.
      await rememberDeviceName(deps.secrets, deviceName);
      const api = await loadServerApi(deps);
      onClosed(api !== null);
    } catch (e) {
      // Nur der Dialog meldet den Fehler; lokal bleibt alles unverändert.
      setError(formatConnectError(e));
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    setError(null);
    try {
      if (!(await askRemoval(await countServerData(deps.store), 'disconnect'))) {
        setBusy(false);
        return;
      }
      await disconnect(deps);
      onClosed(true);
    } catch (e) {
      setError(formatConnectError(e));
      setBusy(false);
    }
  }

  const footer: ReactNode[] = [
    <button
      key="connect"
      type="submit"
      disabled={busy || !ready}
      className="h-9 rounded-md bg-brand px-4 text-sm font-medium text-white hover:bg-brand-dark disabled:opacity-50"
    >
      {connected ? 'Neu verbinden' : 'Verbinden'}
    </button>,
  ];
  // Also with a stored address but no token, or there would be no way back.
  if (connected || currentServerUrl !== null) {
    footer.push(
      <button
        key="disconnect"
        type="button"
        onClick={() => void handleDisconnect()}
        disabled={busy}
        className="h-9 rounded-md border border-red-300 px-4 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
      >
        Verbindung trennen
      </button>,
    );
  }

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  // The update tab exists everywhere: desktop installs the update, Android shows the APK link.
  const settingsTabs: ReadonlyArray<readonly [SettingsTab, string]> = [
    ['server', 'Server'],
    ['sync', 'Sync'],
    // Hidden while a server is stored: its data must not leave through a backup.
    ...(connected || !standalone ? [] : [['backup', 'Sicherung'] as const]),
    ['security', 'Sicherheit'],
    ['update', 'Update'],
    ['design', 'Design'],
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      {...backdropClose(() => {
        // Not while a connect, export or restore is running.
        if (!busy && !panelBusy) onClosed(false);
      })}
    >
      <div className="flex max-h-full w-full max-w-md flex-col overflow-y-auto rounded-lg bg-shell-bg shadow-xl">
        <div className="flex items-center justify-between border-b border-line bg-shell-surface px-6 py-3">
          <h2 className="text-base font-semibold text-brand-dark">Einstellungen</h2>
          <button
            type="button"
            disabled={busy || panelBusy}
            onClick={() => onClosed(false)}
            className="h-9 rounded-md border border-line-strong bg-white px-3 text-sm text-stone-600 hover:bg-shell-hover"
          >
            Schließen
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5 [&>button]:flex-auto px-4 pt-3 sm:gap-2 sm:px-6">
          {settingsTabs.map(
            ([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={
                  activeTab === key
                    ? 'h-9 rounded-md bg-brand-soft px-1 text-sm font-medium text-center text-stone-800 whitespace-nowrap'
                    : 'h-9 rounded-md border border-line-strong bg-white px-1 text-sm text-center text-stone-600 whitespace-nowrap hover:bg-shell-hover'
                }
              >
                {label}
              </button>
            ),
          )}
        </div>
        {activeTab === 'update' && <UpdatePanel invoke={invoke} />}
        {activeTab === 'security' && (
          <SecurityPanel
            lock={lock}
            store={deps.store}
            invoke={invoke}
            standalone={!connected && standalone}
            onOpenBackup={() => setActiveTab('backup')}
            onToast={onToast}
            onBusy={setPanelBusy}
          />
        )}
        {activeTab === 'design' && (
          <div className="px-6 pt-4 pb-6">
            <DesignPicker value={design} onChange={onDesignChange} />
          </div>
        )}
        {activeTab === 'sync' && (
        <div className="flex flex-col gap-1 px-6 pt-4 pb-6">
            <p className="text-xs text-stone-500">
            Beim Start synchronisiert die App immer, sobald ein Server eingetragen ist. Danach im gewählten
            Rhythmus, solange der Server erreichbar ist.
          </p>
          <label htmlFor="auto-sync" className="sr-only">
            Rhythmus
          </label>
          <select
            id="auto-sync"
            value={selectValue}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'custom') {
                setCustomMode(true);
                return;
              }
              setCustomMode(false);
              onAutoSyncChange(Number(v));
            }}
            className="mt-1 h-10 w-full rounded-md border border-line-strong bg-white px-3 text-sm outline-none focus:border-brand"
          >
            {AUTO_SYNC_PRESETS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
            <option value="custom">Eigener Wert ...</option>
            <option value={AUTO_SYNC_OFF}>Aus (nur beim Start und nach Änderungen)</option>
          </select>
          {selectValue === 'custom' && (
            <div className="mt-1 flex items-center gap-2 text-sm">
              <span className="text-stone-600">Alle</span>
              <input
                aria-label="Minuten"
                type="number"
                min={MIN_AUTO_SYNC}
                max={MAX_AUTO_SYNC}
                inputMode="numeric"
                value={customText}
                onChange={(e) => {
                  setCustomText(e.target.value);
                  const n = Number(e.target.value);
                  if (e.target.value.trim() !== '' && isValidAutoSync(n) && n !== AUTO_SYNC_OFF) onAutoSyncChange(n);
                }}
                className="h-9 w-24 rounded-md border border-line-strong px-3 text-sm outline-none focus:border-brand"
              />
              <span className="text-stone-600">Minuten</span>
              {!customValid && (
                <span className="text-xs text-red-600">1 bis {MAX_AUTO_SYNC}</span>
              )}
            </div>
          )}
        </div>
        )}
        {activeTab === 'backup' && !connected && standalone && (
          <BackupPanel store={deps.store} invoke={invoke} onToast={onToast} onBusy={setPanelBusy} />
        )}
        {activeTab === 'server' && (
        <form
          className="flex flex-col gap-3 px-6 py-4"
          onSubmit={(e) => {
            e.preventDefault();
            void handleConnect();
          }}
        >
          <div>
            <p className="mt-1 text-xs text-stone-500">
              {connected
                ? `Verbunden mit ${currentServerUrl ?? 'dem Server'}. Zum Wechseln Zugangsdaten neu eingeben.`
                : 'Noch nicht verbunden: die App arbeitet eigenständig auf diesem Gerät.'}
            </p>
          </div>
          <Field id="connect-url" label="Server-URL" inputMode="url" value={serverUrl} onChange={setServerUrl} placeholder={SERVER_URL_PLACEHOLDER} />
          <Field id="connect-username" label="Benutzername" autoComplete="username" value={username} onChange={setUsername} />
          <Field id="connect-password" label="Kennwort" type="password" autoComplete="current-password" value={password} onChange={setPassword} />
          <Field id="connect-totp" label="2FA-Code (leer = keine)" inputMode="numeric" autoComplete="one-time-code" value={totp} onChange={setTotp} />
          <Field id="connect-device" label="Gerätename" value={deviceName} onChange={setDeviceName} />
          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">{error}</div>
          )}
          {busy && <span className="text-xs text-stone-500">Bitte warten ...</span>}
          <div className="mt-2 flex items-center gap-2 border-t border-line pt-4">{footer}</div>
        </form>
        )}
      </div>
      {removal && <RemoveServerDataDialog data={removal.data} reason={removal.reason} onAnswer={removal.resolve} />}
    </div>
  );
}
