// Pure calculations behind the license views: remaining term, calendar and the
// security-print patterns. No React and no DOM, so it can be unit tested.

export interface LicenseView {
  description?: string | number | null;
  product?: string | number | null;
  version?: string | number | null;
  registered_name?: string | number | null;
  email?: string | number | null;
  license_key?: string | number | null;
  additional_key?: string | number | null;
  download_url?: string | number | null;
  username?: string | number | null;
  password?: string | number | null;
  two_fa_enabled?: string | number | null;
  purchase_date?: string | number | null;
  expiry_date?: string | number | null;
  expiry_date_norm?: string | number | null;
  order_number?: string | number | null;
  category?: string | number | null;
  notes?: string | number | null;
  status?: string | number | null;
  icon?: string | number | null;
  installations_count?: string | number | null;
  is_archived?: string | number | null;
  updated_at?: string | number | null;
  visibility?: string | null;
  vendor?: string | number | null;
  license_type?: string | number | null;
  price_cents?: string | number | null;
  currency?: string | number | null;
  billing_cycle?: string | number | null;
  installed_on?: string | number | null;
  two_fa_secret?: string | number | null;
}

/** Vendor and product under the name; the product only if it says something the name does not. */
export function subtitleParts(license: LicenseView): string[] {
  const text = (value: unknown) => String(value ?? '').trim();
  const product = text(license.product);
  const same = product.toLowerCase() === text(license.description).toLowerCase();
  return [text(license.vendor), same ? '' : product].filter(Boolean);
}

export const DAY_MS = 86_400_000;
/** From this many remaining days on a license no longer counts as "ending soon". */
export const SOON_DAYS = 60;

const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

/** Reads ISO dates (with or without time) and German dates as a UTC day; null for anything else. */
export function parseDay(value: unknown): number | null {
  const raw = String(value ?? '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(raw);
  const de = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})(?:$| \d{1,2}:\d{2})/.exec(raw);
  const [y, m, d] = iso ? [+iso[1], +iso[2], +iso[3]] : de ? [+de[3], +de[2], +de[1]] : [0, 0, 0];
  if (!y) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.getTime() : null;
}

