// The database file is encrypted with a key outside the data directory.
import { closeTestDb, createTestDb, testBackupDir, testDbPath, testSecretsDir, testUploadDir } from './helpers.js';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3-multiple-ciphers';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fail = vi.hoisted(() => ({ on: '' }));
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  const breakAt = (step: string, target: string) => {
    if (fail.on === step && target.includes('.encrypting')) throw new Error('disk full');
  };
  return {
    ...original,
    copyFileSync: (from: string, to: string) => { breakAt('copy', to); original.copyFileSync(from, to); },
    renameSync: (from: string, to: string) => { breakAt('rename', from); original.renameSync(from, to); }
  };
});

const { app } = await import('../app.js');
const { JWT_SECRET } = await import('../auth.js');
const { runAutoBackup } = await import('../backup.js');
const { getDb } = await import('../database.js');
const { isPlainDatabase, lastEncryptionError, openDatabase, prepareDatabase, rekeyDatabase, serverKey } = await import('../db-file.js');

const MARK = 'KLARTEXT-7KQM-9XTR';
const root = path.dirname(testDbPath);
const work = path.join(root, 'work');
const keyFile = path.join(testSecretsDir, 'database.key');
const appDir = path.resolve(import.meta.dirname, '..', '..');
let admin: Record<string, string>;

/** All files below the test directory that contain the marked license key. */
const readable = (dir = root): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const file = path.join(dir, entry.name);
  if (entry.isDirectory()) return readable(file);
  return fs.readFileSync(file).includes(MARK) ? [path.relative(root, file)] : [];
});
/** A database as servers before 1.9.0 left it, with changes still in the WAL. */
const plainDatabase = (name: string) => {
  const file = path.join(work, name);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE licenses (id INTEGER PRIMARY KEY AUTOINCREMENT, license_key TEXT); CREATE TABLE "odd ""name" (x)');
  const insert = db.prepare('INSERT INTO licenses (license_key) VALUES (?)');
  for (let i = 0; i < 500; i++) insert.run(`${MARK}-${i}`);
  db.close();
  return file;
};
const count = (file: string) => {
  const db = openDatabase(file, { readonly: true });
  const n = db.prepare('SELECT COUNT(*) FROM licenses').pluck().get();
  db.close();
  return n;
};

beforeAll(() => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  const id = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").pluck().get();
  admin = { Authorization: `Bearer ${jwt.sign({ userId: id, username: 'admin' }, JWT_SECRET)}` };
});
beforeEach(() => {
  fail.on = '';
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work);
});
afterAll(() => closeTestDb());

describe('converting an existing database', () => {
  it('encrypts it completely and leaves nothing readable', () => {
    const file = plainDatabase('old.db');
    fs.chmodSync(file, 0o640);
    prepareDatabase(file);
    expect(lastEncryptionError()).toBeNull();
    expect(isPlainDatabase(file)).toBe(false);
    expect(count(file)).toBe(500);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(work)).toEqual(['old.db']);
    expect(readable()).toEqual([]);
  });

  it.each(['copy', 'rename'])('keeps the old file when the %s fails, and succeeds next time', step => {
    const file = plainDatabase('broken.db');
    fail.on = step;
    prepareDatabase(file);
    expect(lastEncryptionError()).toBe('disk full');
    expect(isPlainDatabase(file)).toBe(true);
    expect(count(file)).toBe(500);
    expect(fs.readdirSync(work).filter(name => name.includes('.encrypting'))).toEqual([]);
    fail.on = '';
    prepareDatabase(file);
    expect(lastEncryptionError()).toBeNull();
    expect(count(file)).toBe(500);
    expect(isPlainDatabase(file)).toBe(false);
  });

  it('ignores what an interrupted run left behind', () => {
    const file = plainDatabase('again.db');
    fs.writeFileSync(`${file}.encrypting`, 'half a file');
    fs.writeFileSync(`${file}.encrypting-journal`, 'x');
    prepareDatabase(file);
    expect(count(file)).toBe(500);
    expect(fs.readdirSync(work)).toEqual(['again.db']);
  });

  it('does not touch a database another process uses', () => {
    const file = plainDatabase('busy.db');
    const other = new Database(file);
    other.pragma('journal_mode = WAL');
    other.prepare('SELECT COUNT(*) FROM licenses').get();
    prepareDatabase(file);
    expect(lastEncryptionError()).toBeTruthy();
    other.prepare('INSERT INTO licenses (license_key) VALUES (?)').run('noch da');
    other.close();
    expect(isPlainDatabase(file)).toBe(true);
    expect(count(file)).toBe(501);
  }, 20000);
});

