import type { MailNotice } from '@/lib/api';

interface MailNoticeBarProps {
  notice: MailNotice;
  /** Administrators get to the settings, everybody else can only hide it. */
  onOpenSettings?: () => void;
  onHide: () => void;
}

const formatTime = (iso: string) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

/** Shown after the last attempt of the server failed, until a mail gets through again. */
export function MailNoticeBar({ notice, onOpenSettings, onHide }: MailNoticeBarProps) {
  const text = notice.kind === 'rejected'
    ? `Der Mailserver lehnt die Adresse ab von: ${notice.users.join(', ')}.`
    : `Erinnerungsmails kommen seit ${formatTime(notice.since)} nicht an.${notice.error ? ` ${notice.error}` : ''}${onOpenSettings ? '' : ' Bitte einem Administrator Bescheid geben.'}`;
  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-red-300 bg-red-50 px-4 py-2 text-sm text-red-800">
      <span className="min-w-0">{text}</span>
      <button
        type="button"
        onClick={onOpenSettings ?? onHide}
        className="h-11 rounded-md border border-red-300 bg-white px-3 hover:bg-red-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand md:h-10"
      >
        {onOpenSettings ? 'E-Mail-Einstellungen' : 'Ausblenden'}
      </button>
    </div>
  );
}
