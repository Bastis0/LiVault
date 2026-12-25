// Cost overview of the web app and the clients. Sums stay in cents and per currency;
// what cannot be counted is reported instead of guessed.
import { DEFAULT_CURRENCY } from './fields';
import { daysLeft, parseDay, todayUtc, type LicenseView } from './visuals';

type Value = string | number | null | undefined;

export interface CostEntry extends LicenseView {
  license_type?: Value;
  price_cents?: Value;
  currency?: Value;
  billing_cycle?: Value;
  category?: Value;
  is_archived?: Value;
}

/** name '': entries without a value. */
export interface CostGroup { name: string; yearCents: number }

export interface CurrencyCosts {
  currency: string;
  subscriptions: number;
  yearCents: number;
  byCategory: CostGroup[];
  byVendor: CostGroup[];
  /** Newest first; year null: no purchase date. */
  purchases: { year: number | null; count: number; cents: number }[];
}

export interface CostOverviewData {
  currencies: CurrencyCosts[];
  missing: { price: number; cycle: number; type: number };
}

const PER_YEAR: Record<string, number> = { monthly: 12, yearly: 1 };
const text = (value: unknown) => String(value ?? '').trim();

export const perMonth = (yearCents: number): number => Math.round(yearCents / 12);

export function costOverview(entries: CostEntry[], today: number = todayUtc()): CostOverviewData {
  const missing = { price: 0, cycle: 0, type: 0 };
  const running = new Map<string, { count: number; year: number; category: Map<string, number>; vendor: Map<string, number> }>();
  const bought = new Map<string, Map<number | null, { count: number; cents: number }>>();
  const add = (map: Map<string, number>, name: string, cents: number) => map.set(name, (map.get(name) ?? 0) + cents);

  for (const entry of entries) {
    const type = text(entry.license_type);
    // A subscription that ended costs nothing any more; a purchase was paid either way.
    if (type === 'subscription' && (Number(entry.is_archived ?? 0) || (daysLeft(entry, today) ?? 0) < 0)) continue;
    const price = text(entry.price_cents);
    const cents = Number(price);
    if (!price || !Number.isFinite(cents)) { missing.price++; continue; }
    if (!type) { missing.type++; continue; }
    const currency = /^[A-Z]{3}$/.test(text(entry.currency)) ? text(entry.currency) : DEFAULT_CURRENCY;

    if (type === 'subscription') {
      const times = PER_YEAR[text(entry.billing_cycle)];
      if (!times) { missing.cycle++; continue; }
      const sum = running.get(currency) ?? { count: 0, year: 0, category: new Map(), vendor: new Map() };
      sum.count++;
      sum.year += cents * times;
      add(sum.category, text(entry.category), cents * times);
      add(sum.vendor, text(entry.vendor), cents * times);
      running.set(currency, sum);
    } else {
      const day = parseDay(entry.purchase_date);
      const year = day === null ? null : new Date(day).getUTCFullYear();
      const years = bought.get(currency) ?? new Map<number | null, { count: number; cents: number }>();
      const sum = years.get(year) ?? { count: 0, cents: 0 };
      years.set(year, { count: sum.count + 1, cents: sum.cents + cents });
      bought.set(currency, years);
    }
  }

  // Highest first, entries without a value last.
  const groups = (map?: Map<string, number>): CostGroup[] => [...(map ?? [])]
    .map(([name, yearCents]) => ({ name, yearCents }))
    .sort((a, b) => Number(!a.name) - Number(!b.name) || b.yearCents - a.yearCents || a.name.localeCompare(b.name, 'de'));
  const currencies = [...new Set([...running.keys(), ...bought.keys()])]
    .sort((a, b) => Number(b === DEFAULT_CURRENCY) - Number(a === DEFAULT_CURRENCY) || a.localeCompare(b));
  return {
    missing,
    currencies: currencies.map((currency) => {
      const sum = running.get(currency);
      return {
        currency,
        subscriptions: sum?.count ?? 0,
        yearCents: sum?.year ?? 0,
        byCategory: groups(sum?.category),
        byVendor: groups(sum?.vendor),
        purchases: [...(bought.get(currency) ?? [])]
          .map(([year, value]) => ({ year, ...value }))
          .sort((a, b) => (b.year ?? -Infinity) - (a.year ?? -Infinity)),
      };
    }),
  };
}
