// Settings: app lock. Switching it on and off, the lock time and the password.
import { useEffect, useState } from 'react';
import type { SqlStore } from '../../../clients/core/src/store';
import type { InvokeFn } from '../lib/bridge';
import { lockErrorText } from '../lib/errors';
import { LOCK_CHOICES, LOCK_ONLY_AT_START, type LockAfter } from '../lib/lockTimer';
import { daysSince, getLastBackupAt, getLockAfter, setLockAfter } from '../lib/settings';
import { isAndroid } from '../lib/connect';
import { enabledTargets, offsite } from '../lib/offsite';
import type { AppLock } from '../lib/useLock';
import { ERROR_BOX, PRIMARY, SECONDARY } from './backup/styles';
import { Field } from './Field';

const MIN_PASSWORD = 8;
const BACKUP_FRESH_DAYS = 30;

interface Props {
  lock: AppLock;
  store: SqlStore;
  invoke: InvokeFn;
  /** No server: only a backup helps against a forgotten password. */
  standalone: boolean;
  onOpenBackup: () => void;
  onToast: (message: string, isError?: boolean) => void;
  onBusy: (busy: boolean) => void;
}

function choiceLabel(after: LockAfter): string {
  if (after === LOCK_ONLY_AT_START) return 'Nur beim Start';
  if (after === 0) return 'Sofort beim Verlassen der App';
  return isAndroid() ? `Nach ${after} Minuten im Hintergrund` : `Nach ${after} Minuten ohne Eingabe`;
}

export function SecurityPanel(props: Props) {
  return (
    <div className="flex flex-col gap-4 px-6 pt-4 pb-6 text-sm">
      {props.lock.state.enabled ? <LockOn {...props} /> : <LockOff {...props} />}
    </div>
  );
}

/** Runs one lock call at a time and keeps its error. */
function useLockCall({ lock, onToast, onBusy }: Pick<Props, 'lock' | 'onToast' | 'onBusy'>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(call: () => Promise<void>, done: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      await call();
      onToast(done);
      return true;
    } catch (e) {
      setError(lockErrorText(e) || null);
      return false;
    } finally {
      // Also after a failure: part of it may have happened.
      await lock.refresh();
      setBusy(false);
      onBusy(false);
    }
  }
  return { busy, error, run };
}

function PasswordPair({ first, second, onFirst, onSecond }: {
  first: string;
  second: string;
  onFirst: (v: string) => void;
  onSecond: (v: string) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
        <Field id="lock-new-1" label="Neues App-Kennwort" type="password" autoComplete="new-password" value={first} onChange={onFirst} />
        <Field id="lock-new-2" label="Wiederholung" type="password" autoComplete="new-password" value={second} onChange={onSecond} />
      </div>
      {first !== '' && [...first].length < MIN_PASSWORD && <p className="text-red-600">Mindestens {MIN_PASSWORD} Zeichen.</p>}
      {second !== '' && first !== second && <p className="text-red-600">Die Kennwörter stimmen nicht überein.</p>}
    </>
  );
}

const pairReady = (first: string, second: string) => [...first].length >= MIN_PASSWORD && first === second;

