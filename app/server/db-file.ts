// Opening and encrypting database files. The database and all local backups are
// SQLCipher 4 files (AES-256) with a random key that lies outside the data
// directory. Nothing here opens the live database by itself (see database.ts),
// so the maintenance commands (cli.ts) can use it as well.
import Database from 'better-sqlite3-multiple-ciphers';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { databaseKeyFile, ensureDir } from './config.js';

const PLAIN_HEADER = Buffer.from('SQLite format 3\0');

/** The key is missing, damaged or belongs to another database. */
export class DatabaseKeyError extends Error {}

const hasContent = (file: string) => fs.existsSync(file) && fs.statSync(file).size > 0;

/**
 * The header decides, never a flag: a rollback brings an unencrypted file back.
 * Never call it for a database this process has open: closing the file here
 * drops the locks SQLite holds on it.
 */
export const isPlainDatabase = (file: string) => {
  const fd = fs.openSync(file, 'r');
  try {
    const start = Buffer.alloc(PLAIN_HEADER.length);
    fs.readSync(fd, start, 0, start.length, 0);
    return start.equals(PLAIN_HEADER);
  } finally {
    fs.closeSync(fd);
  }
};

const syncToDisk = (target: string) => {
  const fd = fs.openSync(target, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

const readServerKey = (): Buffer | undefined => {
  let content: string;
  try {
    content = fs.readFileSync(databaseKeyFile(), 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new DatabaseKeyError(`Der Datenbankschlüssel ${databaseKeyFile()} ist nicht lesbar (${(err as NodeJS.ErrnoException).code}).`);
  }
  if (!/^[0-9a-f]{64}$/.test(content)) throw new DatabaseKeyError(`Der Datenbankschlüssel ${databaseKeyFile()} ist beschädigt.`);
  return Buffer.from(content, 'hex');
};

/** The key of this server; unlike serverKey() a missing one is never replaced by a new one. */
export const existingServerKey = (): Buffer => {
  const key = readServerKey();
  if (!key) throw new DatabaseKeyError(`Der Datenbankschlüssel ${databaseKeyFile()} fehlt.`);
  return key;
};

/**
 * The key of this server, created on first use. An existing file is never
 * replaced: without it neither the database nor its backups can be read.
 */
export const serverKey = (): Buffer => {
  const existing = readServerKey();
  if (existing) return existing;
  const file = databaseKeyFile();
  const temporary = `${file}.${process.pid}.new`;
  const key = crypto.randomBytes(32);
  try {
    ensureDir(path.dirname(file));
    fs.rmSync(temporary, { force: true });
    fs.writeFileSync(temporary, `${key.toString('hex')}\n`, { mode: 0o600, flag: 'wx', flush: true });
    // Unlike rename, link fails if the file exists in the meantime.
    fs.linkSync(temporary, file);
    syncToDisk(path.dirname(file));
  } catch (err) {
    throw new DatabaseKeyError(`Der Datenbankschlüssel ${file} lässt sich nicht anlegen (${(err as NodeJS.ErrnoException).code}).`);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  if (!readServerKey()?.equals(key)) throw new DatabaseKeyError(`Der Datenbankschlüssel ${file} kam nicht unverändert an.`);
  return key;
};

const selectCipher = (db: Database.Database) => {
  db.pragma("cipher = 'sqlcipher'");
  db.pragma('legacy = 4');
};

const literal = (key: Buffer) => `"x'${key.toString('hex')}'"`;

/**
 * Opens a database file, encrypted or not. Without `key` an encrypted file is
 * opened with the key of this server; that one is never created here.
 */
export const openDatabase = (file: string, options: { key?: Buffer; readonly?: boolean } = {}): Database.Database => {
  const plain = hasContent(file) && isPlainDatabase(file);
  const key = plain ? undefined : options.key ?? readServerKey();
  if (!plain && !key) {
    throw new DatabaseKeyError(`Die Datenbank ist verschlüsselt, aber der Schlüssel ${databaseKeyFile()} fehlt.`);
  }
  const db = new Database(file, { readonly: options.readonly ?? false });
  try {
    if (key) {
      selectCipher(db);
      db.pragma(`key = ${literal(key)}`);
    }
    // SQLite never encrypts its temporary files.
    db.pragma('temp_store = MEMORY');
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    return db;
  } catch (err) {
    db.close();
    if (key && (err as { code?: string }).code === 'SQLITE_NOTADB') {
      throw new DatabaseKeyError('Der Schlüssel passt nicht zur Datenbank, oder die Datei ist beschädigt.');
    }
    throw err;
  }
};

/**
 * Encrypts a file with `to`. Only for private copies: an interrupted run leaves
 * an unusable file, because the journal with the old content stays in memory.
 */
export const rekeyDatabase = (file: string, to: Buffer, from?: Buffer) => {
  const db = openDatabase(file, { key: from });
  try {
    db.pragma('journal_mode = MEMORY');
    selectCipher(db);
    db.pragma(`rekey = ${literal(to)}`);
  } finally {
    db.close();
  }
  if (isPlainDatabase(file)) throw new Error('database is still not encrypted');
};

const tableCounts = (db: Database.Database) => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all() as string[];
  return JSON.stringify(tables.map(name => [name, db.prepare(`SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}"`).pluck().get()]));
};

/** Replaces an unencrypted database by an encrypted one that was checked before. */
const encryptInPlace = (file: string) => {
  const key = serverKey();
  const copy = `${file}.encrypting`;
  const removeCopy = () => ['', '-wal', '-shm', '-journal'].forEach(suffix => fs.rmSync(copy + suffix, { force: true }));
  removeCopy();
  try {
    const db = openDatabase(file);
    let before: string;
    try {
      // Brings everything from the WAL into the file; fails while another process uses it.
      if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('database is in use by another process');
      before = tableCounts(db);
    } finally {
      db.close();
    }
    fs.copyFileSync(file, copy);
    rekeyDatabase(copy, key);

    const check = openDatabase(copy, { key });
    try {
      if (check.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('integrity check failed');
      if (tableCounts(check) !== before) throw new Error('the encrypted copy is incomplete');
    } finally {
      check.close();
    }
    syncToDisk(copy);
    if (fs.existsSync(`${file}-wal`)) throw new Error('database is in use by another process');
    fs.renameSync(copy, file);
    syncToDisk(path.dirname(file));
  } finally {
    removeCopy();
  }
};

let encryptionError: string | null = null;

/** Why the last attempt to encrypt the database failed; it stays in use as it is. */
export const lastEncryptionError = () => encryptionError;

/** Before the live database is opened: creates the key for a new one, encrypts an existing one. */
export const prepareDatabase = (file: string) => {
  encryptionError = null;
  if (!hasContent(file)) {
    serverKey();
    return;
  }
  if (!isPlainDatabase(file)) return;
  try {
    encryptInPlace(file);
    console.log('Database encrypted');
  } catch (err) {
    encryptionError = (err as Error).message;
    console.error('Database could not be encrypted, it stays as it is:', encryptionError);
  }
};
