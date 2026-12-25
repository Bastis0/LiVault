// Calculations behind the shared license views (app/src/shared/visuals.ts).
import { describe, expect, it } from 'vitest';
import {
  daysLeft, DAY_MS, formatDay, parseDay, rosettePath, sortLicenses, termLabel, termSentence, termShare, termTone, webUrl, yearCalendar,
} from '../../app/src/shared/visuals';

const today = Date.UTC(2026, 11, 23);
const squares = (path: string) => (path.match(/M/g) ?? []).length;

describe('dates and remaining term', () => {
  it('reads ISO and German dates and rejects everything else', () => {
    expect(parseDay('2027-01-14')).toBe(Date.UTC(2027, 0, 14));
    expect(parseDay('2027-01-14 10:00:00')).toBe(Date.UTC(2027, 0, 14));
    expect(parseDay('14.1.2027')).toBe(Date.UTC(2027, 0, 14));
    for (const bad of ['', null, undefined, 'lifetime', '31.02.2027', '2027-13-01']) expect(parseDay(bad)).toBeNull();
    expect(formatDay('2027-01-04')).toBe('04.01.2027');
    expect(formatDay('lifetime')).toBe('lifetime');
  });

  it('prefers the normalized date and falls back to the entered one', () => {
    expect(daysLeft({ expiry_date: 'unklar', expiry_date_norm: '2027-01-14' }, today)).toBe(22);
    expect(daysLeft({ expiry_date: '14.01.2027', expiry_date_norm: 'unklar' }, today)).toBe(22);
    expect(daysLeft({ expiry_date: '' }, today)).toBeNull();
  });

  it('words and colors the term', () => {
    expect([null, -12, -1, 0, 1, 22].map(termLabel)).toEqual([
      'Kein Ablaufdatum', 'Seit 12 Tagen abgelaufen', 'Seit 1 Tag abgelaufen', 'Läuft heute ab', 'Noch 1 Tag', 'Noch 22 Tage',
    ]);
    expect(termSentence('Tower', -1)).toBe('Tower ist seit 1 Tag abgelaufen');
    expect([null, -1, 0, 59, 60].map(termTone)).toEqual(['none', 'expired', 'soon', 'soon', 'ok']);
    expect([null, -5, 365, 4000].map(termShare)).toEqual([0, 0, 100, 100]);
  });
});

describe('sorting', () => {
  it('keeps entries without a date last in both directions', () => {
    const items = ['', '2027-05-01', '2026-01-01'].map((expiry_date, i) => ({ key: i, license: { description: `L${i}`, expiry_date } }));
    expect(sortLicenses(items, 'expiry', 1).map((i) => i.key)).toEqual([2, 1, 0]);
    expect(sortLicenses(items, 'expiry', -1).map((i) => i.key)).toEqual([1, 2, 0]);
  });
});

describe('calendar', () => {
  it.each([true, false])('counts the remaining days up to the last valid one (weeks: %s)', (weeks) => {
    const c = yearCalendar(today + 22 * DAY_MS, today, weeks);
    expect([squares(c.past), squares(c.today), squares(c.rest)]).toEqual([343, 1, 22]);
  });

  it.each([true, false])('keeps every day inside the drawing, whatever weekday it ends on (weeks: %s)', (weeks) => {
    for (let i = 0; i < 7; i++) {
      const c = yearCalendar(today + i * DAY_MS, today, weeks);
      for (const [, x, y] of (c.past + c.today + c.rest).matchAll(/M([\d.]+) ([\d.]+)/g)) {
        expect(Number(x)).toBeLessThan(c.width);
        expect(Number(y)).toBeLessThan(c.height);
      }
    }
  });

  it('covers expired, far away and missing dates', () => {
    expect(yearCalendar(today - 10 * DAY_MS, today, true)).toMatchObject({ today: '', rest: '' });
    for (const end of [today + 2000 * DAY_MS, null]) expect(squares(yearCalendar(end, today, true).today)).toBe(1);
  });
});

it('derives a stable pattern per key and links only to web addresses', () => {
  expect(rosettePath('A-1')).toBe(rosettePath('A-1'));
  expect(rosettePath('A-1')).not.toBe(rosettePath('B-2'));
  expect(rosettePath('')).not.toContain('NaN');
  expect(webUrl('https://beispiel.de/x')).toBe('https://beispiel.de/x');
  expect(webUrl('javascript:alert(1)')).toBeNull();
});