/** The user's current calendar day, as UTC midnight like parseDay. */
export function todayUtc(now: Date = new Date()): number {
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

/** German date; unreadable values are shown as they were entered. */
export function formatDay(value: unknown): string {
  const day = parseDay(value);
  if (day === null) return String(value ?? '').trim();
  return new Date(day).toLocaleDateString('de-DE', {
    timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric',
  });
}

/** The derived date is only a fallback: older versions left it behind when the expiry date changed. */
export function expiryDay(license: LicenseView): number | null {
  return parseDay(license.expiry_date) ?? parseDay(license.expiry_date_norm);
}

/** Days until expiry (negative once expired); null without a usable date. */
export function daysLeft(license: LicenseView, today: number = todayUtc()): number | null {
  const end = expiryDay(license);
  return end === null ? null : Math.round((end - today) / DAY_MS);
}

export type Tone = 'none' | 'expired' | 'soon' | 'ok';

export function termTone(days: number | null): Tone {
  if (days === null) return 'none';
  if (days < 0) return 'expired';
  return days < SOON_DAYS ? 'soon' : 'ok';
}

const dayCount = (n: number) => (n === 1 ? '1 Tag' : `${n.toLocaleString('de-DE')} Tage`);

export function termLabel(days: number | null): string {
  if (days === null) return 'Kein Ablaufdatum';
  if (days < 0) return `Seit ${days === -1 ? '1 Tag' : `${(-days).toLocaleString('de-DE')} Tagen`} abgelaufen`;
  return days === 0 ? 'Läuft heute ab' : `Noch ${dayCount(days)}`;
}

/** Short form for the list column. */
export function termShort(days: number | null): string {
  if (days === null) return '';
  if (days < 0) return 'Abgelaufen';
  return days === 0 ? 'Heute' : dayCount(days);
}

/** The headline of the calendar design. */
export function termSentence(name: string, days: number | null): string {
  if (days === null) return name;
  if (days < 0) return `${name} ist seit ${days === -1 ? '1 Tag' : `${(-days).toLocaleString('de-DE')} Tagen`} abgelaufen`;
  return days === 0 ? `${name} läuft heute ab` : `${name} läuft noch ${dayCount(days)}`;
}

/** Fill of the remaining-term bar in percent; a full bar means one year or more. */
export function termShare(days: number | null): number {
  return days === null ? 0 : Math.max(0, Math.min(100, (days / 365) * 100));
}

export type SortKey = 'name' | 'expiry' | 'updated';

/** Entries without a date always come last, whatever the direction. */
export function sortLicenses<T extends { license: LicenseView }>(items: T[], key: SortKey, dir: 1 | -1): T[] {
  const name = (i: T) => String(i.license.description ?? '');
  const byName = (a: T, b: T) => name(a).localeCompare(name(b), 'de', { sensitivity: 'base', numeric: true });
  if (key === 'name') return [...items].sort((a, b) => dir * byName(a, b));
  const value = (i: T) => (key === 'expiry' ? expiryDay(i.license) : Date.parse(String(i.license.updated_at ?? '')) || null);
  return items
    .map((item) => ({ item, v: value(item) }))
    .sort((a, b) => {
      if (a.v === null || b.v === null) return a.v === b.v ? byName(a.item, b.item) : a.v === null ? 1 : -1;
      return dir * (a.v - b.v) || byName(a.item, b.item);
    })
    .map(({ item }) => item);
}

/** Only web links become clickable; a stored "javascript:" address stays text. */
export function webUrl(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

export interface YearCalendar {
  width: number;
  height: number;
  past: string;
  rest: string;
  today: string;
  months: { label: string; left: number }[];
}

/**
 * One square per day. Shows the year up to the expiry date; if that is further
 * away, the year starting shortly before today. `weeks`: a column per week (wide
 * screens), otherwise 31 days per row (phones).
 */
export function yearCalendar(end: number | null, today: number, weeks: boolean): YearCalendar {
  const DAYS = 365;
  const start = end === null ? today - 120 * DAY_MS : Math.min(end - DAYS * DAY_MS, today - 30 * DAY_MS);
  // Weeks start on Monday.
  const offset = weeks ? (new Date(start).getUTCDay() + 6) % 7 : 0;
  const [cw, ch, gap] = weeks ? [18, 18, 3.5] : [11.4, 13.5, 2.8];
  // 53 weeks, or 54 when the year starts on a Sunday.
  const columns = weeks ? Math.ceil((DAYS + 1 + offset) / 7) : 31;
  const out: YearCalendar = {
    width: columns * cw - gap,
    height: (weeks ? 7 : Math.ceil((DAYS + 1) / 31)) * ch - gap,
    past: '', rest: '', today: '', months: [],
  };
  let lastMonth = -1;
  // Inclusive: the license is still valid on its last day.
  for (let i = 0; i <= DAYS; i++) {
    const day = start + i * DAY_MS;
    const slot = i + offset;
    const col = weeks ? Math.floor(slot / 7) : slot % 31;
    const row = weeks ? slot % 7 : Math.floor(slot / 31);
    const cell = `M${+(col * cw).toFixed(1)} ${+(row * ch).toFixed(1)}h${+(cw - gap).toFixed(1)}v${+(ch - gap).toFixed(1)}h-${+(cw - gap).toFixed(1)}z`;
    if (day < today) out.past += cell;
    else if (day === today) out.today = cell;
    else out.rest += cell;
    const date = new Date(day);
    if (weeks && date.getUTCMonth() !== lastMonth) {
      // A month that is about to end gets no label: it would touch the next one.
      if (col < columns - 2 && (lastMonth !== -1 || date.getUTCDate() < 8)) {
        out.months.push({ label: MONTHS[date.getUTCMonth()], left: (col / columns) * 100 });
      }
      lastMonth = date.getUTCMonth();
    }
  }
  return out;
}

const hash = (text: string) => [...text].reduce((h, c) => (h * 33 + c.codePointAt(0)!) >>> 0, 5381);

/** Rosette like on securities; the text (the license key) decides its shape. */
export function rosettePath(seed: string): string {
  const h = hash(seed);
  const n = 7 + (h % 8);
  const m = 3 + ((h >> 4) & 7) % 5;
  const a = 34 + ((h >> 8) & 255) % 26;
  const b = 14 + ((h >> 13) & 255) % 18;
  let d = '';
  for (let j = 0; j < 16; j++) {
    const p = (j / 16) * Math.PI * 2;
    for (let i = 0; i <= 260; i++) {
      const t = (i / 260) * Math.PI * 2;
      const r = 122 + a * Math.sin(n * t + p) + b * Math.cos(n * m * t - p);
      d += `${i ? 'L' : 'M'}${(200 + r * Math.cos(t)).toFixed(1)} ${(200 + r * Math.sin(t)).toFixed(1)}`;
    }
  }
  return d;
}

export function weavePath(seed: string): string {
  const h = hash(seed);
  const f = 2 + ((h >> 3) & 3);
  const g = 5 + ((h >> 9) & 255) % 6;
  let d = '';
  for (let j = 0; j < 18; j++) {
    const p = (j / 18) * Math.PI * 2;
    for (let x = 0; x <= 600; x += 6) {
      const u = (x / 600) * Math.PI * 2;
      const y = 30 + 22 * Math.sin(f * u + p) * Math.cos((u * g) / 7);
      d += `${x ? 'L' : 'M'}${x} ${y.toFixed(1)}`;
    }
  }
  return d;
}
