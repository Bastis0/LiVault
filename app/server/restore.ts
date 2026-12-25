// Restore of a backup file: checks a staging copy, brings back the attachment
// files and swaps the database. Everything here is synchronous on purpose, so
// no request can change data between the steps.
import type Database from 'better-sqlite3-multiple-ciphers';
import * as fs from 'fs';
import * as path from 'path';
import { newAttachmentName, sha256Of, writeAttachment } from './attachment-files.js';
import { BACKUP_FILES_TABLE, createPreRestoreBackup } from './backup.js';
import { storedUploadPath, uploadDir } from './config.js';
import { licensesOnDevices, revokeLostByRestore } from './sync/access.js';
import { restartExpiry } from './sync/device-policy.js';
import { DatabaseKeyError, existingServerKey, isPlainDatabase, openDatabase, rekeyDatabase, serverKey } from './db-file.js';
import { getDb as db, initDatabase, isDatabaseEncrypted, reopenDatabase, DB_PATH } from './database.js';

/** The backup itself is unusable; nothing was changed. */
export class InvalidBackupError extends Error {}

export interface RestoreResult {
  /** false: backup from before 1.3.9 without attachment files. */
  includesAttachments: boolean;
  attachments: number;
  /** Name of the backup of the replaced state. */
  previousState: string;
}

const REQUIRED_TABLES = ['users', 'licenses', 'attachments', 'settings'];

const removeDatabaseFile = (file: string) => {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
};

const referencedFiles = (database: Database.Database) =>
  database.prepare("SELECT DISTINCT file_path FROM attachments WHERE file_path != ''").pluck().all() as string[];

