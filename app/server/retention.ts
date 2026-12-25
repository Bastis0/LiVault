// Rolling retention of auto-backups (pure logic, the files live in backup.ts).

export interface Retention {
  /** Newest backups regardless of their age, at least 1. */
  last: number;
  days: number;
  weeks: number;
  months: number;
}

const NAME = /^auto-backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/;

/** Time of an auto-backup taken from its name, null for any other file. */
export const backupTime = (name: string): Date | null => {
  const m = NAME.exec(name);
  if (!m) return null;
  const time = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return isNaN(time.getTime()) ? null : time;
};

// Periods follow the time zone of the server, like the schedule.
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const monthKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
/** Weeks start on Monday; the key is the date of that Monday. */
const weekKey = (d: Date) => dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)));

/**
 * Names of the auto-backups that are no longer needed. The newest backup of
 * each of the last N days, weeks and months is kept. Only periods that have a
 * backup count, so a server that was off for a while does not lose its history.
 * Files with an unknown name are never returned.
 */
export const expiredBackups = (names: string[], retention: Retention): string[] => {
  const backups = names
    .map(name => ({ name, time: backupTime(name) }))
    .filter((b): b is { name: string; time: Date } => b.time !== null)
    .sort((a, b) => b.time.getTime() - a.time.getTime());

  const keep = new Set(backups.slice(0, Math.max(1, retention.last)).map(b => b.name));
  const keepNewestPer = (key: (d: Date) => string, count: number) => {
    const seen = new Set<string>();
    for (const { name, time } of backups) {
      if (seen.has(key(time))) continue;
      if (seen.size >= count) break;
      seen.add(key(time));
      keep.add(name);
    }
  };
  keepNewestPer(dayKey, retention.days);
  keepNewestPer(weekKey, retention.weeks);
  keepNewestPer(monthKey, retention.months);
  return backups.filter(b => !keep.has(b.name)).map(b => b.name);
};
