import { createTestDb, closeTestDb, testBackupDir, testDbPath, testSecretsDir } from './helpers.js';
import Database from 'better-sqlite3-multiple-ciphers';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startWebdav } from './fixtures/webdav-server.js';

const { copyOffsite, offsiteState, offsiteTick, savePassphrase, saveTarget, testTarget } = await import('../offsite/index.js');
const { CertificateError } = await import('../offsite/webdav.js');
const { decryptFile } = await import('../backup-crypto.js');
const { isPlainDatabase, openDatabase } = await import('../db-file.js');
const { runAutoBackup, initAutoBackupSettings } = await import('../backup.js');
const { getDb } = await import('../database.js');
const { setSetting } = await import('../settings.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-offsite-test-'));
const share = path.join(dir, 'smb', 'livault');
const log = path.join(dir, 'smb.log');
const PASSPHRASE = 'eine lange passphrase';
const PASSWORD = 'geheim-nas';
const smb = { server: '192.0.2.1', share: 'backup', folder: 'livault', username: 'sicherung' };
const FOREIGN = ['livault-notizen.txt', 'urlaub.jpg', 'livault-2020-01-01.lvbackup'];
let dav: Awaited<ReturnType<typeof startWebdav>>;

const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const copies = (folder = share) => fs.readdirSync(folder).filter(n => !FOREIGN.includes(n)).sort();
const saveSmb = (extra = {}) => saveTarget('smb', { enabled: true, config: smb, password: PASSWORD, ...extra });
/** An unencrypted auto-backup, as servers before 1.9.0 left them behind. */
const fakeBackup = (day: string) => {
  const file = path.join(testBackupDir, `auto-backup-${day}T02-00-00-000Z.db`);
  fs.rmSync(file, { force: true });
  const db = new Database(file);
  db.exec('CREATE TABLE note (day TEXT)');
  db.prepare('INSERT INTO note VALUES (?)').run(day);
  db.close();
};
const read = async (copy: string, sql: string) => {
  const plain = path.join(dir, 'read.db');
  const key = await decryptFile(copy, plain, PASSPHRASE);
  expect(key).toHaveLength(32);
  expect(isPlainDatabase(plain)).toBe(false);
  // The key of this server must not be needed, nor fit.
  expect(() => openDatabase(plain)).toThrow(/passt nicht/);
  const db = openDatabase(plain, { key });
  const value = db.prepare(sql).pluck().get();
  db.close();
  fs.rmSync(plain);
  return value;
};

beforeAll(async () => {
  createTestDb();
  initAutoBackupSettings();
  process.env.LIVAULT_SMBCLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-smbclient.mjs');
  process.env.FAKE_SMB_ROOT = path.join(dir, 'smb');
  process.env.FAKE_SMB_LOG = log;
  dav = await startWebdav(dir, { username: 'sicherung', password: PASSWORD });
});

afterAll(async () => {
  await dav.close();
  fs.rmSync(dir, { recursive: true, force: true });
  closeTestDb();
});

beforeEach(() => {
  delete process.env.FAKE_SMB_FAIL;
  delete process.env.FAKE_SMB_CORRUPT;
  for (const folder of [share, testBackupDir, path.join(testSecretsDir, 'backup-secrets.json')]) fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(share, { recursive: true });
  fs.mkdirSync(testBackupDir, { recursive: true });
  fs.readdirSync(dav.root).forEach(n => fs.unlinkSync(path.join(dav.root, n)));
  fs.writeFileSync(log, '');
  dav.requests.length = 0;
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'offsite_%'").run();
  getDb().prepare('DELETE FROM audit_log').run();
  savePassphrase(PASSPHRASE);
});

