// Backup file by hand, saved wherever the user wants.
import { useState } from 'react';
import { backupExport, backupPickSaveTarget, type InvokeFn } from '../../lib/bridge';
import { germanError, isUserCancel } from '../../lib/errors';
import { backupDateStamp, daysSince } from '../../lib/settings';
import { Field } from '../Field';
import { ERROR_BOX, PRIMARY } from './styles';

const MIN_PASSPHRASE = 8;
const REMIND_AFTER_DAYS = 14;

export function FilePage({ invoke, lastBackupAt, automatic, onExported, onToast, onBusy }: {
  invoke: InvokeFn;
  lastBackupAt: string | null;
  /** Copies to a NAS are set up, so nobody has to be reminded. */
  automatic: boolean;
  onExported: () => Promise<void>;
  onToast: (message: string, isError?: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = first.length >= MIN_PASSPHRASE && first === second;
  const days = lastBackupAt === null ? null : daysSince(lastBackupAt);
  const remind = !automatic && (lastBackupAt === null || (days !== null && days > REMIND_AFTER_DAYS));

  async function save() {
    if (!ready || busy) return;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      // null: the dialog was cancelled. Android has no dialog here and hands the name back.
      const target = await backupPickSaveTarget(invoke, `livault-backup-${backupDateStamp()}.db`);
      if (target === null) return;
      const written = await backupExport(invoke, { passphrase: first, targetPath: target });
      onToast(`Sicherung erstellt: ${written}`);
      setFirst('');
      setSecond('');
      await onExported();
    } catch (e) {
      if (!isUserCancel(e)) setError(germanError(e));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {remind && (
        <p className="text-sm text-stone-600">
          {days === null ? 'Noch nie gesichert.' : `Letzte Sicherung vor ${days} Tagen.`} Unter „Automatisch“ kann die
          App das für dich auf einem NAS erledigen.
        </p>
      )}
      <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
        <Field id="backup-pass-1" label="Passphrase" type="password" autoComplete="new-password" value={first} onChange={setFirst} />
        <Field id="backup-pass-2" label="Wiederholung" type="password" autoComplete="new-password" value={second} onChange={setSecond} />
      </div>
      {first.length > 0 && (
        <p className="text-sm text-amber-700" role="note">
          Die Passphrase kann nicht wiederhergestellt werden. Ohne sie lässt sich die Sicherung nicht öffnen.
        </p>
      )}
      {second.length > 0 && first !== second && <p className="text-sm text-red-600">Die Passphrasen stimmen nicht überein.</p>}
      {first.length > 0 && first.length < MIN_PASSPHRASE && <p className="text-sm text-red-600">Mindestens {MIN_PASSPHRASE} Zeichen.</p>}
      <div>
        <button type="submit" disabled={busy || !ready} className={PRIMARY}>
          {busy ? 'Bitte warten ...' : 'Sicherungsdatei erstellen'}
        </button>
      </div>
      {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
    </form>
  );
}
