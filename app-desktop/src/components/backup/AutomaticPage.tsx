// Automatic encrypted copies to a NAS: passphrase, device name and the two targets.
import { useCallback, useEffect, useState } from 'react';
import { germanError } from '../../lib/errors';
import {
  enabledTargets,
  formatTime,
  MIN_OFFSITE_PASSPHRASE,
  TARGET_KINDS,
  TARGET_TITLES,
  unknownCertificate,
  type OffsiteState,
  type TargetInput,
  type TargetKind,
  type offsite,
} from '../../lib/offsite';
import { Field } from '../Field';
import { ERROR_BOX, PRIMARY, SECONDARY } from './styles';
import { CertificateBox, TARGET_FIELDS, TargetFields } from './TargetFields';

type Api = ReturnType<typeof offsite>;
type Toast = (message: string, isError?: boolean) => void;

function Passphrase({ api, isSet, onSaved, onToast }: { api: Api; isSet: boolean; onSaved: () => Promise<void>; onToast: Toast }) {
  const [editing, setEditing] = useState(false);
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (first.trim().length < MIN_OFFSITE_PASSPHRASE) {
      return setError(`Die Passphrase braucht mindestens ${MIN_OFFSITE_PASSPHRASE} Zeichen.`);
    }
    if (first !== second) return setError('Die beiden Eingaben stimmen nicht überein.');
    setBusy(true);
    setError(null);
    try {
      await api.savePassphrase(first);
      onToast('Passphrase gespeichert');
      setFirst('');
      setSecond('');
      setEditing(false);
      await onSaved();
    } catch (e) {
      setError(germanError(e));
    } finally {
      setBusy(false);
    }
  }

  if (isSet && !editing) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p>
          <span className="font-medium">Passphrase ist festgelegt.</span>{' '}
          <span className="text-stone-600">Sie wird nicht mehr angezeigt.</span>
        </p>
        <button type="button" onClick={() => setEditing(true)} className={SECONDARY}>Ändern</button>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <Field id="offsite-pass-1" label={`Passphrase (mindestens ${MIN_OFFSITE_PASSPHRASE} Zeichen)`} type="password" autoComplete="new-password" value={first} onChange={setFirst} />
      <Field id="offsite-pass-2" label="Wiederholen" type="password" autoComplete="new-password" value={second} onChange={setSecond} />
      <p className="text-sm text-stone-600">
        Bewahre die Passphrase in deinem Passwortmanager auf, nicht nur auf diesem Gerät. Ohne sie lassen sich die
        Kopien nicht einspielen.{isSet && ' Vorhandene Kopien behalten die bisherige Passphrase.'}
      </p>
      {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
      <div className="flex flex-wrap gap-2">
        {isSet && <button type="button" onClick={() => setEditing(false)} className={SECONDARY}>Abbrechen</button>}
        <button type="submit" disabled={busy} className={PRIMARY}>{busy ? 'Speichert ...' : 'Passphrase speichern'}</button>
      </div>
    </form>
  );
}

function DeviceName({ name, dirty, onName, onSave, onToast }: {
  name: string;
  dirty: boolean;
  onName: (name: string) => void;
  onSave: () => Promise<void>;
  onToast: Toast;
}) {
  async function save() {
    try {
      await onSave();
      onToast('Gerätename gespeichert');
    } catch (e) {
      onToast(germanError(e), true);
    }
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Field id="offsite-device" label="Gerätename in den Dateinamen" autoComplete="off" value={name} onChange={onName} />
        </div>
        {dirty && <button type="submit" className={SECONDARY}>Speichern</button>}
      </div>
      {dirty && <p role="status" className="text-sm font-medium">Geändert, aber noch nicht gespeichert.</p>}
    </form>
  );
}

