// License list and its toolbar (debounced search, view toggle, create button).
// Pure display, the data arrives from App; the table is shared with the web app.
import { useEffect, useMemo, useState } from 'react';
import type { LocalLicense } from '../../../clients/core/src/repository';
import { LicenseTable } from '../../../app/src/shared/LicenseTable';

export type ListView = 'active' | 'archive' | 'soon';

interface LicenseToolbarProps {
  view: ListView;
  onViewChange: (view: ListView) => void;
  search: string;
  onSearchCommit: (value: string) => void;
  onNew: () => void;
}

export function LicenseToolbar({ view, onViewChange, search, onSearchCommit, onNew }: LicenseToolbarProps) {
  // Local echo of the input; the committed search follows after 250 ms so the
  // query does not run on every keystroke.
  const [text, setText] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (text !== search) onSearchCommit(text);
    }, 250);
    return () => clearTimeout(timer);
  }, [text, search, onSearchCommit]);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-4 py-3">
      <input
        type="search"
        aria-label="Lizenzen durchsuchen"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Lizenzen durchsuchen"
        className="h-11 min-w-0 flex-[1_1_150px] rounded-md border border-line-strong bg-white px-3 text-base outline-none focus:border-brand focus:ring-1 focus:ring-brand md:h-10"
      />
      {view !== 'soon' && <div className="flex overflow-hidden rounded-md border border-line-strong">
        {(['active', 'archive'] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={view === v}
            onClick={() => onViewChange(v)}
            className={`h-11 px-4 text-sm font-medium md:h-[38px] ${view === v ? 'bg-brand-soft text-brand-dark' : 'bg-white hover:bg-shell-hover'}`}
          >
            {v === 'active' ? 'Aktiv' : 'Archiv'}
          </button>
        ))}
      </div>}
      <button
        type="button"
        onClick={onNew}
        className="h-11 rounded-md bg-brand max-md:w-full px-4 text-sm font-semibold text-white hover:bg-brand-dark md:h-10"
      >
        Neue Lizenz
      </button>
    </div>
  );
}

interface LicenseListProps {
  licenses: LocalLicense[];
  loading: boolean;
  error: string | null;
  selectedUuid: string | null;
  onSelect: (uuid: string) => void;
  onEdit: (uuid: string) => void;
  emptyText: string;
}

/** Only images stored in the entry itself: the app must not contact foreign servers for icons. */
export function withLocalIcon(license: LocalLicense): LocalLicense {
  return String(license.icon ?? '').startsWith('data:image/') ? license : { ...license, icon: null };
}

export function LicenseList({ licenses, loading, error, selectedUuid, onSelect, onEdit, emptyText }: LicenseListProps) {
  const items = useMemo(() => licenses.map((l) => ({ key: l.uuid, license: withLocalIcon(l) })), [licenses]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error && (
        <div role="alert" className="m-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}
      <div className="min-h-0 flex-1">
        <LicenseTable
          items={items}
          selectedKey={selectedUuid}
          onSelect={onSelect}
          onOpen={onEdit}
          emptyText={emptyText}
          notice={loading && !error && licenses.length === 0 ? 'Lade ...' : null}
        />
      </div>
    </div>
  );
}
