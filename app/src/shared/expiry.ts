// Which licenses end soon, for the view, its counter and the notice above the list.
import { daysLeft, expiryDay, sortLicenses, termTone, todayUtc, type LicenseView } from './visuals';

/** The notice covers fewer days than the view; reaching the second stage shows it again. */
export const NOTICE_DAYS = 30;
const NOTICE_AGAIN_DAYS = 7;

type Entry = LicenseView & { is_archived?: string | number | null };

export const endsSoon = (license: Entry, today: number = todayUtc()): boolean =>
  !Number(license.is_archived ?? 0) && termTone(daysLeft(license, today)) === 'soon';

/** Next date first. */
export function soonLicenses<T extends Entry>(licenses: T[], today: number = todayUtc()): T[] {
  return sortLicenses(licenses.filter((l) => endsSoon(l, today)).map((license) => ({ license })), 'expiry', 1).map((i) => i.license as T);
}

/** One key per entry, date and stage: what is not among the hidden ones is new. */
export function noticeKeys(entries: { key: string; license: Entry }[], today: number = todayUtc()): string[] {
  return entries.flatMap(({ key, license }) => {
    const days = daysLeft(license, today);
    if (days === null || days > NOTICE_DAYS || !endsSoon(license, today)) return [];
    return [`${key}|${expiryDay(license)}|${days <= NOTICE_AGAIN_DAYS ? NOTICE_AGAIN_DAYS : NOTICE_DAYS}`];
  });
}

export const isNoticeDue = (keys: string[], hidden: string[]): boolean => keys.some((k) => !hidden.includes(k));

/** Reads the stored list; anything unusable means nothing is hidden. */
export function parseHidden(stored: string | null): string[] {
  try {
    const value: unknown = JSON.parse(stored ?? '[]');
    return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}
