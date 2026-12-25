// Stands in front of the app. After a locked start the app is not even mounted, so nothing
// touches the database. Later the app stays mounted under the lock screen: an open edit dialog
// must survive, but it can neither be seen nor reached (`inert`).
import { useEffect } from 'react';
import App from '../App';
import { applyDesign } from '../../../app/src/shared/design';
import { getShownDesign } from '../lib/settings';
import { useLock } from '../lib/useLock';
import { LockScreen } from './LockScreen';
import { SECONDARY } from './backup/styles';

export function LockGate() {
  const lock = useLock();
  useEffect(() => applyDesign(getShownDesign()), []);

  if (!lock.state || !lock.app) {
    if (!lock.error) return null;
    return (
      <main className="flex h-dvh flex-col items-center justify-center gap-3 bg-shell-bg p-6 text-center text-sm text-ink">
        <p role="alert">LiVault konnte nicht prüfen, ob der App-Schutz eingeschaltet ist: {lock.error}</p>
        <button type="button" onClick={() => void lock.refresh()} className={SECONDARY}>
          Erneut versuchen
        </button>
      </main>
    );
  }
  const screen = (overlay: boolean) => (
    <LockScreen
      api={lock.api}
      unlock={lock.unlock}
      overlay={overlay}
      finger={lock.state?.biometric === 'on'}
      refresh={lock.refresh}
    />
  );
  if (lock.state.locked) return screen(false);
  return (
    <>
      <div inert={lock.masked || lock.covered}>
        <App lock={lock.app} paused={lock.masked} unlocks={lock.unlocks} />
      </div>
      {lock.masked && screen(true)}
      {lock.covered && <div className="fixed inset-0 z-[110] bg-shell-bg" />}
    </>
  );
}
