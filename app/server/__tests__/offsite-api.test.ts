import { createTestDb, closeTestDb, testBackupDir, testUploadDir } from './helpers.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWebdav } from './fixtures/webdav-server.js';

process.env.JWT_SECRET ||= 'test-secret';
const { app } = await import('../app.js');
const { getDb, isDatabaseEncrypted } = await import('../database.js');
const { initAutoBackupSettings, createBackup, exportBackup } = await import('../backup.js');
const { encryptFile } = await import('../backup-crypto.js');
const { openDatabase, isPlainDatabase } = await import('../db-file.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'livault-offsite-api-'));
const PASSPHRASE = 'eine lange passphrase';
const PASSWORD = 'geheim-nas';
let dav: Awaited<ReturnType<typeof startWebdav>>;
let admin: string;
let user: string;

const login = async (username: string) =>
  (await request(app).post('/api/auth/login').send({ username, password: 'test-kennwort' })).body.token as string;
const as = (token: string, method: 'get' | 'put' | 'post', url: string) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
const target = (extra = {}) => ({ enabled: true, config: { url: dav.url, username: 'sicherung' }, password: PASSWORD, ...extra });

beforeAll(async () => {
  createTestDb();
  initAutoBackupSettings();
  fs.mkdirSync(testUploadDir, { recursive: true });
  dav = await startWebdav(dir, { username: 'sicherung', password: PASSWORD });
  const hash = bcrypt.hashSync('test-kennwort', 4);
  const add = getDb().prepare('INSERT INTO users (username, email, password_hash, is_active, is_admin) VALUES (?, ?, ?, 1, ?)');
  add.run('chef', 'chef@test', hash, 1);
  add.run('gast', 'gast@test', hash, 0);
  admin = await login('chef');
  user = await login('gast');
});
afterAll(async () => {
  await dav.close();
  fs.rmSync(dir, { recursive: true, force: true });
  closeTestDb();
});

describe('offsite API', () => {
  it.each([
    ['get', '/api/backup/offsite'], ['put', '/api/backup/offsite/passphrase'], ['put', '/api/backup/offsite/smb'],
    ['post', '/api/backup/offsite/webdav/test'], ['post', '/api/backup/offsite/run'],
  ] as const)('%s %s needs the backup permission', async (method, url) => {
    expect((await request(app)[method](url)).status).toBe(401);
    expect((await as(user, method, url)).status).toBe(403);
  });

  it('explains what is missing', async () => {
    const res = await as(admin, 'put', '/api/backup/offsite/webdav').send(target());
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Passphrase/);
    expect((await as(admin, 'put', '/api/backup/offsite/passphrase').send({ passphrase: 'kurz' })).status).toBe(400);
    expect((await as(admin, 'put', '/api/backup/offsite/ftp').send(target())).status).toBe(404);
  });

  it('is set up, tested and copied without revealing secrets', async () => {
    expect((await as(admin, 'put', '/api/backup/offsite/passphrase').send({ passphrase: PASSPHRASE })).status).toBe(200);
    const unknown = await as(admin, 'post', '/api/backup/offsite/webdav/test').send(target());
    expect(unknown.status).toBe(409);
    expect(unknown.body.fingerprint).toBe(dav.fingerprint);
    const trusted = target({ fingerprint: dav.fingerprint });
    expect((await as(admin, 'post', '/api/backup/offsite/webdav/test').send(trusted)).status).toBe(200);
    expect((await as(admin, 'put', '/api/backup/offsite/webdav').send(trusted)).status).toBe(200);

    expect((await as(admin, 'post', '/api/backup/auto/run')).status).toBe(200);
    expect((await as(admin, 'post', '/api/backup/offsite/run')).status).toBe(202);
    let state;
    do {
      await new Promise(resolve => setTimeout(resolve, 50));
      state = await as(admin, 'get', '/api/backup/offsite');
    } while (state.body.running);
    expect(state.body.webdav).toMatchObject({ enabled: true, passwordSet: true, error: null, copiedAt: expect.any(String) });
    expect(state.text).not.toContain(PASSWORD);
    expect(state.text).not.toContain(PASSPHRASE);
    expect(fs.readdirSync(dav.root)).toHaveLength(1);

    const audit = JSON.stringify(getDb().prepare('SELECT * FROM audit_log').all());
    expect(audit).toContain('backup.offsite.copy');
    expect(audit).not.toContain(PASSWORD);
    expect(audit).not.toContain(PASSPHRASE);
  });
});

describe('restoring an encrypted backup', () => {
  const uploads = () => fs.readdirSync(testUploadDir);
  const restore = (file: string, passphrase?: string) => {
    const req = as(admin, 'post', '/api/restore').attach('file', file);
    return passphrase === undefined ? req : req.field('passphrase', passphrase);
  };
  const count = () => getDb().prepare("SELECT COUNT(*) FROM licenses WHERE description = 'Testlizenz'").pluck().get();
  let file: string;

  beforeAll(async () => {
    getDb().prepare("INSERT INTO licenses (description, license_key) VALUES ('Testlizenz', 'AAAA-BBBB')").run();
    createBackup(path.join(dir, 'plain.db'));
    file = path.join(dir, 'kopie.lvbackup');
    await exportBackup(path.join(dir, 'plain.db'), file, PASSPHRASE);
    getDb().prepare('DELETE FROM licenses').run();
  });

  it('changes nothing with a wrong or missing passphrase', async () => {
    for (const passphrase of [undefined, '', 'falsche passphrase']) {
      const res = await restore(file, passphrase);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Passphrase/);
    }
    expect(count()).toBe(0);
    expect(uploads()).toEqual([]);
    expect(fs.readdirSync(testBackupDir).filter(n => n.startsWith('pre-restore'))).toEqual([]);
  });

  it('brings the data back with the right passphrase', async () => {
    const res = await restore(file, PASSPHRASE);
    expect(res.status).toBe(200);
    expect(count()).toBe(1);
    expect(uploads()).toEqual([]);
  });

  it('accepts a copy of a server before 1.9.0 with a readable database in it', async () => {
    const db = openDatabase(path.join(dir, 'plain.db'));
    db.pragma("rekey = ''");
    db.close();
    expect(isPlainDatabase(path.join(dir, 'plain.db'))).toBe(true);
    const old = path.join(dir, 'alt.lvbackup');
    await encryptFile(path.join(dir, 'plain.db'), old, PASSPHRASE);
    getDb().prepare('DELETE FROM licenses').run();
    expect((await restore(old, PASSPHRASE)).status).toBe(200);
    expect(count()).toBe(1);
    expect(isDatabaseEncrypted()).toBe(true);
  });
});