function Target({ api, kind, state, onSave, onSaved, onToast, onDirty }: {
  api: Api;
  kind: TargetKind;
  state: OffsiteState;
  /** Runs before the target is stored: the first copy may start right after. */
  onSave: () => Promise<void>;
  onSaved: () => Promise<void>;
  onToast: Toast;
  /** Copies use the stored values, so the page has to know about pending edits. */
  onDirty: (kind: TargetKind, dirty: boolean) => void;
}) {
  const saved = state[kind];
  const title = TARGET_TITLES[kind];
  const [enabled, setEnabled] = useState(saved.enabled);
  const [config, setConfig] = useState<Record<string, string>>(saved.config ?? {});
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [certificate, setCertificate] = useState<string | null>(null);

  const dirty =
    enabled !== saved.enabled ||
    password !== '' ||
    TARGET_FIELDS[kind].some(({ key }) => (config[key] ?? '') !== (saved.config?.[key] ?? ''));
  useEffect(() => onDirty(kind, dirty), [kind, dirty, onDirty]);

  async function run(action: 'test' | 'save', fingerprint?: string) {
    const input: TargetInput = {
      enabled,
      config: { ...Object.fromEntries(TARGET_FIELDS[kind].map(({ key }) => [key, ''])), ...config },
      ...(password ? { password } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
    setBusy(action);
    setError(null);
    try {
      if (action === 'test') await api.test(kind, input);
      if (action === 'save' || fingerprint) {
        await onSave();
        await api.saveTarget(kind, input);
        onToast(`${title} gespeichert`);
        await onSaved();
      } else {
        onToast(
          `Verbindung klappt: Datei geschrieben, gelesen und gelöscht.${dirty ? ' Die Angaben sind noch nicht gespeichert.' : ''}`,
        );
      }
      setCertificate(null);
    } catch (e) {
      const unknown = unknownCertificate(e);
      setCertificate(unknown);
      if (!unknown) setError(germanError(e));
    } finally {
      setBusy(null);
    }
  }

  const status = saved.status;
  return (
    <section className="flex flex-col gap-3 border-t border-line pt-4">
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm">
        <span>
          <span className="block font-semibold">{title}</span>
          <span className="block text-stone-600">
            {!saved.enabled ? 'Ausgeschaltet' : status.saved_at ? `Letzte Kopie: ${formatTime(status.saved_at)}` : 'Noch keine Kopie'}
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label={title}
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="h-5 w-5 shrink-0 accent-brand"
        />
      </label>
      {saved.enabled && status.error && (
        <p role="alert" className={ERROR_BOX}>
          {status.error}
          {status.error_at && ` Letzter Versuch: ${formatTime(status.error_at)}.`} Die App versucht es von selbst erneut.
        </p>
      )}
      {(enabled || saved.config) && (
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void run('save'); }}>
          <TargetFields
            idPrefix={`offsite-${kind}`}
            kind={kind}
            config={config}
            password={password}
            passwordSet={saved.password_set}
            onConfig={(next) => { setConfig(next); setCertificate(null); }}
            onPassword={setPassword}
          />
          {certificate && (
            <CertificateBox
              fingerprint={certificate}
              action="Zertifikat vertrauen und speichern"
              disabled={busy !== null}
              onTrust={() => void run('test', certificate)}
            />
          )}
          {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
          {dirty && <p role="status" className="text-sm font-medium">Geändert, aber noch nicht gespeichert.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy !== null} onClick={() => void run('test')} className={SECONDARY}>
              {busy === 'test' ? 'Wird getestet ...' : 'Verbindung testen'}
            </button>
            <button type="submit" disabled={busy !== null} className={PRIMARY}>
              {busy === 'save' ? 'Speichert ...' : 'Speichern'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

export function AutomaticPage({ api, state, onReload, onToast, onBusy }: {
  api: Api;
  state: OffsiteState;
  onReload: () => Promise<void>;
  onToast: Toast;
  onBusy: (busy: boolean) => void;
}) {
  const [dirty, setDirty] = useState<Record<TargetKind, boolean>>({ smb: false, webdav: false });
  // Counted up after saving, so that form starts over with the stored values.
  const [saves, setSaves] = useState<Record<TargetKind, number>>({ smb: 0, webdav: 0 });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleDirty = useCallback((kind: TargetKind, value: boolean) => setDirty((d) => ({ ...d, [kind]: value })), []);
  const pending = dirty.smb || dirty.webdav;
  const [name, setName] = useState(state.device_name);
  const nameDirty = name.trim() !== state.device_name;

  /** Every save on this page includes the name, or a copy would silently carry the old one. */
  async function saveName() {
    if (!nameDirty) return;
    await api.saveDeviceName(name);
    await onReload();
  }

  async function backupNow() {
    setRunning(true);
    onBusy(true);
    setError(null);
    try {
      await saveName();
      await api.run(true);
      const fresh = await api.state();
      if (enabledTargets(fresh).every((k) => fresh[k].status.error === null)) onToast('Gesichert und auf dem NAS geprüft.');
      await onReload();
    } catch (e) {
      setError(germanError(e));
    } finally {
      setRunning(false);
      onBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-stone-600">
        Die App sichert deine Einträge verschlüsselt auf dein NAS, kurz nach dem Start und nach Änderungen, solange sie
        geöffnet ist.
      </p>
      <Passphrase api={api} isSet={state.passphrase_set} onSaved={onReload} onToast={onToast} />
      {state.passphrase_set && (
        <>
          <DeviceName name={name} dirty={nameDirty} onName={setName} onSave={saveName} onToast={onToast} />
          {TARGET_KINDS.map((kind) => (
            <Target
              key={`${kind}-${saves[kind]}`}
              api={api}
              kind={kind}
              state={state}
              onSave={saveName}
              onSaved={async () => {
                await onReload();
                setSaves((n) => ({ ...n, [kind]: n[kind] + 1 }));
              }}
              onToast={onToast}
              onDirty={handleDirty}
            />
          ))}
          {enabledTargets(state).length > 0 && (
            <div className="flex flex-col gap-2 border-t border-line pt-4">
              <div>
                <button type="button" disabled={running || pending || state.own_entries === 0} onClick={() => void backupNow()} className={PRIMARY}>
                  {running ? 'Wird übertragen ...' : 'Jetzt sichern'}
                </button>
              </div>
              {pending && <p className="text-sm text-stone-600">Zuerst die geänderten Angaben oben speichern.</p>}
              {state.own_entries === 0 && <p className="text-sm text-stone-600">Noch gibt es keine eigenen Einträge zu sichern.</p>}
              {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
