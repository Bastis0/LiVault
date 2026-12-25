// Asks for the app password: at the start in place of the app, later on top of it.
import { useEffect, useRef, useState, type RefObject } from 'react';
import logo from '../../../app/public/LiVault_Icon.png';
import { LockFailure, type LockApi } from '../lib/bridge';
import { lockErrorText } from '../lib/errors';
import { useBackClose } from '../lib/useBackClose';
import { ERROR_BOX, PRIMARY, SECONDARY } from './backup/styles';

interface Props {
  api: LockApi;
  unlock: (verify: () => Promise<void>) => Promise<void>;
  /** The app is still open underneath. */
  overlay: boolean;
  /** Unlocking with the fingerprint is set up. */
  finger: boolean;
  /** Reads the lock state again: an invalid fingerprint entry is switched off. */
  refresh: () => Promise<void>;
}

/** Back must not reach the dialog under the lock screen. */
function SwallowBack() {
  useBackClose(() => {});
  return null;
}

export function LockScreen({ api, unlock, overlay, finger, refresh }: Props) {
  const [forgotten, setForgotten] = useState(false);
  // Asked by itself only once, not again after coming back from the help page.
  const asked = useRef(false);
  return (
    <main className="fixed inset-0 z-[100] flex overflow-y-auto bg-shell-bg p-4 text-ink">
      {overlay && <SwallowBack />}
      <div className="m-auto w-full max-w-sm rounded-lg border border-line bg-white p-6">
        <div className="mb-5 flex items-center gap-3">
          <img src={logo} alt="" className="h-10 w-10" />
          <h1 className="text-lg font-semibold">LiVault ist gesperrt</h1>
        </div>
        {forgotten ? (
          <ForgottenPassword api={api} onBack={() => setForgotten(false)} />
        ) : (
          <PasswordForm api={api} unlock={unlock} finger={finger} asked={asked} refresh={refresh} onForgotten={() => setForgotten(true)} />
        )}
      </div>
    </main>
  );
}

function PasswordForm({ api, unlock, finger, asked, refresh, onForgotten }: Omit<Props, 'overlay'> & {
  asked: RefObject<boolean>;
  onForgotten: () => void;
}) {
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  // Also after every attempt, when the field is enabled again.
  useEffect(() => {
    if (!busy) input.current?.focus();
  }, [busy]);

  useEffect(() => {
    if (seconds <= 0) return;
    const timer = setTimeout(() => setSeconds(seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);

  async function submit() {
    if (busy || seconds > 0 || password === '') return;
    setBusy(true);
    setError(null);
    try {
      await unlock(() => api.unlock(password));
    } catch (e) {
      setError(lockErrorText(e));
      setSeconds(e instanceof LockFailure ? e.seconds : 0);
      setPassword('');
      setVisible(false);
      setBusy(false);
    }
  }

  async function askFinger() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlock(() => api.unlockBiometric());
    } catch (e) {
      setError(lockErrorText(e) || null);
      setBusy(false);
      await refresh();
    }
  }
  const askFingerRef = useRef(askFinger);
  askFingerRef.current = askFinger;

  // The lock screen may come up while the app is in the background; wait until it is seen.
  useEffect(() => {
    if (!finger) return;
    const ask = () => {
      if (asked.current || document.visibilityState !== 'visible') return;
      asked.current = true;
      void askFingerRef.current();
    };
    ask();
    document.addEventListener('visibilitychange', ask);
    return () => document.removeEventListener('visibilitychange', ask);
  }, [finger, asked]);

  return (
    <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div>
        <label htmlFor="lock-password" className="mb-1 block text-sm font-medium text-stone-700">App-Kennwort</label>
        <div className="flex gap-2">
          <input
            ref={input}
            id="lock-password"
            type={visible ? 'text' : 'password'}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={password}
            disabled={busy}
            onChange={(e) => setPassword(e.target.value)}
            aria-describedby={error ? 'lock-error' : undefined}
            className="h-11 min-w-0 flex-1 rounded-md border border-line-strong px-3 text-base outline-none focus:border-brand focus:ring-1 focus:ring-brand"
          />
          <button
            type="button"
            aria-pressed={visible}
            onClick={() => setVisible(!visible)}
            className="h-11 rounded-md border border-line-strong bg-white px-3 text-sm text-stone-700 hover:bg-shell-hover"
          >
            Anzeigen
          </button>
        </div>
      </div>
      {error && (
        <p id="lock-error" role="alert" className={ERROR_BOX}>
          {error}
        </p>
      )}
      <button type="submit" disabled={busy || seconds > 0 || password === ''} className={`${PRIMARY} h-11`}>
        {busy ? 'Bitte warten ...' : seconds > 0 ? `Nächster Versuch in ${seconds} s` : 'Entsperren'}
      </button>
      {finger && (
        <button type="button" onClick={() => void askFinger()} disabled={busy} className={`${SECONDARY} h-11`}>
          Mit Fingerabdruck entsperren
        </button>
      )}
      <button type="button" onClick={onForgotten} className="h-11 self-center px-2 text-sm text-brand underline underline-offset-4 hover:text-brand-dark">
        Kennwort vergessen?
      </button>
    </form>
  );
}

function ForgottenPassword({ api, onBack }: { api: LockApi; onBack: () => void }) {
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reset() {
    if (!understood || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.reset();
      // Drops everything the running app still holds, including a sync on its way.
      window.location.reload();
    } catch (e) {
      setError(lockErrorText(e));
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 text-sm">
      <h2 className="text-base font-semibold">Kennwort vergessen</h2>
      <p>
        LiVault kann das Kennwort nicht zurücksetzen. Du kannst nur alle Daten auf diesem Gerät löschen und neu beginnen:
      </p>
      <ul className="list-disc space-y-2 pl-5">
        <li>
          <strong className="font-semibold">Mit Server:</strong> Danach neu verbinden, die Einträge kommen vom Server zurück.
          Noch nicht synchronisierte Änderungen sind verloren. Das alte Gerät in der Web-App unter „Geräte“ entfernen.
        </li>
        <li>
          <strong className="font-semibold">Ohne Server:</strong> Die Einträge sind nur mit einer Sicherung wiederherstellbar.
        </li>
      </ul>
      <label className="flex items-start gap-3 py-1">
        <input
          type="checkbox"
          checked={understood}
          disabled={busy}
          onChange={(e) => setUnderstood(e.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 accent-brand"
        />
        Ich habe verstanden, dass die Daten auf diesem Gerät gelöscht werden.
      </label>
      {error && <p role="alert" className={ERROR_BOX}>{error}</p>}
      <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
        <button type="button" autoFocus onClick={onBack} disabled={busy} className={SECONDARY}>
          Abbrechen
        </button>
        <button
          type="button"
          onClick={() => void reset()}
          disabled={!understood || busy}
          className="h-10 rounded-md border border-red-300 bg-white px-4 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          {busy ? 'Bitte warten ...' : 'Alles löschen'}
        </button>
      </div>
    </div>
  );
}
