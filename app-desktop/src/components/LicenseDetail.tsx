// Read view of the selected entry: connects the shared sheet to the local
// repository. Beside or above the list on wide windows, full screen on phones.
import { useEffect, useState } from 'react';
import { ensureAttachmentContent } from '../../../clients/core/src/attachments';
import type { LocalAttachment, LocalLicense } from '../../../clients/core/src/repository';
import type { Design } from '../../../app/src/shared/design';
import { LicenseSheet, SHEET_BUTTON } from '../../../app/src/shared/LicenseSheet';
import { bytesToBase64, type InvokeFn } from '../lib/bridge';
import { copyText } from '../lib/clipboard';
import { germanError } from '../lib/errors';
import { useBackClose } from '../lib/useBackClose';
import { withLocalIcon } from './LicenseList';
import type { DesktopDeps } from './LicenseDialog';

interface LicenseDetailProps {
  design: Design;
  deps: DesktopDeps;
  invoke: InvokeFn;
  license: LocalLicense | null;
  onBack: () => void;
  onEdit: (uuid: string) => void;
  onToast: (message: string, isError?: boolean) => void;
}

const PHONE = '(max-width: 767px)';

function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const update = () => setPhone(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

/** Phones only: Back returns to the list instead of leaving the app. */
function BackToList({ onBack }: { onBack: () => void }) {
  useBackClose(onBack);
  return (
    <button type="button" onClick={onBack} className="flex min-h-12 shrink-0 items-center gap-2 border-b border-line bg-white px-4 font-medium text-brand">
      <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden="true">
        <path d="M19 12H5m6-6-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      Zurück zur Liste
    </button>
  );
}

export function LicenseDetail({ design, deps, invoke, license, onBack, onEdit, onToast }: LicenseDetailProps) {
  const phone = useIsPhone();
  const [attachments, setAttachments] = useState<LocalAttachment[]>([]);
  const [saving, setSaving] = useState(false);
  const { repo } = deps;

  // `license` is a new object after every list reload, so edits and syncs refresh the files too.
  useEffect(() => {
    let alive = true;
    if (!license) {
      setAttachments([]);
      return;
    }
    repo.listAttachments(license.uuid).then(
      (list) => alive && setAttachments(list.filter((a) => a.license_uuid === license.uuid)),
      (e) => alive && onToast(germanError(e), true),
    );
    return () => {
      alive = false;
    };
  }, [repo, license, onToast]);

  if (phone && !license) return null;

  const copy = async (text: string) => {
    const copied = await copyText(text);
    if (!copied) onToast('Kopieren fehlgeschlagen. Bitte den Text markieren und kopieren.', true);
    return copied;
  };

  const save = async (att: LocalAttachment) => {
    if (saving) return;
    setSaving(true);
    try {
      const bytes = await ensureAttachmentContent(deps, att.uuid);
      // Desktop: system "save as" dialog; Android: straight into Downloads. null = cancelled.
      const path = await invoke<string | null>('save_attachment_as', { filename: att.original_name, bodyB64: bytesToBase64(bytes) });
      if (path !== null) onToast(`Gespeichert: ${path}`);
    } catch (e) {
      onToast(germanError(e), true);
    } finally {
      setSaving(false);
    }
  };

  // Fixed heights: the list must not move while the user double-clicks a row.
  const place = design === 'classic'
    ? 'lg:w-[44%] lg:max-w-[560px] lg:shrink-0 md:max-lg:h-[55%] md:max-lg:shrink-0 md:max-lg:border-t'
    : 'order-1 md:h-[min(58%,34rem)] md:shrink-0 md:border-b';
  return (
    <div className={`flex min-h-0 flex-col border-line max-md:flex-1 ${place}`}>
      {phone && <BackToList onBack={onBack} />}
      <div className="min-h-0 flex-1 overflow-y-auto bg-shell-surface">
        <LicenseSheet
          key={license?.uuid ?? 'none'}
          design={design}
          license={license && withLocalIcon(license)}
          links={false}
          onCopy={copy}
          actions={license && (
            <button type="button" className={SHEET_BUTTON} onClick={() => onEdit(license.uuid)}>Bearbeiten</button>
          )}
          attachments={attachments.map((a) => ({
            key: a.uuid,
            name: a.original_name,
            size: a.file_size,
            onOpen: () => void save(a),
          }))}
        />
      </div>
    </div>
  );
}
