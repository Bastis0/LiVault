import { useState } from 'react';
import {
  Archive, Book, CalendarClock, ChevronLeft, Clock, Copy, Euro, Key, LogOut, Menu, Settings, Trash2, X,
  type LucideIcon,
} from 'lucide-react';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';

interface SidebarProps {
  appVersion?: string;
  isAdmin: boolean;
  onLogout: () => void;
  onSettings: () => void;
  /** What needs attention in the settings; empty: nothing. */
  settingsWarning: string;
  /** Licenses that end soon. */
  soonCount: number;
  onDuplicateCheck: () => void;
  onOpenManual: () => void;
  activeView: string;
  onViewChange: (view: string) => void;
}

const VIEWS = [
  { id: 'licenses', label: 'Lizenzen', icon: Key },
  { id: 'soon', label: 'Läuft bald ab', icon: CalendarClock },
  { id: 'expired', label: 'Abgelaufen', icon: Clock },
  { id: 'archive', label: 'Archiv', icon: Archive },
  { id: 'trash', label: 'Papierkorb', icon: Trash2 },
  { id: 'costs', label: 'Kosten', icon: Euro },
];

export function Sidebar({
  appVersion, isAdmin, onLogout, onSettings, settingsWarning, soonCount, onDuplicateCheck, onOpenManual, activeView, onViewChange,
}: SidebarProps) {
  const isMobile = useIsMobile();
  const [isCollapsed, setIsCollapsed] = useState(false);
  // Phones: the column becomes a top bar that unfolds the same menu.
  const [menuOpen, setMenuOpen] = useState(false);
  const narrow = isCollapsed && !isMobile;

  const item = (label: string, Icon: LucideIcon, onClick: () => void, active = false, { warning = '', count = 0 } = {}) => (
    <button
      key={label}
      type="button"
      onClick={() => {
        setMenuOpen(false);
        onClick();
      }}
      aria-current={active ? 'page' : undefined}
      aria-label={narrow || warning || count > 0 ? [label, count || '', warning].filter(Boolean).join(', ') : undefined}
      title={warning || (narrow ? `${label}${count > 0 ? ` (${count})` : ''}` : undefined)}
      className={cn(
        'flex h-11 w-full shrink-0 items-center gap-3 rounded-lg px-3 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-side-ink',
        narrow && 'justify-center',
        active ? 'bg-side-active font-semibold text-side-active-ink' : 'hover:bg-side-hover'
      )}
    >
      <span className="relative shrink-0">
        <Icon className="h-5 w-5" />
        {warning && <span className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-side" />}
      </span>
      {!narrow && <span className="flex-1 truncate">{label}</span>}
      {!narrow && count > 0 && <span className="tabular-nums">{count}</span>}
    </button>
  );

  const toggle = isMobile
    ? { label: menuOpen ? 'Menü schließen' : 'Menü öffnen', icon: menuOpen ? X : Menu, run: () => setMenuOpen((v) => !v) }
    : { label: isCollapsed ? 'Menü ausklappen' : 'Menü einklappen', icon: isCollapsed ? Menu : ChevronLeft, run: () => setIsCollapsed((v) => !v) };

  return (
    <aside className={cn(
      'flex shrink-0 flex-col bg-side text-side-ink',
      isMobile ? 'max-h-full w-full' : cn('h-full border-r border-side-line transition-[width] duration-200', isCollapsed ? 'w-16' : 'w-60')
    )}>
      <div className={cn('flex h-16 shrink-0 items-center px-4', narrow ? 'justify-center' : 'justify-between')}>
        {!narrow && (
          <span className="flex items-center gap-3 text-xl font-bold tracking-tight text-side-active-ink">
            <img src="/LiVault_Icon.png" alt="" className="h-9 w-9" />
            LiVault
          </span>
        )}
        <button
          type="button"
          onClick={toggle.run}
          aria-label={toggle.label}
          aria-expanded={isMobile ? menuOpen : !isCollapsed}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg hover:bg-side-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-side-ink"
        >
          <toggle.icon className="h-5 w-5" />
        </button>
      </div>

      {(!isMobile || menuOpen) && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3">
          <nav aria-label="Lizenzen" className="flex flex-col gap-0.5 pt-1">
            {VIEWS.map((v) => item(v.label, v.icon, () => onViewChange(v.id), activeView === v.id, { count: v.id === 'soon' ? soonCount : 0 }))}
          </nav>

          {isAdmin && (
            <nav aria-label="Verwaltung" className="mt-5 flex flex-col gap-0.5">
              {narrow ? <div className="mx-3 mb-2 h-px bg-side-line" /> : <p className="px-3 pb-1 text-sm text-side-muted">Verwaltung</p>}
              {item('Duplikate', Copy, onDuplicateCheck)}
            </nav>
          )}

          <div className="mt-auto flex flex-col gap-0.5 pt-5">
            <div className="mx-3 mb-2 h-px bg-side-line" />
            {item('Handbuch', Book, onOpenManual)}
            {item('Einstellungen', Settings, onSettings, activeView === 'settings', { warning: settingsWarning })}
            <button
              type="button"
              onClick={onLogout}
              aria-label={narrow ? 'Abmelden' : undefined}
              title={narrow ? 'Abmelden' : undefined}
              className={cn(
                'mt-2 flex h-11 w-full shrink-0 items-center gap-3 rounded-lg bg-red-700 px-3 text-left font-medium text-white transition-colors hover:bg-red-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-side-ink',
                narrow && 'justify-center'
              )}
            >
              <LogOut className="h-5 w-5 shrink-0" />
              {!narrow && 'Abmelden'}
            </button>
            {appVersion && !narrow && (
              <p className="px-3 pt-1 text-xs text-side-muted" title="LiVault Server-Version">LiVault v{appVersion}, AGPL-3.0</p>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
