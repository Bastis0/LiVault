// Restore from a file or directly from the NAS: choose the source, check the
// passphrase, confirm. The database is only replaced after the confirmation.
import { useEffect, useState } from 'react';
import {
  backupInfo,
  backupPickSource,
  backupRestore,
  type BackupInfoDto,
  type InvokeFn,
} from '../../lib/bridge';
import { backdropClose } from '../../lib/backdrop';
import { germanError, isUserCancel } from '../../lib/errors';
import {
  formatSize,
  formatTime,
  groupByDevice,
  stampToDate,
  TARGET_KINDS,
  TARGET_TITLES,
  unknownCertificate,
  type OffsiteState,
  type RemoteBackup,
  type TargetInput,
  type TargetKind,
  type offsite,
} from '../../lib/offsite';
import type { EntryOrigins } from '../../lib/settings';
import { Field } from '../Field';
import { ERROR_BOX, PRIMARY, SECONDARY } from './styles';
import { CertificateBox, TARGET_FIELDS, TargetFields } from './TargetFields';

/** Reload of the whole app after a restore, once the toast was readable. */
const RELOAD_MS = 6500;
/** With the one-time passphrase of the pre-restore backup the user needs time to write it down. */
const RELOAD_WITH_PASSPHRASE_MS = 45_000;

/** A chosen backup, local or already downloaded. */
interface Source {
  path: string;
  label: string;
  /** Where it came from, to offer that place for future copies. */
  target?: { kind: TargetKind; input: TargetInput };
}