function LockOff(props: Props) {
  const { lock, store, invoke, standalone, onOpenBackup } = props;
  const { busy, error, run } = useLockCall(props);
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [backupMissing, setBackupMissing] = useState(false);

  useEffect(() => {
    if (!standalone) return;
    let alive = true;
    const recent = (at: string | null) => at !== null && (daysSince(at) ?? 0) <= BACKUP_FRESH_DAYS;
    void Promise.all([getLastBackupAt(store), offsite(invoke).state()])
      .then(([file, nas]) => {
        // A copy on the NAS stays good for as long as nothing has changed since.
        const onNas = enabledTargets(nas).some((kind) => {
          const { saved_at, pending_since } = nas[kind].status;
          return saved_at !== null && (pending_since === null || recent(pending_since));
        });
        if (alive) setBackupMissing(!recent(file) && !onNas);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [store, invoke, standalone]);

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (pairReady(first, second)) void run(() => lock.api.enable(first), 'Der App-Schutz ist eingeschaltet.');
      }}
    >
      <p>
        Mit dem App-Schutz fragt LiVault auf diesem Gerät bei jedem Start nach einem Kennwort. Ohne das Kennwort lassen sich
        die Einträge nicht entschlüsseln.
      </p>
      <p>
        <strong className="font-semibold">Ein vergessenes Kennwort lässt sich nicht zurücksetzen.</strong>{' '}
        {standalone
          ? 'Dann hilft nur eine Sicherung.'
          : 'Dann werden die Daten auf diesem Gerät gelöscht und du verbindest es neu. Noch nicht synchronisierte Änderungen sind verloren.'}
      </p>
      {backupMissing && (
        <div role="note" className="flex flex-col items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">
          Es gibt keine aktuelle Sicherung deiner Einträge.
          <button type="button" onClick={onOpenBackup} className="h-10 rounded-md border border-amber-400 bg-white px-3 hover:bg-amber-100">
            Sicherung öffnen
          </button>
        </div>
      )}
      <PasswordPair first={first} second={second} onFirst={setFirst} onSecond={setSecond} />
      {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
      <div>
        <button type="submit" disabled={busy || !pairReady(first, second)} className={PRIMARY}>
          {busy ? 'Bitte warten ...' : 'App-Schutz einschalten'}
        </button>
      </div>
    </form>
  );
}

function LockOn(props: Props) {
  const { lock, store, onToast } = props;
  const { busy, error, run } = useLockCall(props);
  const [after, setAfter] = useState<LockAfter | null>(null);
  const [task, setTask] = useState<'change' | 'off' | 'finger' | null>(null);
  const [password, setPassword] = useState('');
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');

  useEffect(() => {
    let alive = true;
    void getLockAfter(store).then((value) => {
      if (alive) setAfter(value);
    }).catch(() => {});
    return () => {
      alive = false;
    };
  }, [store]);

  async function chooseAfter(value: LockAfter) {
    try {
      await setLockAfter(store, value);
      setAfter(value);
      lock.setAfter(value);
    } catch (e) {
      onToast(lockErrorText(e), true);
    }
  }

  function open(next: 'change' | 'off' | 'finger' | null) {
    setTask(next);
    setPassword('');
    setFirst('');
    setSecond('');
  }

  async function submit() {
    const ok =
      task === 'change'
        ? await run(() => lock.api.change(password, first), 'Das App-Kennwort ist geändert.')
        : task === 'finger'
          ? await run(() => lock.api.biometricEnable(password), 'Du kannst LiVault jetzt mit dem Fingerabdruck entsperren.')
          : await run(() => lock.api.disable(password), 'Der App-Schutz ist ausgeschaltet.');
    if (ok) open(null);
    else setPassword('');
  }

  const ready = password !== '' && (task !== 'change' || pairReady(first, second));
  const finger = lock.state.biometric;
  const titles = { change: 'Kennwort ändern', off: 'App-Schutz ausschalten', finger: 'Fingerabdruck einschalten' };
  // "At once" only makes sense where apps are left and not just put aside.
  const choices = LOCK_CHOICES.filter((c) => c !== 0 || isAndroid());

  return (
    <>
      <p>Der App-Schutz ist eingeschaltet. LiVault fragt bei jedem Start nach dem Kennwort.</p>
      <div>
        <label htmlFor="lock-after" className="mb-1 block text-xs font-medium text-stone-600">Außerdem sperren</label>
        <select
          id="lock-after"
          value={after ?? ''}
          disabled={after === null}
          onChange={(e) => void chooseAfter(Number(e.target.value) as LockAfter)}
          className="h-10 w-full rounded-md border border-line-strong bg-white px-3 text-sm outline-none focus:border-brand"
        >
          {choices.map((c) => (
            <option key={c} value={c}>{choiceLabel(c)}</option>
          ))}
        </select>
      </div>
      {task === null ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => open('change')} className={SECONDARY}>Kennwort ändern</button>
          {finger === 'off' && (
            <button type="button" onClick={() => open('finger')} className={SECONDARY}>Fingerabdruck einschalten</button>
          )}
          {finger === 'on' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => lock.api.biometricDisable(), 'Der Fingerabdruck ist ausgeschaltet.')}
              className={SECONDARY}
            >
              Fingerabdruck ausschalten
            </button>
          )}
          <button type="button" onClick={() => open('off')} className={SECONDARY}>App-Schutz ausschalten</button>
          {finger === 'none_enrolled' && (
            <p className="w-full text-stone-600">
              Für das Entsperren mit dem Fingerabdruck richte zuerst einen in den Einstellungen des Geräts ein.
            </p>
          )}
          {error && <p role="alert" className={`w-full ${ERROR_BOX}`}>{error}</p>}
        </div>
      ) : (
        <form
          className="flex flex-col gap-3 border-t border-line pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) void submit();
          }}
        >
          <h3 className="font-semibold">{titles[task]}</h3>
          {task === 'change' && finger === 'on' && <p>Den Fingerabdruck danach bitte neu einschalten.</p>}
          {task === 'finger' && <p>Das Kennwort funktioniert weiterhin. Neu angelernte Finger schalten den Fingerabdruck ab.</p>}
          {task === 'off' && <p>Danach öffnet sich LiVault auf diesem Gerät ohne Kennwort.</p>}
          <Field id="lock-current" label="Bisheriges App-Kennwort" type="password" autoComplete="off" value={password} onChange={setPassword} />
          {task === 'change' && <PasswordPair first={first} second={second} onFirst={setFirst} onSecond={setSecond} />}
          {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" disabled={busy} onClick={() => open(null)} className={SECONDARY}>Abbrechen</button>
            <button type="submit" disabled={busy || !ready} className={PRIMARY}>
              {busy ? 'Bitte warten ...' : task === 'change' ? 'Kennwort ändern' : task === 'finger' ? 'Einschalten' : 'Ausschalten'}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