describe('configuration', () => {
  it('needs a passphrase of at least 12 characters before a target can be enabled', () => {
    expect(() => savePassphrase('zu kurz')).toThrow(/12 Zeichen/);
    fs.rmSync(path.join(testSecretsDir, 'backup-secrets.json'));
    expect(() => saveSmb()).toThrow(/Passphrase/);
  });

  it('keeps secrets out of the database and in a private file', async () => {
    saveSmb();
    getDb().pragma('wal_checkpoint(TRUNCATE)');
    const database = fs.readFileSync(testDbPath);
    expect(database.includes(PASSWORD)).toBe(false);
    expect(database.includes(PASSPHRASE)).toBe(false);
    expect(fs.statSync(path.join(testSecretsDir, 'backup-secrets.json')).mode & 0o777).toBe(0o600);
    const state = JSON.stringify(await offsiteState());
    expect(state).not.toContain(PASSWORD);
    expect(state).not.toContain(PASSPHRASE);
  });

  it('does not reuse the password for another address', async () => {
    saveSmb();
    expect(() => saveSmb({ password: '', config: { ...smb, server: '192.0.2.99' } })).toThrow(/Kennwort/);
    // Same address: an empty field keeps the stored password.
    expect(() => saveSmb({ password: '' })).not.toThrow();
  });

  it('does not use the password when a restored database names another server', async () => {
    saveSmb();
    fakeBackup('2026-12-20');
    setSetting('offsite_smb_config', JSON.stringify({ ...smb, server: 'boese.example' }));
    await copyOffsite();
    expect(calls()).toEqual([]);
    expect((await offsiteState()).smb.error).toMatch(/kein Kennwort/);
  });

  it.each([
    { folder: 'a"; !id; "' }, { folder: '../andere' }, { folder: 'a;b' }, { share: 'x"y' }, { server: '-option' }, { server: 'nas/x' }, { username: 'a\nb' },
  ])('rejects %o', change => {
    expect(() => saveSmb({ config: { ...smb, ...change } })).toThrow();
  });
});

describe('copying to SMB', () => {
  it('stores an encrypted copy that decrypts to the auto-backup', async () => {
    saveSmb();
    runAutoBackup();
    await offsiteTick();
    const [name] = copies();
    expect(copies()).toHaveLength(1);
    expect(name).toMatch(/^livault-.*Z\.lvbackup$/);
    expect(await read(path.join(share, name), 'SELECT COUNT(*) FROM users')).toBe(getDb().prepare('SELECT COUNT(*) FROM users').pluck().get());
    expect((await offsiteState()).smb).toMatchObject({ error: null, copiedAt: expect.any(String) });
  });

  it('never puts the password into the arguments and requires SMB 3', async () => {
    saveSmb();
    fakeBackup('2026-12-20');
    await copyOffsite();
    expect(calls().length).toBeGreaterThan(3);
    for (const call of calls()) {
      expect(call.args.join(' ')).not.toContain(PASSWORD);
      expect(call.args).toContain('--option=client min protocol=SMB3_00');
      expect(call.mode).toBe(0o600);
    }
  });

  it('copies each backup once', async () => {
    saveSmb();
    fakeBackup('2026-12-20');
    await offsiteTick();
    const before = calls().length;
    await offsiteTick();
    expect(calls()).toHaveLength(before);
    await copyOffsite();
    expect(copies()).toHaveLength(1);
  });

  it('runs only once at a time', async () => {
    saveSmb();
    fakeBackup('2026-12-20');
    await Promise.all([copyOffsite(), copyOffsite(), offsiteTick()]);
    expect(calls().filter(c => / put |^put/.test(c.args.at(-1)))).toHaveLength(1);
  });

  it('reports an unreachable NAS, keeps the local backup and retries after an hour', async () => {
    saveSmb();
    process.env.FAKE_SMB_FAIL = 'NT_STATUS_HOST_UNREACHABLE';
    runAutoBackup();
    await offsiteTick();
    expect(fs.readdirSync(testBackupDir)).toHaveLength(1);
    expect((await offsiteState()).smb.error).toMatch(/nicht erreichbar/);

    delete process.env.FAKE_SMB_FAIL;
    await offsiteTick(Date.now() + 59 * 60 * 1000);
    expect(copies()).toEqual([]);
    await offsiteTick(Date.now() + 61 * 60 * 1000);
    expect(copies()).toHaveLength(1);
    expect((await offsiteState()).smb.error).toBeNull();
  });

  it('does not accept a copy that arrived changed, and cleans it up next time', async () => {
    saveSmb();
    fakeBackup('2026-12-20');
    process.env.FAKE_SMB_CORRUPT = '1';
    await copyOffsite();
    expect((await offsiteState()).smb.error).toMatch(/nicht unverändert/);
    expect(copies()).toEqual(['livault-2026-12-20T02-00-00-000Z.lvbackup.partial']);
    delete process.env.FAKE_SMB_CORRUPT;
    fakeBackup('2026-12-21');
    await copyOffsite();
    expect(copies()).toEqual(['livault-2026-12-21T02-00-00-000Z.lvbackup']);
  });

  it('applies the retention and leaves foreign files alone', async () => {
    for (const [key, value] of [['', '2'], ['_days', '0'], ['_weeks', '0'], ['_months', '0']]) setSetting(`auto_backup_keep${key}`, value);
    FOREIGN.forEach(n => fs.writeFileSync(path.join(share, n), n));
    saveSmb();
    for (const day of ['2026-12-18', '2026-12-19', '2026-12-20']) {
      fakeBackup(day);
      await copyOffsite();
    }
    expect(copies()).toEqual(['livault-2026-12-19T02-00-00-000Z.lvbackup', 'livault-2026-12-20T02-00-00-000Z.lvbackup']);
    expect(fs.readdirSync(share)).toEqual(expect.arrayContaining(FOREIGN));
  });

  it('tests the connection without leaving a file', async () => {
    await testTarget('smb', { config: smb, password: PASSWORD });
    expect(fs.readdirSync(share)).toEqual([]);
    await expect(testTarget('smb', { config: smb, password: 'falsch' })).rejects.toThrow(/abgelehnt/);
    await expect(testTarget('smb', { config: { ...smb, folder: 'fehlt' }, password: PASSWORD })).rejects.toThrow(/nicht gefunden/);
  });
});

