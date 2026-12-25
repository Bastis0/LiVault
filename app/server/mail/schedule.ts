// When a reminder is due. Pure functions, the clock comes from the caller.
import { daysLeft, expiryDay, parseDay, type LicenseView } from '../../src/shared/visuals.js';

export const DEFAULT_LEADS = [30, 7];
const MAX_LEADS = 6;
const MAX_LEAD_DAYS = 365;

export const isZone = (zone: unknown): zone is string => {
  if (typeof zone !== 'string' || !zone) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** Calendar day and time of day in the chosen zone; the server itself usually runs on UTC. */
export const localTime = (now: Date, zone: string) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(now).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
};

/** Distinct whole days, longest first; null for anything unusable. */
export const checkLeads = (value: unknown): number[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LEADS) return null;
  if (!value.every(n => Number.isInteger(n) && n >= 1 && n <= MAX_LEAD_DAYS)) return null;
  return [...new Set(value as number[])].sort((a, b) => b - a);
};

export const parseLeads = (stored: string | null): number[] =>
  checkLeads((stored ?? '').split(',').map(Number)) ?? DEFAULT_LEADS;

/** The expiry date as it is noted for a sent reminder, whatever way it was typed. */
export const expiryKey = (license: LicenseView): string | null => {
  const day = expiryDay(license);
  return day === null ? null : new Date(day).toISOString().slice(0, 10);
};

/**
 * The stage to remind of on `day`, or null. `sent`: stages already noted for this expiry date.
 * Of several missed stages only the closest counts, and a longer one added later reminds nobody again.
 */
export const dueStage = (license: LicenseView, day: string, leads: number[], sent: number[]) => {
  const days = daysLeft(license, parseDay(day)!);
  if (days === null || days < 0) return null;
  const reached = leads.filter(lead => days <= lead);
  if (reached.length === 0) return null;
  const stage = Math.min(...reached);
  return sent.some(s => s <= stage) ? null : { stage, days };
};
