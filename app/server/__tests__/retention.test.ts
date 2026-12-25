// Rolling retention: newest backup per day, week and month.
import { describe, expect, it } from 'vitest';
import { expiredBackups } from '../retention.js';

const DAY = 24 * 60 * 60 * 1000;
const name = (d: Date) => `auto-backup-${d.toISOString().replace(/[:.]/g, '-')}.db`;
const date = (n: string) => n.slice(12, 22);
/** Runs a schedule day by day, pruning after each backup like the server. */
const simulate = (start: string, days: number, retention: Parameters<typeof expiredBackups>[1]) => {
  let files: string[] = [];
  for (let i = 0; i < days; i++) {
    files.push(name(new Date(new Date(`${start}T12:00:00Z`).getTime() + i * DAY)));
    const expired = expiredBackups(files, retention);
    files = files.filter(f => !expired.includes(f));
  }
  return files.map(date).sort().reverse();
};

describe('expiredBackups', () => {
  it('daily backups over a year leave 7 days, 4 weeks and 3 months', () => {
    // 2026-12-23 is a Wednesday.
    expect(simulate('2025-12-24', 365, { last: 1, days: 7, weeks: 4, months: 3 })).toEqual([
      '2026-12-23', '2026-12-22', '2026-12-21', '2026-12-20', '2026-12-19', '2026-12-18', '2026-12-17',
      '2026-12-13', '2026-12-06', '2026-11-30', '2026-10-31'
    ]);
  });

  it('weeks run from Monday to Sunday across the turn of the year', () => {
    const files = ['2026-12-27', '2026-12-28', '2027-01-03', '2027-01-04'].map(d => name(new Date(`${d}T12:00:00Z`)));
    expect(expiredBackups(files, { last: 1, days: 0, weeks: 3, months: 0 }).map(date)).toEqual(['2026-12-28']);
  });

  it('keeps the newest backup of a day and the last ones regardless of age', () => {
    const files = [8, 10, 12, 14].map(h => name(new Date(2026, 5, 10, h)));
    expect(expiredBackups(files, { last: 1, days: 7, weeks: 4, months: 3 })).toEqual([files[2], files[1], files[0]]);
    expect(expiredBackups(files, { last: 3, days: 7, weeks: 4, months: 3 })).toEqual([files[0]]);
  });

  it('periods without a backup do not count', () => {
    const files = ['2024-01-10', '2024-05-10', '2026-06-10'].map(d => name(new Date(`${d}T12:00:00Z`)));
    expect(expiredBackups(files, { last: 1, days: 0, weeks: 0, months: 3 })).toEqual([]);
  });

  it('never removes the newest backup or foreign files', () => {
    const files = ['pre-restore-2020-01-01T00-00-00-000Z.db', 'auto-backup-meins.db', 'notiz.txt', name(new Date('2020-01-01T12:00:00Z'))];
    expect(expiredBackups(files, { last: 0, days: 0, weeks: 0, months: 0 })).toEqual([]);
  });
});