describe('the key', () => {
  it('lies in a private file and is never replaced', () => {
    const before = fs.readFileSync(keyFile, 'utf8');
    expect(before).toMatch(/^[0-9a-f]{64}\n$/);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(serverKey().toString('hex')).toBe(before.trim());
    expect(fs.readFileSync(keyFile, 'utf8')).toBe(before);
    expect(fs.readdirSync(testSecretsDir).filter(name => name.endsWith('.new'))).toEqual([]);
  });

  it('a missing, foreign or damaged key stops the server and changes nothing', () => {
    const secrets = path.join(work, 'secrets');
    const data = path.join(work, 'live.db');
    const run = () => spawnSync(path.join(appDir, 'node_modules', '.bin', 'tsx'), ['server/index.ts'], {
      cwd: appDir, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PORT: '0', LIVAULT_DB_PATH: data, LIVAULT_SECRETS_DIR: secrets }
    });
    fs.copyFileSync(plainDatabase('source.db'), data);
    rekeyDatabase(data, Buffer.alloc(32, 7));
    const before = fs.readFileSync(data);

    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/LiVault startet nicht: .*database\.key fehlt/);
    expect(fs.existsSync(path.join(secrets, 'database.key'))).toBe(false);

    fs.mkdirSync(secrets, { recursive: true });
    for (const [content, message] of [['ab'.repeat(32), /passt nicht/], ['abc', /beschädigt/]] as const) {
      fs.writeFileSync(path.join(secrets, 'database.key'), content);
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(message);
      expect(result.stderr).not.toContain('ab'.repeat(32));
      expect(fs.readFileSync(path.join(secrets, 'database.key'), 'utf8')).toBe(content);
    }
    expect(fs.readFileSync(data).equals(before)).toBe(true);
  }, 60000);

  it.each([['damaged', /beschädigt/], ['impossible to create', /nicht (anlegen|lesbar)/]])('%s: a readable database stays in use', (kind, message) => {
    const secrets = path.join(work, 'keys');
    const file = plainDatabase('stays.db');
    if (kind === 'damaged') {
      fs.mkdirSync(secrets);
      fs.writeFileSync(path.join(secrets, 'database.key'), 'abc');
    } else {
      fs.writeFileSync(secrets, 'a file instead of the directory');
    }
    process.env.LIVAULT_SECRETS_DIR = secrets;
    try {
      prepareDatabase(file);
      expect(lastEncryptionError()).toMatch(message);
      expect(isPlainDatabase(file)).toBe(true);
      expect(count(file)).toBe(500);
    } finally {
      process.env.LIVAULT_SECRETS_DIR = testSecretsDir;
    }
  });

  it('without it no backup is written', () => {
    fs.renameSync(keyFile, `${keyFile}.away`);
    try {
      expect(() => runAutoBackup()).toThrow(/fehlt/);
      expect(fs.readdirSync(testBackupDir)).toEqual([]);
      expect(fs.existsSync(keyFile)).toBe(false);
    } finally {
      fs.renameSync(`${keyFile}.away`, keyFile);
    }
  });
});

