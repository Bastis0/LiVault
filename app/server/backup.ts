// Backup file (database plus attachment files), auto-backup and its scheduler.
// The counterpart is restore.ts.
import type Database from 'better-sqlite3-multiple-ciphers';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { encryptFile } from './backup-crypto.js';
import { DamagedAttachmentError, readAttachment, sha256Of } from './attachment-files.js';
import { autoBackupDir, ensureDir } from './config.js';
import { getDb as db } from './database.js';
import { openDatabase, rekeyDatabase } from './db-file.js';
import { expiredBackups, type Retention } from './retention.js';
import { getSetting, setSetting, setDefaultSetting } from './settings.js';

/** Exists only in backup files and holds the attachment files. */
export const BACKUP_FILES_TABLE = 'livault_backup_files';

const KEEP_PRE_RESTORE = 3;

export interface BackupResult {
  attachments: number;
  /** Attachments whose file is missing or damaged on the server and thus not in the backup. */
  missing: number;
}

/**
 * Writes one .db file with the database and all attachment files. Synchronous
 * on purpose: no request can delete a file between the snapshot and the copy.
 * Only referenced files are packed, because the upload directory also holds
 * temporary imports. targetPath appears only once the backup is complete. The
 * file is encrypted with the key of this server, like the database.
 */
export const createBackup = (targetPath: string): BackupResult => {
  const partialPath = `${targetPath}.partial`;
  let snapshot: Database.Database | undefined;
  try {
    fs.rmSync(partialPath, { force: true });
    db().prepare('VACUUM INTO ?').run(partialPath);
    snapshot = openDatabase(partialPath);
    const result = packFiles(snapshot);
    snapshot.close();
    fs.renameSync(partialPath, targetPath);
    if (result.missing > 0) console.error(`backup: ${result.missing} attachment file(s) missing on disk`);
    return result;
  } catch (err) {
    if (snapshot?.open) snapshot.close();
    fs.rmSync(partialPath, { force: true });
    fs.rmSync(`${partialPath}-journal`, { force: true });
    throw err;
  }
};

/**
 * Turns a local backup into a .lvbackup file that any server can restore with
 * the passphrase alone. The key of this server does not leave it.
 */
export const exportBackup = async (source: string, target: string, passphrase: string): Promise<void> => {
  const copy = `${target}.rekey`;
  const key = crypto.randomBytes(32);
  try {
    fs.copyFileSync(source, copy);
    rekeyDatabase(copy, key);
    await encryptFile(copy, target, passphrase, key);
  } finally {
    fs.rmSync(copy, { force: true });
  }
};

/** One damaged file must not prevent the backup of everything else; a disk or key error must. */
const readForBackup = (filePath: string) => {
  try {
    return readAttachment(filePath);
  } catch (err) {
    if (!(err instanceof DamagedAttachmentError)) throw err;
    console.error(`backup: attachment ${filePath} left out:`, err.message);
    return undefined;
  }
};

const packFiles = (snapshot: Database.Database): BackupResult => {
  // Present when a server before 1.3.9 restored one of these backups.
  snapshot.exec(`DROP TABLE IF EXISTS ${BACKUP_FILES_TABLE}`);
  snapshot.exec(`CREATE TABLE ${BACKUP_FILES_TABLE} (file_path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, content BLOB NOT NULL)`);
  const insert = snapshot.prepare(`INSERT INTO ${BACKUP_FILES_TABLE} (file_path, sha256, content) VALUES (?, ?, ?)`);
  // Deleted attachments are included: a sync client may still restore them.
  const rows = snapshot.prepare(
    "SELECT file_path, MIN(is_deleted) AS is_deleted FROM attachments WHERE file_path != '' GROUP BY file_path"
  ).all() as { file_path: string; is_deleted: number }[];

  const result: BackupResult = { attachments: 0, missing: 0 };
  for (const row of rows) {
    const content = readForBackup(row.file_path);
    if (!content) {
      if (!row.is_deleted) result.missing++;
      continue;
    }
    insert.run(row.file_path, sha256Of(content), content);
    result.attachments++;
  }
  return result;
};

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

const removeBackups = (names: string[]) => names.forEach(name => {
  try { fs.unlinkSync(path.join(autoBackupDir(), name)); } catch { /* best effort */ }
});

/** Whole number within the limits, otherwise the fallback. */
export const retentionValue = (value: unknown, fallback: number, min = 0) => {
  const n = value === undefined || value === null || value === '' ? NaN : Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(999, Math.max(min, n)) : fallback;
};

