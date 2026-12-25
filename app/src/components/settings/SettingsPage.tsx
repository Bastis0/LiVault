import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Database, FileText, Mail, MonitorSmartphone, User as UserIcon, Users, type LucideIcon } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import type { Design } from '@/shared/design';
import type { User } from '@/types';
import { AccountSettings } from './AccountSettings';
import { AuditLogSettings } from './AuditLogSettings';
import { BackupSettings } from './BackupSettings';
import { DeviceSettings } from './DeviceSettings';
import { MailSettings } from './MailSettings';
import { UserSettings } from './UserSettings';

export type SectionId = 'account' | 'devices' | 'users' | 'mail' | 'backup' | 'audit';

const SECTIONS: { id: SectionId; label: string; icon: LucideIcon; adminOnly: boolean }[] = [
  { id: 'account', label: 'Mein Konto', icon: UserIcon, adminOnly: false },
  { id: 'devices', label: 'Geräte', icon: MonitorSmartphone, adminOnly: false },
  { id: 'users', label: 'Benutzer', icon: Users, adminOnly: true },
  { id: 'mail', label: 'E-Mail', icon: Mail, adminOnly: true },
  { id: 'backup', label: 'Backup', icon: Database, adminOnly: true },
  { id: 'audit', label: 'Audit-Log', icon: FileText, adminOnly: true },
];

interface SettingsPageProps {
  currentUser: User | null;
  onProfileUpdated: () => void;
  design: Design;
  onDesignChange: (design: Design) => void;
  /** Section to open first, e.g. from a notice. */
  initialSection: SectionId | null;
  /** Sections that need attention. */
  warnings: SectionId[];
  /** Asks the server again what needs attention. */
  onCheckWarnings: () => void;
  onRestored: () => void;
}

export function SettingsPage({
  currentUser, onProfileUpdated, design, onDesignChange, initialSection, warnings, onCheckWarnings, onRestored,
}: SettingsPageProps) {
  const isMobile = useIsMobile();
  const [selected, setSelected] = useState<SectionId | null>(initialSection);
  // A restore replaces all settings, so the section has to start over.
  const [restores, setRestores] = useState(0);
  const [restoredNotice, setRestoredNotice] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sections = SECTIONS.filter((s) => !s.adminOnly || currentUser?.is_admin === 1);
  // Phones show the list first, wider windows always show a section.
  const current = sections.find((s) => s.id === selected) ?? (isMobile ? undefined : sections[0]);

  // The marks in the menus should reflect what the sections show.
  useEffect(() => {
    onCheckWarnings();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the section changes
  }, [current?.id]);

  // On phones the tapped list entry disappears and would take the focus with it.
  useEffect(() => {
    if (isMobile && selected) headingRef.current?.focus();
  }, [isMobile, selected]);

  const navigation = (
    <nav aria-label="Einstellungen" className={cn('flex flex-col gap-0.5', isMobile ? 'p-2' : 'w-52 shrink-0 overflow-y-auto border-r border-line p-3')}>
      {sections.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          onClick={() => setSelected(id)}
          aria-current={current?.id === id ? 'page' : undefined}
          className={cn(
            'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand',
            current?.id === id ? 'bg-brand-soft font-semibold text-brand-dark' : 'hover:bg-shell-hover'
          )}
        >
          <Icon className="h-5 w-5 shrink-0" />
          <span className="flex-1">{label}</span>
          {warnings.includes(id) && <span className="text-sm font-medium text-red-700">Fehler</span>}
          {isMobile && <ChevronRight className="h-4 w-4 text-gray-500" />}
        </button>
      ))}
    </nav>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white">
      <header className="flex min-h-16 shrink-0 items-center border-b border-line px-4 sm:px-6">
        {isMobile && current ? (
          <button type="button" onClick={() => setSelected(null)} className="flex min-h-11 items-center gap-2 font-medium text-brand">
            <ArrowLeft className="h-4 w-4" />
            Einstellungen
          </button>
        ) : (
          <h1 className="text-xl font-bold">Einstellungen</h1>
        )}
      </header>
      <div className="flex min-h-0 flex-1">
        {(!isMobile || !current) && (isMobile ? <div className="w-full overflow-y-auto">{navigation}</div> : navigation)}
        {current && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <h2 ref={headingRef} tabIndex={-1} className="shrink-0 px-4 outline-none pt-5 text-lg font-semibold sm:px-6">{current.label}</h2>
            {current.id === 'account' && (
              <AccountSettings currentUser={currentUser} onProfileUpdated={onProfileUpdated} design={design} onDesignChange={onDesignChange} />
            )}
            {current.id === 'devices' && <DeviceSettings isAdmin={currentUser?.is_admin === 1} />}
            {current.id === 'users' && <UserSettings />}
            {current.id === 'mail' && <MailSettings onChanged={onCheckWarnings} />}
            {current.id === 'backup' && (
              <BackupSettings
                key={restores}
                onRestored={() => {
                  setRestores((n) => n + 1);
                  setRestoredNotice(true);
                  onCheckWarnings();
                  onRestored();
                }}
              />
            )}
            {current.id === 'audit' && <AuditLogSettings />}
          </div>
        )}
      </div>

      <AlertDialog open={restoredNotice} onOpenChange={setRestoredNotice}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Bitte Benutzer und Geräte prüfen</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-ink">
                <p>Benutzer, Kennwörter, Rechte und Freigaben sind jetzt auf dem Stand der Sicherung. Prüfe deshalb:</p>
                <ul className="list-disc space-y-1 pl-5 text-left">
                  <li>Benutzer: Gelöschte oder deaktivierte Konten können wieder aktiv sein.</li>
                  <li>Freigaben: Entzogene Freigaben und Gruppen können wieder gelten.</li>
                  <li>Geräte: Seither neu angemeldete fehlen und müssen sich neu verbinden. Entfernte bleiben gesperrt.</li>
                </ul>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-11 sm:h-10">Später</AlertDialogCancel>
            <AlertDialogCancel className="h-11 sm:h-10" onClick={() => setSelected('users')}>Benutzer prüfen</AlertDialogCancel>
            <AlertDialogAction className="h-11 bg-brand hover:bg-brand-dark sm:h-10" onClick={() => setSelected('devices')}>
              Geräte prüfen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