const checkBackup = (staging: Database.Database) => {
  if (staging.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('integrity check failed');
  const tables = staging.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  const missing = REQUIRED_TABLES.filter(t => !tables.includes(t));
  if (missing.length > 0) throw new Error(`missing tables: ${missing.join(', ')}`);
  const admins = staging.prepare('SELECT COUNT(*) FROM users WHERE is_admin = 1 AND is_active = 1').pluck().get() as number;
  if (admins === 0) throw new Error('no active administrator');
  return tables.includes(BACKUP_FILES_TABLE);
};

/**
 * Writes the packed files under fresh names and points the staging database to
 * them. Existing files stay untouched and no name from the backup becomes a path.
 * Always encrypted, whatever the live database is: the restored one will be.
 */
const unpackFiles = (staging: Database.Database, written: string[], key: Buffer) => {
  const names = staging.prepare(`SELECT file_path FROM ${BACKUP_FILES_TABLE}`).pluck().all() as string[];
  const read = staging.prepare(`SELECT sha256, content FROM ${BACKUP_FILES_TABLE} WHERE file_path = ?`);
  const relink = staging.prepare('UPDATE attachments SET file_path = ? WHERE file_path = ?');
  for (const name of names) {
    const { sha256, content } = read.get(name) as { sha256: string; content: Buffer };
    if (!Buffer.isBuffer(content) || sha256Of(content) !== sha256) {
      throw new InvalidBackupError(`Ein Anhang in der Sicherung ist beschädigt (${name}).`);
    }
    const target = newAttachmentName(String(name));
    written.push(path.join(uploadDir(), target));
    writeAttachment(target, content, key);
    relink.run(target, name);
  }
  return names.length;
};

interface RemovedDevice {
  token_hash: string; device_name: string; platform: string | null; username: string;
  reason: string; signed_off_at: string | null; created_at: string; delivered_at: string | null; done_at: string | null;
}

interface LiveSyncState {
  orders: RemovedDevice[];
  signedOff: { token_hash: string; revoked_at: string }[];
  /** Highest changelog id ever issued. Never take it from the devices: they send their cursor themselves. */
  lastChange: number;
  onDevices: Map<string, string[]>;
}

/** What the devices rely on: the backup may be older, still list locked out ones as active and lack changes. */
const readSyncState = (): LiveSyncState => ({
  orders: db().prepare(`
    SELECT token_hash, device_name, platform, username, reason, signed_off_at, created_at, delivered_at, done_at
    FROM device_wipes
  `).all() as RemovedDevice[],
  signedOff: db().prepare('SELECT token_hash, revoked_at FROM devices WHERE revoked_at IS NOT NULL')
    .all() as LiveSyncState['signedOff'],
  lastChange: (db().prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog'").pluck().get() as number | undefined) ?? 0,
  onDevices: licensesOnDevices(),
});

const keepSyncState = ({ orders, signedOff, lastChange, onDevices }: LiveSyncState) => {
  const active = db().prepare('SELECT 1 FROM devices WHERE token_hash = ? AND revoked_at IS NULL');
  const insert = db().prepare(`
    INSERT OR IGNORE INTO device_wipes
      (token_hash, device_name, platform, user_id, username, reason, signed_off_at, created_at, delivered_at, done_at)
    VALUES (@token_hash, @device_name, @platform, (SELECT id FROM users WHERE username = @username), @username,
      @reason, @signed_off_at, @created_at, @delivered_at, @done_at)
  `);
  const revoke = db().prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?');
  db().transaction(() => {
    // The ids must go on from here: devices only ask for changes after the last one they saw.
    const raised = db().prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'sync_changelog'").run(lastChange);
    if (raised.changes === 0) db().prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('sync_changelog', ?)").run(lastChange);
    signedOff.forEach(d => revoke.run(d.revoked_at, d.token_hash));
    for (const order of orders) {
      // The backup brings the deleted account back, so its devices work again.
      if (order.reason === 'user_deleted' && !order.signed_off_at && active.get(order.token_hash)) continue;
      insert.run(order);
      revoke.run(order.created_at, order.token_hash);
    }
    revokeLostByRestore(onDevices);
  })();
};

/** Replaces the live database; on any error the old one is back in place. */
const swapDatabase = (stagingPath: string) => {
  const asidePath = `${DB_PATH}.before-restore`;
  const syncState = readSyncState();
  let swapped = false;
  removeDatabaseFile(asidePath);
  try {
    db().close();
    // A leftover WAL would be applied to the new file and damage it.
    if (fs.existsSync(`${DB_PATH}-wal`)) throw new Error('database is in use by another process');
    fs.copyFileSync(DB_PATH, asidePath);
    fs.renameSync(stagingPath, DB_PATH);
    swapped = true;
    reopenDatabase();
    // Backups from older servers lack columns; without this every following
    // backup and restore would fail until the next service start.
    initDatabase();
    keepSyncState(syncState);
    restartExpiry();
  } catch (err) {
    if (db().open) db().close();
    // Before the swap the live file is intact and the copy may be incomplete.
    if (swapped) {
      removeDatabaseFile(DB_PATH);
      fs.renameSync(asidePath, DB_PATH);
    }
    reopenDatabase();
    removeAside(asidePath);
    throw err;
  }
  removeAside(asidePath);
};

/** Best effort: a failure here must not turn a finished swap into an error. */
const removeAside = (asidePath: string) => {
  try {
    removeDatabaseFile(asidePath);
  } catch (err) {
    console.error('Could not remove the database copy:', (err as Error).message);
  }
};

/** An encrypted database without any readable mark: only its size fits. */
const mayBeForeignDatabase = (file: string) => {
  const { size } = fs.statSync(file);
  return size > 0 && size % 4096 === 0 && !isPlainDatabase(file);
};

/** key: key of the database from a .lvbackup file; auto-backups have the one of this server. */
export const restoreBackup = (uploadedPath: string, key?: Buffer): RestoreResult => {
  const stagingPath = path.join(path.dirname(DB_PATH), 'restore-staging.db');
  const written: string[] = [];
  let staging: Database.Database | undefined;
  removeDatabaseFile(stagingPath);

  try {
    fs.copyFileSync(uploadedPath, stagingPath);
    let includesAttachments: boolean;
    try {
      staging = openDatabase(stagingPath, { key });
      staging.pragma('journal_mode = DELETE');
      includesAttachments = checkBackup(staging);
    } catch (err) {
      console.error('restore rejected:', (err as Error).message);
      if (!key && err instanceof DatabaseKeyError && mayBeForeignDatabase(stagingPath)) {
        throw new InvalidBackupError('Diese Sicherung ist mit dem Schlüssel eines anderen Servers verschlüsselt oder beschädigt. ' +
          'Auf einem anderen Server lassen sich nur Sicherungen mit Passphrase (.lvbackup) einspielen.');
      }
      throw new InvalidBackupError('Die Datei ist keine gültige LiVault-Sicherung.');
    }

    // With an encrypted database a missing key is an error: a new one would not fit the data in use.
    const ownKey = isDatabaseEncrypted() ? existingServerKey() : serverKey();
    let attachments = 0;
    if (includesAttachments) {
      attachments = unpackFiles(staging, written, ownKey);
      staging.exec(`DROP TABLE ${BACKUP_FILES_TABLE}`);
      staging.exec('VACUUM');
    }
    staging.close();
    if (key || isPlainDatabase(stagingPath)) rekeyDatabase(stagingPath, ownKey, key);

    const previousState = createPreRestoreBackup();
    const oldFiles = referencedFiles(db());
    swapDatabase(stagingPath);

    if (includesAttachments) removeReplacedFiles(oldFiles);
    return { includesAttachments, attachments, previousState };
  } catch (err) {
    if (staging?.open) staging.close();
    written.forEach(file => fs.rmSync(file, { force: true }));
    throw err;
  } finally {
    removeDatabaseFile(stagingPath);
  }
};

/** Files only the replaced database knew; they are in the pre-restore backup. */
const removeReplacedFiles = (oldFiles: string[]) => {
  try {
    const inUse = new Set(referencedFiles(db()));
    for (const name of oldFiles) {
      const file = storedUploadPath(name);
      if (file && !inUse.has(name)) fs.rmSync(file, { force: true });
    }
  } catch (err) {
    // The restore itself succeeded, leftovers only cost space.
    console.error('Could not remove replaced attachments:', (err as Error).message);
  }
};