describe('copying to WebDAV', () => {
  const input = (extra = {}) => ({ enabled: true, config: { url: dav.url, username: 'sicherung' }, password: PASSWORD, ...extra });

  it('sends nothing to a server with an unknown certificate', async () => {
    const error = await testTarget('webdav', input()).catch(e => e);
    expect(error).toBeInstanceOf(CertificateError);
    expect(error.fingerprint).toBe(dav.fingerprint);
    await expect(testTarget('webdav', input({ fingerprint: dav.fingerprint.replace(/^../, m => (m === '00' ? '01' : '00')) }))).rejects.toThrow(CertificateError);
    expect(dav.requests).toEqual([]);
  });

  it('copies after the fingerprint was confirmed', async () => {
    await testTarget('webdav', input({ fingerprint: dav.fingerprint }));
    expect(fs.readdirSync(dav.root)).toEqual([]);
    saveTarget('webdav', input({ fingerprint: dav.fingerprint }));
    fakeBackup('2026-12-20');
    await offsiteTick();
    expect((await offsiteState()).webdav.error).toBeNull();
    const [name] = copies(dav.root);
    expect(await read(path.join(dav.root, name), 'SELECT day FROM note')).toBe('2026-12-20');
    expect(copies(dav.root)).toHaveLength(1);
  });

  it('rejects http and addresses with credentials', () => {
    for (const url of ['http://nas/dav', 'https://a:b@nas/dav', 'nas/dav']) {
      expect(() => saveTarget('webdav', input({ config: { url, username: 'x' } }))).toThrow();
    }
  });

  it('reports a wrong password and an unreachable server', async () => {
    await expect(testTarget('webdav', input({ password: 'falsch', fingerprint: dav.fingerprint }))).rejects.toThrow(/abgelehnt/);
    await expect(testTarget('webdav', input({ config: { url: 'https://127.0.0.1:1/dav', username: 'x' } }))).rejects.toThrow(/nicht erreichbar/);
  });

  it('serves one target even if the other one fails', async () => {
    saveSmb();
    saveTarget('webdav', input({ fingerprint: dav.fingerprint }));
    process.env.FAKE_SMB_FAIL = 'NT_STATUS_IO_TIMEOUT';
    fakeBackup('2026-12-20');
    await copyOffsite();
    const state = await offsiteState();
    expect(state.smb.error).toBeTruthy();
    expect(state.webdav.error).toBeNull();
    expect(copies(dav.root)).toHaveLength(1);
  });
});
