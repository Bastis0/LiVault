// Filter above the license list, for the web app and the clients.
import { useId, useState } from 'react';
import {
  activeFilters, FILTER_FIELDS, FILTER_LABELS, filterOptions, LICENSE_TYPES, NO_FILTER, type FilterField, type LicenseFilter,
} from './fields';

// Prefixes keep "all" and "no value" apart from real values, whatever those are called.
const toOption = (value: string | null) => (value === null ? 'all' : `=${value}`);
const fromOption = (option: string) => (option === 'all' ? null : option.slice(1));

interface LicenseFilterBarProps {
  /** Everything the filter can choose from: the unfiltered list. */
  entries: Partial<Record<FilterField, unknown>>[];
  filter: LicenseFilter;
  onChange: (filter: LicenseFilter) => void;
}

export function LicenseFilterBar({ entries, filter, onChange }: LicenseFilterBarProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const active = activeFilters(filter);
  const options = (field: FilterField): [string, string][] => field === 'license_type'
    ? LICENSE_TYPES.map((t) => [t.id, t.label])
    : filterOptions(entries, field, filter[field]).map((v) => [v, v]);

  return (
    <div className="shrink-0 border-b border-line bg-white px-4 py-2 text-ink">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center justify-between rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand md:hidden"
      >
        <span>{active > 0 ? `Filter (${active} aktiv)` : 'Filter'}</span>
        <svg viewBox="0 0 24 24" className={`h-5 w-5 ${open ? 'rotate-180' : ''}`} aria-hidden="true">
          <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <div id={id} role="group" aria-label="Filter" className={`${open ? 'flex' : 'hidden'} flex-col gap-2 pb-2 md:flex md:flex-row md:flex-wrap md:items-center md:gap-x-4 md:pb-0`}>
        {FILTER_FIELDS.map((field) => (
          <label key={field} className="flex min-w-0 items-center gap-2 text-sm text-gray-600">
            <span className="w-24 shrink-0 md:w-auto">{FILTER_LABELS[field]}</span>
            <select
              value={toOption(filter[field])}
              onChange={(e) => onChange({ ...filter, [field]: fromOption(e.target.value) })}
              className={`h-11 min-w-0 flex-1 rounded-md border bg-white px-2 text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand md:h-9 md:w-40 md:flex-none ${filter[field] === null ? 'border-line-strong' : 'border-brand font-medium'}`}
            >
              <option value="all">Alle</option>
              <option value="=">Ohne Angabe</option>
              {options(field).map(([value, label]) => <option key={value} value={toOption(value)}>{label}</option>)}
            </select>
          </label>
        ))}
        {active > 0 && (
          <button type="button" onClick={() => onChange(NO_FILTER)} className="min-h-11 rounded px-1 text-left text-sm font-medium text-brand underline underline-offset-4 md:min-h-9">
            Filter aufheben
          </button>
        )}
      </div>
    </div>
  );
}
