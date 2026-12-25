import type { License } from '@/types';
import { api } from '@/lib/api';
import { copyText } from '@/lib/utils';
import { toast } from 'sonner';
import type { Design } from '@/shared/design';
import { LicenseSheet, SHEET_BUTTON, SHEET_BUTTON_DANGER } from '@/shared/LicenseSheet';

interface LicensePreviewProps {
  design: Design;
  license: License | null;
  onEdit: () => void;
  onDelete: (id: number) => void;
  onRestore: (id: number) => void;
  onArchive: (id: number, archived: boolean) => void;
  isTrashView?: boolean;
  isArchiveView?: boolean;
  copyEnabled?: boolean;
}

/** Connects the shared read view to the server API. */
export function LicensePreview({
  design, license, onEdit, onDelete, onRestore, onArchive, isTrashView, isArchiveView, copyEnabled = true,
}: LicensePreviewProps) {
  const copy = async (text: string) => {
    if (!copyEnabled) return false;
    // Only report success when the text really reached the clipboard.
    const copied = await copyText(text);
    if (!copied) toast.error('Kopieren fehlgeschlagen. Bitte den Text markieren und mit Strg+C kopieren.');
    return copied;
  };

  const download = async (id: number, name: string) => {
    try {
      await api.downloadAttachment(id, name || 'anhang');
    } catch (error) {
      toast.error((error as { message?: string }).message || 'Download fehlgeschlagen');
    }
  };

  const actions = license && (
    <>
      {isTrashView ? (
        <button type="button" className={SHEET_BUTTON} onClick={() => onRestore(license.id)}>Wiederherstellen</button>
      ) : (
        <>
          <button type="button" className={SHEET_BUTTON} onClick={onEdit}>Bearbeiten</button>
          <button type="button" className={SHEET_BUTTON} onClick={() => onArchive(license.id, !isArchiveView)}>
            {isArchiveView ? 'Dearchivieren' : 'Archivieren'}
          </button>
        </>
      )}
      <button type="button" className={SHEET_BUTTON_DANGER} onClick={() => onDelete(license.id)}>
        {isTrashView ? 'Endgültig löschen' : 'Löschen'}
      </button>
    </>
  );

  return (
    <LicenseSheet
      key={license?.id ?? 'none'}
      design={design}
      license={license}
      actions={actions}
      copyEnabled={copyEnabled}
      onCopy={copy}
      attachments={license?.attachments?.map((a) => ({
        key: String(a.id),
        name: a.original_name,
        size: a.file_size,
        onOpen: () => void download(a.id, a.original_name),
      }))}
    />
  );
}
