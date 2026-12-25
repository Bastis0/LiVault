// Question before server data is removed from this device: on disconnect, or when
// the app is connected to another server or account.
import type { ServerDataCount } from '../../../clients/core/src/connect';
import { useBackClose } from '../lib/useBackClose';

interface Props {
  data: ServerDataCount;
  reason: 'disconnect' | 'connect';
  onAnswer: (ok: boolean) => void;
}

export function RemoveServerDataDialog({ data, reason, onAnswer }: Props) {
  useBackClose(() => onAnswer(false));
  const title = reason === 'disconnect' ? 'Verbindung trennen' : 'Server wechseln';
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="remove-server-data-title"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
      // The settings dialog underneath closes on a click on its own backdrop.
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="w-full max-w-md rounded-lg bg-shell-bg shadow-xl">
        <h2 id="remove-server-data-title" className="rounded-t-lg border-b border-line bg-shell-surface px-6 py-3 text-base font-semibold text-brand-dark">
          {title}
        </h2>
        <div className="flex flex-col gap-3 px-6 py-4 text-sm">
          {data.entries > 0 ? (
            <p>
              {data.entries === 1 ? '1 Eintrag' : `${data.entries} Einträge`} vom {reason === 'connect' ? 'bisherigen ' : ''}Server{' '}
              {data.entries === 1 ? 'wird' : 'werden'} mit Anhängen von diesem Gerät gelöscht. Auf dem Server bleiben die Einträge erhalten,
              das Gerät wird dort abgemeldet.
            </p>
          ) : (
            <p>Auf diesem Gerät sind keine Einträge vom Server.</p>
          )}
          {data.unsynced > 0 && (
            <p className="font-medium text-red-700">
              Nicht synchronisierte Änderungen an {data.unsynced === 1 ? '1 Eintrag' : `${data.unsynced} Einträgen`} gehen verloren.
            </p>
          )}
          <p>Einträge, die nie auf einem Server waren, bleiben erhalten.</p>
          <div className="mt-1 flex flex-wrap justify-end gap-2 border-t border-line pt-4">
            <button
              type="button"
              autoFocus
              onClick={() => onAnswer(false)}
              className="h-10 rounded-md border border-line-strong bg-white px-4 text-sm text-stone-600 hover:bg-shell-hover"
            >
              Abbrechen
            </button>
            <button
              type="button"
              onClick={() => onAnswer(true)}
              className="h-10 rounded-md border border-red-300 bg-white px-4 text-sm font-medium text-red-700 hover:bg-red-50"
            >
              {reason === 'disconnect' ? 'Trennen' : 'Wechseln'}
              {data.entries > 0 && ' und löschen'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
