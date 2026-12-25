// Rules for the license fields that the web app, the clients and the server share.
// No React and no DOM: the server imports this file as well.

export const LICENSE_TYPES = [
  { id: 'purchase', label: 'Kauf', hint: 'eine Version', aliases: ['kauf', 'einmalkauf', 'purchase', 'kauf (eine version)'] },
  { id: 'subscription', label: 'Abo', hint: 'läuft weiter', aliases: ['abo', 'abonnement', 'subscription', 'miete'] },
  { id: 'lifetime', label: 'Unbegrenzt', hint: 'alle Versionen', aliases: ['unbegrenzt', 'lifetime', 'unbegrenzt (alle versionen)'] },
] as const;

export const BILLING_CYCLES = [
  { id: 'monthly', label: 'Monatlich', aliases: ['monatlich', 'monthly', 'monat'] },
  { id: 'yearly', label: 'Jährlich', aliases: ['jährlich', 'yearly', 'jahr'] },
] as const;

export const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF'] as const;
export const DEFAULT_CURRENCY = 'EUR';

type Choice = { id: string; label: string; aliases: readonly string[] };

const labelOf = (choices: readonly Choice[], value: unknown): string => choices.find((c) => c.id === value)?.label ?? '';
/** Accepts the stored key as well as the German wording, e.g. from a CSV file. */
const choiceOf = (choices: readonly Choice[], text: unknown): string | null => {
  const wanted = String(text ?? '').trim().toLowerCase();
  return choices.find((c) => c.id === wanted || c.aliases.includes(wanted))?.id ?? null;
};

export const typeLabel = (value: unknown) => labelOf(LICENSE_TYPES, value);
export const cycleLabel = (value: unknown) => labelOf(BILLING_CYCLES, value);
export const typeFromText = (text: unknown) => choiceOf(LICENSE_TYPES, text);
export const cycleFromText = (text: unknown) => choiceOf(BILLING_CYCLES, text);

/** Largest price that fits every place it is stored in. */
const MAX_CENTS = 999_999_999_99;

/**
 * "1.234,56", "1,234.56", "59.9" and "59 €" in cents; null for anything that is not a price.
 * One separator followed by three digits groups thousands ("1.234" is 1234).
 */
export function parsePrice(text: unknown): number | null {
  const raw = String(text ?? '').replace(/[\s\u00a0'’]|€|\$|£|[A-Za-z]{3}$|^[A-Za-z]{3}/g, '');
  const m = /^(\d{1,3}(?:([.,])\d{3})(?:\2\d{3})*|\d+)(?:([.,])(\d{1,2}))?$/.exec(raw);
  if (!m || (m[2] && m[2] === m[3])) return null;
  const cents = Number(m[1].replace(/[.,]/g, '')) * 100 + Number((m[4] ?? '').padEnd(2, '0'));
  return cents <= MAX_CENTS ? cents : null;
}

const isCents = (value: unknown): boolean => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));

/** Without grouping, for the input field and the CSV file: "1234,56". */
export function priceText(cents: unknown): string {
  return isCents(cents) ? (Number(cents) / 100).toFixed(2).replace('.', ',') : '';
}

/** "1.234,56 €", with the billing cycle of a subscription: "9,99 € monatlich". */
export function formatPrice(cents: unknown, currency: unknown, cycle?: unknown): string {
  if (!isCents(cents)) return '';
  const code = /^[A-Z]{3}$/.test(String(currency ?? '')) ? String(currency) : DEFAULT_CURRENCY;
  const price = (Number(cents) / 100).toLocaleString('de-DE', { style: 'currency', currency: code });
  const every = cycleLabel(cycle).toLowerCase();
  return every ? `${price} ${every}` : price;
}

/** Devices, one per line; empty lines and repetitions do not count. */
export function deviceList(text: unknown): string[] {
  return [...new Set(String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

/** "2 von 3", "2" without a limit, "bis zu 3" without devices. */
export function installationsLabel(installedOn: unknown, allowed: unknown): string {
  const used = deviceList(installedOn).length;
  const limit = Number(allowed) > 0 ? Number(allowed) : 0;
  if (used > 0) return limit ? `${used} von ${limit}` : String(used);
  return limit ? `bis zu ${limit}` : '';
}

// ---- filter ----

export const FILTER_FIELDS = ['category', 'vendor', 'license_type'] as const;
export type FilterField = (typeof FILTER_FIELDS)[number];
export const FILTER_LABELS: Record<FilterField, string> = { category: 'Kategorie', vendor: 'Hersteller', license_type: 'Lizenzart' };
/** null: no filter. Empty text: only entries without a value ("Ohne Angabe"). */
export type LicenseFilter = Record<FilterField, string | null>;
export const NO_FILTER: LicenseFilter = { category: null, vendor: null, license_type: null };

type Filterable = Partial<Record<FilterField, unknown>>;
const valueOf = (entry: Filterable, field: FilterField) => String(entry[field] ?? '').trim();

export function filterLicenses<T extends Filterable>(entries: T[], filter: LicenseFilter): T[] {
  const active = FILTER_FIELDS.filter((f) => filter[f] !== null);
  return active.length === 0 ? entries : entries.filter((e) => active.every((f) => valueOf(e, f) === filter[f]));
}

export const activeFilters = (filter: LicenseFilter): number => FILTER_FIELDS.filter((f) => filter[f] !== null).length;

/** Values that occur, sorted; what is chosen stays listed even if no entry has it right now. */
export function filterOptions(entries: Filterable[], field: FilterField, chosen: string | null = null): string[] {
  const values = new Set(entries.map((e) => valueOf(e, field)));
  if (chosen) values.add(chosen);
  values.delete('');
  return [...values].sort((a, b) => a.localeCompare(b, 'de', { sensitivity: 'base', numeric: true }));
}

/** For the empty list: names the filter as the likely reason. */
export function emptyListText(filter: LicenseFilter): string {
  if (activeFilters(filter) === 0) return 'Keine Lizenzen gefunden';
  const names = FILTER_FIELDS.filter((f) => filter[f] !== null).map((f) =>
    `${FILTER_LABELS[f]}: ${(f === 'license_type' ? typeLabel(filter[f]) : filter[f]) || 'Ohne Angabe'}`);
  return `Keine Lizenzen gefunden (Filter ${names.join(', ')})`;
}