function NasSource({ api, kind, state, disabled, onFetched, onBusy }: {
  api: ReturnType<typeof offsite>;
  kind: TargetKind;
  state: OffsiteState;
  disabled: boolean;
  onFetched: (source: Source) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [config, setConfig] = useState<Record<string, string>>(state[kind].config ?? {});
  const [password, setPassword] = useState('');
  const [trusted, setTrusted] = useState<string | undefined>(undefined);
  const [certificate, setCertificate] = useState<string | null>(null);
  const [found, setFound] = useState<RemoteBackup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const input = (fingerprint = trusted): TargetInput => ({
    enabled: true,
    config: { ...Object.fromEntries(TARGET_FIELDS[kind].map(({ key }) => [key, ''])), ...config },
    ...(password ? { password } : {}),
    ...(fingerprint ? { fingerprint } : {}),
  });

  async function work(task: () => Promise<void>) {
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      await task();
    } catch (e) {
      const unknown = unknownCertificate(e);
      setCertificate(unknown);
      if (!unknown) setError(germanError(e));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  const list = (fingerprint?: string) =>
    work(async () => {
      setFound(await api.list(kind, input(fingerprint)));
      if (fingerprint) setTrusted(fingerprint);
      setCertificate(null);
    });

  const fetch = (backup: RemoteBackup) =>
    work(async () => {
      const used = input();
      const path = await api.fetch(kind, used, backup.name);
      onFetched({
        path,
        label: `${backup.device}, ${formatTime(stampToDate(backup.stamp))}`,
        target: { kind, input: used },
      });
    });

  function change(next: () => void) {
    next();
    setFound(null);
    setCertificate(null);
    setTrusted(undefined);
  }

  return (
    <div className="flex flex-col gap-3">
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void list(); }}>
        <TargetFields
          idPrefix={`restore-${kind}`}
          kind={kind}
          config={config}
          password={password}
          passwordSet={state[kind].password_set}
          onConfig={(c) => change(() => setConfig(c))}
          onPassword={(p) => change(() => setPassword(p))}
        />
        {certificate && (
          <CertificateBox fingerprint={certificate} action="Zertifikat vertrauen und fortfahren" disabled={busy} onTrust={() => void list(certificate)} />
        )}
        <div>
          <button type="submit" disabled={busy || disabled} className={PRIMARY}>
            {busy ? 'Bitte warten ...' : 'Sicherungen anzeigen'}
          </button>
        </div>
      </form>
      {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
      {found?.length === 0 && (
        <p role="status" className="text-sm text-stone-600">
          In diesem Ordner liegt keine Sicherung einer LiVault-App. Sicherungen des Servers lassen sich hier nicht einspielen.
        </p>
      )}
      {found && groupByDevice(found).map((group) => (
        <section key={group.id} aria-label={`Sicherungen von ${group.device}`}>
          <h3 className="text-sm font-semibold">{group.device}</h3>
          <ul className="mt-1 divide-y divide-line rounded-md border border-line-strong">
            {group.backups.map((b) => (
              <li key={b.name}>
                <button
                  type="button"
                  disabled={busy || disabled}
                  onClick={() => void fetch(b)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-sm hover:bg-shell-hover disabled:opacity-50"
                >
                  <span>{formatTime(stampToDate(b.stamp))}</span>
                  <span className="text-stone-600">{formatSize(b.size)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function RestorePage({ api, invoke, state, entries, onToast, onBusy }: {
  api: ReturnType<typeof offsite>;
  invoke: InvokeFn;
  state: OffsiteState | null;
  entries: EntryOrigins;
  onToast: (message: string, isError?: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [from, setFrom] = useState<'file' | TargetKind>('file');
  const [source, setSource] = useState<Source | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [info, setInfo] = useState<BackupInfoDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preBackup, setPreBackup] = useState(true);
  const [keepTarget, setKeepTarget] = useState(true);
  // Set once the restore ran; everything stays disabled until the reload.
  const [restored, setRestored] = useState(false);

  // A download that is not used any more must not stay on the device.
  useEffect(() => () => void api.discard().catch(() => {}), [api]);

  // Without own entries such a backup would be empty.
  const wantsPreBackup = preBackup && entries.own > 0;
  const offerTarget = source?.target !== undefined && !state?.[source.target.kind].enabled;

  function reset() {
    if (source?.target) void api.discard().catch(() => {});
    setSource(null);
    setPassphrase('');
    setInfo(null);
    setError(null);
    setPreBackup(true);
    setKeepTarget(true);
  }

  async function pick() {
    setError(null);
    try {
      const path = await backupPickSource(invoke);
      if (path !== null) setSource({ path, label: path });
    } catch (e) {
      if (!isUserCancel(e)) setError(germanError(e));
    }
  }

  async function verify() {
    if (!source || passphrase === '') return;
    setBusy(true);
    setError(null);
    try {
      setInfo(await backupInfo(invoke).invoke(passphrase, source.path));
    } catch (e) {
      setError(germanError(e));
    } finally {
      setBusy(false);
    }
  }

  async function restore() {
    if (!source || !info || restored) return;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const outcome = await backupRestore(invoke, { passphrase, sourcePath: source.path, preBackup: wantsPreBackup });
      setRestored(true);
      // The reload would skip the cleanup of this page.
      if (source.target) await api.discard().catch(() => {});
      const lines = ['Sicherung eingespielt.'];
      let failed = false;
      if (wantsPreBackup && outcome.pre_backup_path === null) {
        lines.push('Vorher-Sicherung fehlgeschlagen, Einspielen trotzdem durchgeführt.');
        failed = true;
      } else if (outcome.pre_backup_passphrase !== null) {
        lines.push(`Passphrase der vorher-Sicherung (einmalig sichtbar): ${outcome.pre_backup_passphrase}`);
      }
      if (source.target && offerTarget && keepTarget) {
        try {
          if (!state?.passphrase_set) await api.savePassphrase(passphrase);
          await api.saveTarget(source.target.kind, source.target.input);
        } catch (e) {
          lines.push(`Die Ablage ließ sich nicht übernehmen: ${germanError(e)}`);
          failed = true;
        }
      }
      onToast(lines.join('\n'), failed);
      // Reload on the restored database, but leave time to read.
      setTimeout(
        () => location.reload(),
        failed || outcome.pre_backup_passphrase !== null ? RELOAD_WITH_PASSPHRASE_MS : RELOAD_MS,
      );
    } catch (e) {
      setError(germanError(e));
      setBusy(false);
      onBusy(false);
    }
  }

  if (!source) {
    const options: [typeof from, string][] = [['file', 'Datei'], ...TARGET_KINDS.map((k): [TargetKind, string] => [k, TARGET_TITLES[k]])];
    return (
      <div className="flex flex-col gap-3">
        <fieldset className="flex flex-col text-sm">
          <legend className="mb-1 text-stone-600">Wo liegt die Sicherung?</legend>
          {options.map(([key, label]) => (
            <label key={key} className="flex min-h-10 cursor-pointer items-center gap-2">
              <input type="radio" name="restore-from" checked={from === key} disabled={busy || (key !== 'file' && !state)} onChange={() => { setFrom(key); setError(null); }} className="h-4 w-4 accent-brand" />
              {label}
            </label>
          ))}
        </fieldset>
        {from === 'file' ? (
          <div>
            <button type="button" onClick={() => void pick()} disabled={busy} className={PRIMARY}>Datei auswählen</button>
          </div>
        ) : state && (
          <NasSource
            key={from}
            api={api}
            kind={from}
            state={state}
            disabled={busy}
            onFetched={(s) => { setSource(s); setError(null); }}
            onBusy={(b) => { setBusy(b); onBusy(b); }}
          />
        )}
        {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
      </div>
    );
  }

  return (
    <>
      <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
        <p className="break-all text-sm text-stone-600">Ausgewählt: {source.label}</p>
        <Field id="backup-source-pass" label="Passphrase" type="password" autoComplete="off" value={passphrase} onChange={setPassphrase} />
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={reset} disabled={busy} className={SECONDARY}>Abbrechen</button>
          <button type="submit" disabled={busy || passphrase === ''} className={PRIMARY}>{busy ? 'Bitte warten ...' : 'Prüfen'}</button>
        </div>
        {error && !info && <p role="alert" className={ERROR_BOX}>{error}</p>}
      </form>
      {info && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
          {...backdropClose(() => { if (!restored && !busy) reset(); })}
        >
          <div role="dialog" aria-modal="true" aria-label="Sicherung einspielen" className="flex max-h-full w-full max-w-md flex-col overflow-y-auto rounded-lg bg-shell-bg shadow-xl">
            <div className="flex items-center justify-between border-b border-line bg-shell-surface px-6 py-3">
              <h2 className="text-base font-semibold text-brand-dark">Sicherung einspielen</h2>
              <button type="button" onClick={reset} disabled={restored || busy} className={SECONDARY}>Abbrechen</button>
            </div>
            <div className="flex flex-col gap-3 px-6 py-4 text-sm">
              <p>Inhalt der Sicherung: {info.entries} {info.entries === 1 ? 'Eintrag' : 'Einträge'}, {info.attachments} {info.attachments === 1 ? 'Anhang' : 'Anhänge'}.</p>
              <p>{entries.own + entries.server > 0 ? 'Vorhandene Daten auf diesem Gerät werden ersetzt.' : 'Auf diesem Gerät sind noch keine Einträge.'}</p>
              {entries.server > 0 && (
                <p className="font-medium text-red-700">
                  Einträge von einem Server ({entries.server}) gehen dabei auf diesem Gerät verloren und werden
                  auch vorher nicht gesichert.
                </p>
              )}
              {entries.own > 0 && (
                <label className="flex min-h-10 cursor-pointer select-none items-center gap-2">
                  <input type="checkbox" checked={preBackup} disabled={restored || busy} onChange={(e) => setPreBackup(e.target.checked)} className="h-4 w-4 accent-brand" />
                  Aktuelle Daten vorher sichern
                </label>
              )}
              {offerTarget && (
                <label className="flex min-h-10 cursor-pointer select-none items-center gap-2">
                  <input type="checkbox" checked={keepTarget} disabled={restored || busy} onChange={(e) => setKeepTarget(e.target.checked)} className="h-4 w-4 accent-brand" />
                  Diese Ablage auch für künftige Sicherungen verwenden
                </label>
              )}
              {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
              {restored && <p role="status" className="text-stone-600">Die App startet neu, um die eingespielten Daten zu laden ...</p>}
              <div className="flex justify-end border-t border-line pt-4">
                <button type="button" onClick={() => void restore()} disabled={restored || busy} className={PRIMARY}>Einspielen</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
