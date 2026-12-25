// Navigation of the shell: on wide windows a fixed left column (license menu
// item, sync area supplied by the App, version display). On narrow screens
// (phones) it collapses into a top bar with a menu button that reveals the
// same content below the bar.
import { useState } from 'react';
import { useBackClose } from '../lib/useBackClose';
import type { ReactNode } from 'react';
import logo from '../../../app/public/LiVault_Icon.png';

export type Page = 'licenses' | 'soon' | 'costs';

const PAGES: { id: Page; label: string }[] = [
  { id: 'licenses', label: 'Lizenzen' },
  { id: 'soon', label: 'Läuft bald ab' },
  { id: 'costs', label: 'Kosten' },
];

interface SidebarProps {
  active: Page;
  onNavigate: (page: Page) => void;
  /** Licenses that end soon. */
  soonCount: number;
  version: string;
  onOpenSettings: () => void;
  onOpenManual: () => void;
  /** Only with the app lock on. */
  onLock?: () => void;
  /** Bottom slot above the version line: connect prompt or SyncPanel. */
  sync: ReactNode;
}

/** Phone menu only: owns a history entry while open, so Back closes the menu. */
function MenuBackClose({ onBack }: { onBack: () => void }) {
  useBackClose(onBack);
  return null;
}

export function Sidebar({ active, onNavigate, soonCount, version, onOpenSettings, onOpenManual, onLock, sync }: SidebarProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="flex shrink-0 flex-col border-side-line bg-side text-side-ink max-md:max-h-full max-md:overflow-y-auto md:w-60 md:border-r">
      <div className="flex h-14 items-center justify-between px-5 md:h-16">
        <span className="flex items-center gap-3 text-xl font-bold tracking-tight text-side-active-ink">
          <img src={logo} alt="" className="h-8 w-8" />
          LiVault
        </span>
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          aria-expanded={menuOpen}
          aria-label="Menü"
          className="flex h-11 w-11 items-center justify-center rounded-md text-2xl active:bg-side-hover md:hidden"
        >
          {menuOpen ? '✕' : '☰'}
        </button>
      </div>

      {menuOpen && <MenuBackClose onBack={() => setMenuOpen(false)} />}

      {/* Menu content: always visible on wide windows, toggled on phones */}
      <div className={`${menuOpen ? 'flex' : 'hidden'} flex-1 flex-col md:flex`}>
        <nav className="mt-2 flex flex-col gap-1 px-3">
          {PAGES.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                // As below: the page may bring its own history entry.
                const wait = menuOpen ? 150 : 0;
                setMenuOpen(false);
                window.setTimeout(() => onNavigate(id), wait);
              }}
              className={`flex items-center justify-between gap-2 rounded-lg px-3 py-3 text-left md:py-2.5 ${
                active === id ? 'bg-side-active font-semibold text-side-active-ink' : 'font-medium hover:bg-side-hover'
              }`}
              aria-current={active === id ? 'page' : undefined}
            >
              {label}
              {id === 'soon' && soonCount > 0 && <span className="tabular-nums">{soonCount}</span>}
            </button>
          ))}
        </nav>

        {/* Sync area and version display */}
        <div className="mt-6 flex flex-col gap-1 px-3 pb-4 md:mt-auto">
          <div className="mb-2 px-3">{sync}</div>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              // Closing the phone menu hands its history entry back asynchronously; open the dialog
              // only afterwards so its own entry is not caught up in that.
              window.setTimeout(onOpenSettings, 150);
            }}
            className="flex h-11 w-full items-center rounded-lg px-3 text-left font-medium hover:bg-side-hover md:h-10"
          >
            Einstellungen
          </button>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              window.setTimeout(onOpenManual, 150);
            }}
            className="flex h-11 w-full items-center rounded-lg px-3 text-left font-medium hover:bg-side-hover md:h-10"
          >
            Handbuch
          </button>
          {onLock && (
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                window.setTimeout(onLock, 150);
              }}
              className="flex h-11 w-full items-center rounded-lg px-3 text-left font-medium hover:bg-side-hover md:h-10"
            >
              Jetzt sperren
            </button>
          )}
          <p className="px-3 text-xs text-side-muted">
            LiVault {version}, AGPL-3.0
          </p>
        </div>
      </div>
    </div>
  );
}
