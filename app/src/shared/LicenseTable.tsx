// License list of the web app and the clients.
import { useMemo, useState } from 'react';
import {
  daysLeft, formatDay, sortLicenses, subtitleParts, termShare, termShort, termTone, todayUtc,
  type LicenseView, type SortKey, type Tone,
} from './visuals';

export interface LicenseTableItem {
  key: string;
  license: LicenseView;
}

interface LicenseTableProps {
  items: LicenseTableItem[];
  selectedKey?: string | null;
  onSelect: (key: string) => void;
  onOpen?: (key: string) => void;
  /** Checkboxes for bulk actions; left out where there are none. */
  checked?: { keys: string[]; onToggle: (key: string) => void; onToggleAll: () => void };
  /** Shown instead of the rows, e.g. while loading. */
  notice?: string | null;
  emptyText?: string;
}

const BAR: Record<Tone, string> = { none: '', expired: 'bg-red-600', soon: 'bg-orange-600', ok: 'bg-brand' };
const TEXT: Record<Tone, string> = {
  none: 'text-gray-600',
  expired: 'font-semibold text-red-700',
  soon: 'font-semibold text-orange-700',
  ok: 'text-ink',
};

/** Bar plus wording: the color is never the only hint. */
export function TermBar({ days }: { days: number | null }) {
  const tone = termTone(days);
  if (days === null) return <span className="text-sm text-gray-600">Kein Ablaufdatum</span>;
  return (
    <span className="flex items-center gap-3">
      <span aria-hidden="true" className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-line">
        <span className={`block h-full rounded-full ${BAR[tone]}`} style={{ width: `${termShare(days)}%` }} />
      </span>
      <span className={`w-20 shrink-0 text-right text-sm tabular-nums ${TEXT[tone]}`}>{termShort(days)}</span>
    </span>
  );
}

export function LicenseTile({ license, large, onSoft }: { license: LicenseView; large?: boolean; onSoft?: boolean }) {
  const icon = String(license.icon ?? '');
  const size = large ? 'h-12 w-12 text-lg' : 'h-8 w-8 text-sm';
  return (
    <span aria-hidden="true" className={`flex shrink-0 items-center justify-center overflow-hidden rounded-md font-semibold text-brand-dark ${onSoft ? 'bg-white' : 'bg-brand-soft'} ${size}`}>
      {/^(data:image\/|https?:\/\/|\/)/i.test(icon) ? (
        <img src={icon} alt="" className="h-full w-full bg-white object-contain" />
      ) : (
        (String(license.description ?? '')[0] || '?').toUpperCase()
      )}
    </span>
  );
}

export function LicenseTable({ items, selectedKey, onSelect, onOpen, checked, notice, emptyText = 'Keine Lizenzen gefunden' }: LicenseTableProps) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null);
  const today = todayUtc();
  const rows = useMemo(() => (sort ? sortLicenses(items, sort.key, sort.dir) : items), [items, sort]);

  const head = (key: SortKey, label: string, className = '') => {
    const active = sort?.key === key;
    return (
      <th
        scope="col"
        aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
        className={`px-3 py-1 text-left font-medium ${className}`}
      >
        <button
          type="button"
          onClick={() => setSort({ key, dir: active && sort.dir === 1 ? -1 : 1 })}
          className="inline-flex min-h-8 items-center gap-1 rounded hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
        >
          {label}
          <svg viewBox="0 0 10 10" className={`h-2.5 w-2.5 ${active ? '' : 'opacity-0'}`} aria-hidden="true">
            <path d={active && sort.dir === -1 ? 'M1 3h8L5 8z' : 'M1 7h8L5 2z'} fill="currentColor" />
          </svg>
        </button>
      </th>
    );
  };

  return (
    <div className="lv-list flex h-full min-h-0 flex-col bg-white text-ink">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <table className="w-full table-fixed border-separate border-spacing-0">
          <thead className="sticky top-0 z-10 bg-white text-sm text-gray-600 [&_th]:border-b [&_th]:border-line-strong [&_th]:bg-white">
            <tr>
              {checked && (
                <th scope="col" className="w-12 px-3 text-center">
                  <input
                    type="checkbox"
                    aria-label="Alle auswählen"
                    checked={items.length > 0 && checked.keys.length === items.length}
                    onChange={checked.onToggleAll}
                    className="h-4 w-4 accent-brand align-middle"
                  />
                </th>
              )}
              {head('name', 'Name')}
              <th scope="col" className="lv-from-900 w-[14%] px-3 text-left font-medium">Benutzername</th>
              <th scope="col" className="lv-from-900 w-[12%] px-3 text-left font-medium">Kategorie</th>
              {head('expiry', 'Restlaufzeit', 'lv-from-520 lv-term')}
              <th scope="col" className="lv-from-720 w-[12%] px-3 text-left font-medium">Gültig bis</th>
              {head('updated', 'Geändert', 'lv-from-900 w-[11%]')}
            </tr>
          </thead>
          {!notice && (
            <tbody>
              {rows.map(({ key, license }) => {
                const on = key === selectedKey;
                const days = daysLeft(license, today);
                const subtitle = subtitleParts(license).join(', ');
                const cell = `border-b border-line px-3 ${on ? 'bg-brand-soft' : 'group-hover:bg-shell-surface'}`;
                return (
                  <tr key={key} className="group cursor-pointer" onClick={() => onSelect(key)} onDoubleClick={() => onOpen?.(key)}>
                    {checked && (
                      <td className={`${cell} text-center`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`${license.description || 'Eintrag'} auswählen`}
                          checked={checked.keys.includes(key)}
                          onChange={() => checked.onToggle(key)}
                          className="h-4 w-4 accent-brand align-middle"
                        />
                      </td>
                    )}
                    <th scope="row" className={`${cell} py-2 text-left font-normal`}>
                      <span className="flex min-w-0 items-center gap-3">
                        <LicenseTile license={license} onSoft={on} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            {/* A click bubbles to the row, which selects the entry. */}
                            <button
                              type="button"
                              aria-current={on || undefined}
                              className="min-w-0 truncate rounded text-left font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
                            >
                              {license.description || '-'}
                            </button>
                            {/* Private entries are the exception, so only they get a badge. */}
                            {license.visibility === 'private' && (
                              <span className="shrink-0 rounded border border-red-200 bg-red-50 px-1.5 text-xs text-red-700">Privat</span>
                            )}
                          </span>
                          {subtitle && <span className="block truncate text-sm text-gray-600">{subtitle}</span>}
                          <span className="lv-below-520 mt-1 block"><TermBar days={days} /></span>
                        </span>
                      </span>
                    </th>
                    <td className={`${cell} lv-from-900 truncate text-sm`}>{license.username}</td>
                    <td className={`${cell} lv-from-900 truncate text-sm`}>{license.category}</td>
                    <td className={`${cell} lv-from-520`}><TermBar days={days} /></td>
                    <td className={`${cell} lv-from-720 truncate text-sm tabular-nums`}>{formatDay(license.expiry_date)}</td>
                    <td className={`${cell} lv-from-900 truncate text-sm tabular-nums`}>{formatDay(license.updated_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          )}
        </table>
        {(notice || items.length === 0) && (
          <p className="p-8 text-center text-gray-600">{notice || emptyText}</p>
        )}
      </div>
      <div className="flex justify-between border-t border-line px-4 py-2 text-sm text-gray-600">
        <span>{items.length === 1 ? '1 Lizenz' : `${items.length} Lizenzen`}</span>
        {checked && checked.keys.length > 0 && <span className="font-medium text-brand">{checked.keys.length} ausgewählt</span>}
      </div>
    </div>
  );
}
