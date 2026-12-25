// Tells why the entries from the server are gone. Stays until it is confirmed, also after a restart.
import type { WipeNotice as Reason } from '../../../clients/core/src/wipe';
import { useBackClose } from '../lib/useBackClose';

const TEXTS: Record<Reason, { title: string; text: string }> = {
  device_removed: {
    title: 'Gerät entfernt',
    text: 'Dieses Gerät wurde am Server entfernt. Die synchronisierten Daten wurden von diesem Gerät gelöscht.',
  },
  user_deleted: {
    title: 'Konto gelöscht',
    text: 'Dein Konto wurde auf dem Server gelöscht. Die synchronisierten Daten wurden von diesem Gerät entfernt.',
  },
  device_expired: {
    title: 'Gerät entfernt',
    text:
      'Dieses Gerät hatte lange keinen Kontakt und wurde am Server entfernt. Die synchronisierten Daten wurden gelöscht. ' +
      'Melde dich unter „Einstellungen“ neu an, um sie wieder zu laden.',
  },
  offline_expired: {
    title: 'Serverdaten gelöscht',
    text:
      'Dieses Gerät hatte zu lange keinen Kontakt zum Server. Die synchronisierten Daten wurden deshalb gelöscht. ' +
      'Sobald der Server erreichbar ist, werden sie neu geladen.',
  },
};

export function WipeNotice({ reason, onConfirm }: { reason: Reason; onConfirm: () => void }) {
  useBackClose(onConfirm);
  const { title, text } = TEXTS[reason];
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="wipe-notice-title"
      aria-describedby="wipe-notice-text"
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4"
    >
      <div className="w-full max-w-md rounded-lg bg-shell-bg shadow-xl">
        <h2 id="wipe-notice-title" className="rounded-t-lg border-b border-line bg-shell-surface px-6 py-3 text-base font-semibold text-brand-dark">
          {title}
        </h2>
        <div id="wipe-notice-text" className="flex flex-col gap-3 px-6 pt-4 text-sm">
          <p>{text}</p>
          <p>Einträge, die nie auf einem Server waren, sind noch da.</p>
        </div>
        <div className="flex justify-end px-6 py-4">
          <button
            type="button"
            autoFocus
            onClick={onConfirm}
            className="h-11 rounded-md bg-brand px-5 text-sm font-medium text-white hover:bg-brand-dark"
          >
            Verstanden
          </button>
        </div>
      </div>
    </div>
  );
}
