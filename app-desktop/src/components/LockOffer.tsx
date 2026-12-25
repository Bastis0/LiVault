// Asked once after the first connection to a server: protect this device?
import { useBackClose } from '../lib/useBackClose';
import { PRIMARY, SECONDARY } from './backup/styles';

export function LockOffer({ onAnswer }: { onAnswer: (setUp: boolean) => void }) {
  useBackClose(() => onAnswer(false));
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="lock-offer-title"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
    >
      <div className="w-full max-w-md rounded-lg bg-shell-bg shadow-xl">
        <h2 id="lock-offer-title" className="rounded-t-lg border-b border-line bg-shell-surface px-6 py-3 text-base font-semibold text-brand-dark">
          LiVault mit einem Kennwort schützen?
        </h2>
        <div className="flex flex-col gap-3 px-6 py-4 text-sm">
          <p>LiVault speichert die Einträge vom Server auch auf diesem Gerät. Mit dem App-Schutz fragt LiVault hier bei jedem Start nach einem Kennwort.</p>
          <p>Einschalten kannst du ihn auch später unter Einstellungen → Sicherheit.</p>
          <div className="mt-1 flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <button type="button" onClick={() => onAnswer(false)} className={SECONDARY}>Später</button>
            <button type="button" autoFocus onClick={() => onAnswer(true)} className={PRIMARY}>Einrichten</button>
          </div>
        </div>
      </div>
    </div>
  );
}