export const getRetention = (): Retention => ({
  last: retentionValue(getSetting('auto_backup_keep'), 7, 1),
  days: retentionValue(getSetting('auto_backup_keep_days'), 7),
  weeks: retentionValue(getSetting('auto_backup_keep_weeks'), 4),
  months: retentionValue(getSetting('auto_backup_keep_months'), 3)
});

export const parseTime = (value?: string) => {
  if (!value) return null;
  const m = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return { h, min };
};

const isAutoBackupDue = (now: Date, lastRunIso: string | undefined, settings: {
  unit: 'hours' | 'days' | 'weekly';
  value: number;
  time?: string;
  weekday?: number;
}) => {
  const lastRun = lastRunIso ? new Date(lastRunIso) : null;
  const value = Math.max(1, settings.value || 1);

  if (settings.unit === 'hours') {
    if (!lastRun) return true;
    const next = new Date(lastRun.getTime() + value * 60 * 60 * 1000);
    return now >= next;
  }

  const time = parseTime(settings.time) || { h: 2, min: 0 };
  if (settings.unit === 'days') {
    if (!lastRun) {
      const todayAt = new Date(now);
      todayAt.setHours(time.h, time.min, 0, 0);
      return now >= todayAt;
    }
    const next = new Date(lastRun);
    next.setDate(next.getDate() + value);
    next.setHours(time.h, time.min, 0, 0);
    return now >= next;
  }

  // weekly
  const weekday = Number.isFinite(settings.weekday) ? Number(settings.weekday) : 0;
  if (!lastRun) {
    const next = new Date(now);
    const delta = (weekday - next.getDay() + 7) % 7;
    next.setDate(next.getDate() + delta);
    next.setHours(time.h, time.min, 0, 0);
    return now >= next;
  }
  const next = new Date(lastRun);
  const delta = (weekday - next.getDay() + 7) % 7 || 7 * value;
  next.setDate(next.getDate() + delta);
  next.setHours(time.h, time.min, 0, 0);
  return now >= next;
};

export const runAutoBackup = (): BackupResult => {
  ensureDir(autoBackupDir());
  const result = createBackup(path.join(autoBackupDir(), `auto-backup-${stamp()}.db`));
  removeBackups(expiredBackups(fs.readdirSync(autoBackupDir()), getRetention()));
  return result;
};

/** Saves the current state before a restore replaces it. Returns the file name. */
export const createPreRestoreBackup = (): string => {
  ensureDir(autoBackupDir());
  const name = `pre-restore-${stamp()}.db`;
  createBackup(path.join(autoBackupDir(), name));
  // The names sort by time.
  removeBackups(fs.readdirSync(autoBackupDir()).filter(f => /^pre-restore-.*\.db$/.test(f)).sort().reverse().slice(KEEP_PRE_RESTORE));
  return name;
};

export const initAutoBackupSettings = () => {
  setDefaultSetting('auto_backup_enabled', '0');
  setDefaultSetting('auto_backup_unit', 'days');
  setDefaultSetting('auto_backup_value', '1');
  setDefaultSetting('auto_backup_time', '02:00');
  setDefaultSetting('auto_backup_weekday', '0');
  setDefaultSetting('auto_backup_keep', '7');
  setDefaultSetting('auto_backup_keep_days', '7');
  setDefaultSetting('auto_backup_keep_weeks', '4');
  setDefaultSetting('auto_backup_keep_months', '3');
};

/** Checks once a minute whether an auto-backup is due. */
export const startAutoBackupScheduler = () => {
  setInterval(() => {
    try {
      if (getSetting('auto_backup_enabled') !== '1') return;
      const unit = (getSetting('auto_backup_unit') || 'days') as 'hours' | 'days' | 'weekly';
      const value = Number(getSetting('auto_backup_value') || '1');
      const time = getSetting('auto_backup_time') || '02:00';
      const weekday = Number(getSetting('auto_backup_weekday') || '0');
      const lastRun = getSetting('auto_backup_last_run');
      const due = isAutoBackupDue(new Date(), lastRun, { unit, value, time, weekday });
      if (!due) return;
      runAutoBackup();
      setSetting('auto_backup_last_run', new Date().toISOString());
    } catch (err) {
      console.error('auto-backup failed:', (err as Error).message);
    }
  }, 60 * 1000);
};
