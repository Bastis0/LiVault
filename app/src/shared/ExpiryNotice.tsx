// Notice above the list of the web app and the clients: licenses that end within a month.
import { NOTICE_DAYS } from './expiry';

interface ExpiryNoticeProps {
  count: number;
  onShow: () => void;
  onHide: () => void;
}

const BUTTON = 'h-11 rounded-md border border-amber-400 bg-white px-3 hover:bg-amber-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand md:h-10';

export function ExpiryNotice({ count, onShow, onHide }: ExpiryNoticeProps) {
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
      <span>{count === 1 ? '1 Lizenz läuft' : `${count} Lizenzen laufen`} in den nächsten {NOTICE_DAYS} Tagen ab.</span>
      <span className="flex gap-2">
        <button type="button" onClick={onShow} className={BUTTON}>Anzeigen</button>
        <button type="button" onClick={onHide} className={BUTTON}>Ausblenden</button>
      </span>
    </div>
  );
}