describe('nothing readable on the disk', () => {
  const PASSPHRASE = 'eine lange passphrase';
  const licenses = () => getDb().prepare('SELECT license_key FROM licenses ORDER BY id').pluck().all();
  const restore = (file: string, passphrase = '') => request(app).post('/api/restore').set(admin).field('passphrase', passphrase).attach('file', file);

  it('after creating, importing, backing up and restoring', async () => {
    await request(app).post('/api/licenses').set(admin).send({ description: 'A', license_key: MARK, status: 'active' }).expect(201);
    await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', JSON.stringify({ description: 'Beschreibung', license_key: 'Schluessel' }))
      .attach('file', Buffer.from(`Beschreibung;Schluessel\nB;${MARK}-2\n`), 'x.csv').expect(200);
    expect(licenses()).toEqual([MARK, `${MARK}-2`]);
    expect(readable()).toEqual([]);

    runAutoBackup();
    const res = await request(app).post('/api/backup').set(admin).send({ passphrase: PASSPHRASE }).buffer(true).parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    }).expect(200);
    expect(res.headers['content-disposition']).toMatch(/\.lvbackup"/);
    const download = path.join(work, 'x.lvbackup');
    fs.writeFileSync(download, res.body as Buffer);
    expect(readable()).toEqual([]);
    expect(fs.readdirSync(testUploadDir)).toEqual([]);

    const before = licenses();
    const local = path.join(testBackupDir, fs.readdirSync(testBackupDir)[0]);
    for (const [file, passphrase] of [[local, ''], [download, PASSPHRASE]]) {
      getDb().prepare('DELETE FROM licenses').run();
      await restore(file, passphrase).expect(200);
      expect(licenses()).toEqual(before);
      expect(readable()).toEqual([]);
    }
  });

  it('a download needs a passphrase of 12 characters', async () => {
    for (const passphrase of [undefined, '', 'zu kurz', 42]) {
      const res = await request(app).post('/api/backup').set(admin).send({ passphrase }).expect(400);
      expect(res.body.error).toMatch(/12 Zeichen/);
    }
    expect(fs.readdirSync(testUploadDir)).toEqual([]);
  });

  it('explains why the auto-backup of another server cannot be used', async () => {
    const before = licenses();
    const foreign = path.join(work, 'foreign.db');
    fs.copyFileSync(plainDatabase('any.db'), foreign);
    rekeyDatabase(foreign, Buffer.alloc(32, 9));
    expect((await restore(foreign).expect(400)).body.error).toMatch(/anderen Servers.*\.lvbackup/);
    expect(licenses()).toEqual(before);
  });

  it('a readable old backup is encrypted while it is restored', async () => {
    const old = path.join(work, 'old.db');
    runAutoBackup();
    fs.copyFileSync(path.join(testBackupDir, fs.readdirSync(testBackupDir).filter(n => n.startsWith('auto-')).sort().pop()!), old);
    const db = openDatabase(old);
    db.pragma("rekey = ''");
    db.close();
    expect(readable()).toEqual(['work/old.db']);
    await restore(old).expect(200);
    fs.rmSync(old);
    expect(readable()).toEqual([]);
    expect((await request(app).get('/api/backup/auto').set(admin)).body).toMatchObject({ databaseEncrypted: true, encryptionError: null });
  });
});

it('the maintenance commands read and change the encrypted database', () => {
  const run = (command: string, extra = {}) => spawnSync(path.join(appDir, 'node_modules', '.bin', 'tsx'), ['server/cli.ts', command], {
    cwd: appDir, encoding: 'utf8', env: { ...process.env, LIVAULT_DB_PATH: path.join(work, 'cli.db'), ...extra }
  });
  expect(run('counts').status).toBe(1);
  expect(run('reset-admin', { ADMIN_PASS: 'neues-kennwort' }).stdout).toMatch(/Admin-Passwort aktualisiert/);
  expect(isPlainDatabase(path.join(work, 'cli.db'))).toBe(false);
  expect(run('counts').stdout).toBe('0 0 1 0\n');
}, 60000);
