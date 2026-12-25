// Backups contain the attachment files; a restore brings them back and leaves
// everything unchanged when the backup is unusable or a step fails.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const fail = vi.hoisted(() => ({ reopen: false, aside: false }));
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  return {
    ...original,
    copyFileSync: (from: string, to: string) => {
      if (fail.aside && to.endsWith('.before-restore')) {
        fail.aside = false;
        original.writeFileSync(to, 'half a copy');
        throw new Error('disk full');
      }
      original.copyFileSync(from, to);
    }
  };
});
vi.mock('../database.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../database.js')>();
  return {
    ...original,
    getDb: () => original.getDb(),
    reopenDatabase: () => {
      const handle = original.reopenDatabase();
      if (fail.reopen) {
        fail.reopen = false;
        throw new Error('forced failure after the swap');
      }
      return handle;
    }
  };
});

const { createTestDb, closeTestDb, testDbPath, testUploadDir, testBackupDir } = await import('./helpers.js');
const { getDb, initDatabase } = await import('../database.js');
const { app } = await import('../app.js');
const { readAttachment } = await import('../attachment-files.js');
const { JWT_SECRET } = await import('../auth.js');
const { runAutoBackup } = await import('../backup.js');
const { setSetting } = await import('../settings.js');
const { decryptFile } = await import('../backup-crypto.js');
const { openDatabase } = await import('../db-file.js');
const { registerDevice, removeDevice, revokeDevice } = await import('../sync/devices.js');

const PASSPHRASE = 'eine lange passphrase';
let admin: Record<string, string>;
const work = path.join(path.dirname(testDbPath), 'work');

const addLicense = async (description: string) =>
  (await request(app).post('/api/licenses').set(admin).send({ description, status: 'active' }).expect(201)).body.id as number;
const attach = async (license: number, content: Buffer, name = 'a.pdf') =>
  (await request(app).post(`/api/licenses/${license}/attachments`).set(admin).attach('file', content, name).expect(201)).body.id as number;
const download = async (id: number) => {
  const res = await request(app).get(`/api/attachments/${id}/file`).set(admin).buffer(true).parse((r, cb) => {
    const parts: Buffer[] = [];
    r.on('data', (c: Buffer) => parts.push(c));
    r.on('end', () => cb(null, Buffer.concat(parts)));
  });
  return res.status === 200 ? (res.body as Buffer).toString() : res.status;
};
/** Downloads a backup and turns it into a plain .db file, as servers before 1.9.0 wrote them. */
const backup = async (name: string) => {
  const res = await request(app).post('/api/backup').set(admin).send({ passphrase: PASSPHRASE }).buffer(true).parse((r, cb) => {
    const parts: Buffer[] = [];
    r.on('data', (c: Buffer) => parts.push(c));
    r.on('end', () => cb(null, Buffer.concat(parts)));
  }).expect(200);
  const file = path.join(work, name);
  fs.writeFileSync(`${file}.lvbackup`, res.body as Buffer);
  const key = await decryptFile(`${file}.lvbackup`, file, PASSPHRASE);
  const db = openDatabase(file, { key });
  db.pragma("rekey = ''");
  db.close();
  return { file, missing: res.headers['x-backup-missing-files'] };
};
const restore = (file: string) => request(app).post('/api/restore').set(admin).attach('file', file);
const pathOf = (id: number) => getDb().prepare('SELECT file_path FROM attachments WHERE id = ?').pluck().get(id) as string;
/** Content of the upload directory and all rows a restore could change. */
const state = () => ({
  files: fs.readdirSync(testUploadDir).sort().map(f => [f, crypto.createHash('md5').update(fs.readFileSync(path.join(testUploadDir, f))).digest('hex')]),
  licenses: getDb().prepare('SELECT * FROM licenses ORDER BY id').all(),
  attachments: getDb().prepare('SELECT * FROM attachments ORDER BY id').all()
});
const dataDir = () => fs.readdirSync(path.dirname(testDbPath)).filter(f => !/^test\.db(-wal|-shm)?$/.test(f)).sort();

beforeAll(() => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const id = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").pluck().get() as number;
  admin = { Authorization: `Bearer ${jwt.sign({ userId: id, username: 'admin' }, JWT_SECRET)}` };
});
beforeEach(() => fs.rmSync(testBackupDir, { recursive: true, force: true }));
afterAll(() => closeTestDb());

describe('backup and restore with attachments', () => {
  it('brings back deleted and changed files and removes newer ones', async () => {
    const license = await addLicense('Rundlauf');
    const deleted = await attach(license, Buffer.from('eins'));
    const changed = await attach(license, Buffer.from('zwei'), 'b.txt');
    const { file, missing } = await backup('round.db');
    expect(missing).toBe('0');

    await request(app).delete(`/api/attachments/${deleted}`).set(admin).expect(200);
    fs.writeFileSync(path.join(testUploadDir, pathOf(changed)), 'verändert');
    const newer = await attach(license, Buffer.from('neu'));
    const newerFile = pathOf(newer);

    const res = await restore(file).expect(200);
    expect(res.body).toMatchObject({ includesAttachments: true, attachments: 2 });
    expect(await download(deleted)).toBe('eins');
    expect(await download(changed)).toBe('zwei');
    expect(await download(newer)).toBe(404);
    expect(fs.existsSync(path.join(testUploadDir, newerFile))).toBe(false);
    expect(fs.readdirSync(testUploadDir)).toHaveLength(2);
    expect(getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'livault_backup_files'").get()).toBeUndefined();
    expect(dataDir()).toEqual(['backups', 'secrets', 'uploads', 'work']);

    // The replaced state can be restored as well.
    await restore(path.join(testBackupDir, res.body.previousState)).expect(200);
    expect(await download(newer)).toBe('neu');
    expect(await download(changed)).toBe('verändert');
  });

  it('packs only referenced files and reports missing ones', async () => {
    const license = await addLicense('Lücke');
    const id = await attach(license, Buffer.from('weg'));
    fs.rmSync(path.join(testUploadDir, pathOf(id)));
    fs.writeFileSync(path.join(testUploadDir, 'import.csv'), 'geheim');
    const { file, missing } = await backup('missing.db');
    expect(missing).toBe('1');
    const db = new Database(file, { readonly: true });
    const names = db.prepare('SELECT file_path FROM livault_backup_files').pluck().all();
    db.close();
    expect(names).not.toContain('import.csv');
    expect(names).not.toContain(pathOf(id));
    fs.rmSync(path.join(testUploadDir, 'import.csv'));
    await request(app).delete(`/api/attachments/${id}`).set(admin).expect(200);
  });

  it('a backup without files (before 1.3.9) leaves the uploads alone', async () => {
    const license = await addLicense('Altbestand');
    const id = await attach(license, Buffer.from('alt'));
    const { file } = await backup('old.db');
    const db = new Database(file);
    db.exec('DROP TABLE livault_backup_files');
    db.close();
    const before = state();
    await addLicense('danach');
    expect((await restore(file).expect(200)).body).toMatchObject({ includesAttachments: false, attachments: 0 });
    expect(state()).toEqual(before);
    expect(await download(id)).toBe('alt');
  });

  it('migrates a backup with an old schema right away', async () => {
    const license = await addLicense('Altes Schema');
    const id = await attach(license, Buffer.from('uralt'));
    const { file } = await backup('ancient.db');
    const db = new Database(file);
    db.exec('DROP TABLE livault_backup_files; DELETE FROM sync_changelog');
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attachments' AND sql IS NOT NULL").pluck().all() as string[];
    indexes.forEach(name => db.exec(`DROP INDEX "${name}"`));
    for (const column of ['is_deleted', 'sha256', 'uuid', 'updated_at']) db.exec(`ALTER TABLE attachments DROP COLUMN ${column}`);
    db.close();

    await restore(file).expect(200);
    expect(await download(id)).toBe('uralt');
    expect(getDb().prepare('SELECT sha256 FROM attachments WHERE id = ?').pluck().get(id)).toBe(crypto.createHash('sha256').update('uralt').digest('hex'));
    expect(getDb().prepare("SELECT COUNT(*) FROM sync_changelog WHERE entity_type = 'license'").pluck().get()).toBeGreaterThan(0);
    expect(runAutoBackup().missing).toBe(0);
    await restore(file).expect(200);
  });

  it('handles empty files', async () => {
    const id = await attach(await addLicense('Leer'), Buffer.alloc(0), 'leer.txt');
    const { file } = await backup('empty.db');
    await restore(file).expect(200);
    expect(readAttachment(pathOf(id))?.length).toBe(0);
    expect(await download(id)).toBe('');
  });

  it('restores backups larger than the attachment limit', async () => {
    const license = await addLicense('Groß');
    const ids = [await attach(license, crypto.randomBytes(30 * 1024 * 1024)), await attach(license, crypto.randomBytes(30 * 1024 * 1024))];
    const { file } = await backup('large.db');
    expect(fs.statSync(file).size).toBeGreaterThan(50 * 1024 * 1024);
    await restore(file).expect(200);
    for (const id of ids) {
      expect(readAttachment(pathOf(id))?.length).toBe(30 * 1024 * 1024);
      await request(app).delete(`/api/attachments/${id}`).set(admin).expect(200);
    }
  }, 60000);
});

describe('unusable backups and failures change nothing', () => {
  it('rejects garbage, foreign databases and damaged attachments', async () => {
    const garbage = path.join(work, 'garbage.db');
    fs.writeFileSync(garbage, 'keine Datenbank');
    const foreign = path.join(work, 'foreign.db');
    const f = new Database(foreign);
    f.exec('CREATE TABLE x (id INTEGER)');
    f.close();
    const { file: damaged } = await backup('damaged.db');
    const d = new Database(damaged);
    expect(d.prepare("UPDATE livault_backup_files SET content = x'00' WHERE rowid = (SELECT MAX(rowid) FROM livault_backup_files)").run().changes).toBe(1);
    d.close();

    const before = state();
    for (const file of [garbage, foreign, damaged]) {
      await restore(file).expect(400);
      expect(state()).toEqual(before);
      expect(dataDir().filter(n => n !== 'backups')).toEqual(['secrets', 'uploads', 'work']);
    }
  });

  it('stored paths never reach files outside the upload directory', async () => {
    const outside = path.join(path.dirname(testDbPath), 'outside.txt');
    for (const [stored, viaLicense] of [['../outside.txt', false], ['../outside.txt', true], ['', false], ['', true]] as const) {
      fs.writeFileSync(outside, 'fremd');
      const license = await addLicense('Pfad');
      const id = await attach(license, Buffer.from('x'));
      fs.rmSync(path.join(testUploadDir, pathOf(id)));
      getDb().prepare('UPDATE attachments SET file_path = ? WHERE id = ?').run(stored, id);
      const { file } = await backup('escape.db');
      await restore(file).expect(200);
      if (viaLicense) {
        await request(app).delete(`/api/licenses/${license}`).set(admin).expect(200);
        await request(app).delete(`/api/licenses/${license}`).set(admin).expect(200);
      } else {
        await request(app).delete(`/api/attachments/${id}`).set(admin).expect(200);
      }
      expect(fs.readFileSync(outside, 'utf8')).toBe('fremd');
    }
    fs.rmSync(outside);
  });

  it('never brings the default admin account back', async () => {
    const { file } = await backup('renamed.db');
    const db = new Database(file);
    db.prepare("UPDATE users SET username = 'chef' WHERE username = 'admin'").run();
    db.close();
    const { file: original } = await backup('original.db');
    await restore(file).expect(200);
    initDatabase(); // a service restart
    expect(getDb().prepare('SELECT username FROM users').pluck().all()).toEqual(['chef']);
    await restore(original).expect(200);

    // Without any administrator nobody could use the restored server.
    const none = new Database(file);
    none.prepare('DELETE FROM users').run();
    none.close();
    await restore(file).expect(400);
    expect(getDb().prepare('SELECT username FROM users').pluck().all()).toEqual(['admin']);
  });

  it('keeps removed devices out, but lets the devices of a restored user back in', async () => {
    const pull = (token: string) => request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({});
    const user = (await request(app).post('/api/users').set(admin)
      .send({ username: 'geraete', email: 'g@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
    const stolen = registerDevice('admin', 'admin123', undefined, 'gestohlen', 'android');
    const own = registerDevice('geraete', 'pw', undefined, 'laptop', 'linux');
    const signedOff = registerDevice('admin', 'admin123', undefined, 'abgemeldet', 'linux');
    const ownSignedOff = registerDevice('geraete', 'pw', undefined, 'altes-handy', 'android');
    const { file } = await backup('devices.db');
    revokeDevice(user, ownSignedOff.deviceId);
    // Account and device are newer than the backup.
    const later = (await request(app).post('/api/users').set(admin)
      .send({ username: 'spaeter', email: 's@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
    const orphan = registerDevice('spaeter', 'pw', undefined, 'verwaist', 'linux');
    await request(app).delete(`/api/users/${later}`).set(admin).expect(200);
    revokeDevice(signedOff.userId, signedOff.deviceId);
    removeDevice(stolen.deviceId);
    await request(app).delete(`/api/users/${user}`).set(admin).expect(200);
    expect((await pull(own.token)).status).toBe(410);

    fail.reopen = true;
    await restore(file).expect(500);
    expect((await pull(stolen.token)).status).toBe(410);

    await restore(file).expect(200);
    expect((await pull(stolen.token)).status).toBe(410);
    expect((await pull(own.token)).status).toBe(200);
    expect((await pull(signedOff.token)).status).toBe(403);
    // Signed off before the account was deleted, so it does not come back with it.
    expect((await pull(ownSignedOff.token)).status).toBe(410);
    expect((await pull(orphan.token)).status).toBe(410);
  });

  it('devices ahead of the restored changelog still learn about revoked access', async () => {
    const user = (await request(app).post('/api/users').set(admin)
      .send({ username: 'voraus', email: 'v@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
    const license = await addLicense('Geteilt');
    const share = (await request(app).post(`/api/licenses/${license}/shares`).set(admin).send({ user_id: user }).expect(201)).body.id as number;
    const { token } = registerDevice('voraus', 'pw', undefined, 'laptop', 'linux');
    const { file } = await backup('cursor.db');
    for (let i = 0; i < 5; i++) {
      await request(app).put(`/api/licenses/${license}`).set(admin).send({ description: `Geteilt ${i}`, status: 'active' }).expect(200);
    }
    const pull = async (cursor: number) =>
      (await request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({ cursor }).expect(200)).body;
    const ahead = await pull(0);

    await restore(file).expect(200);
    await request(app).delete(`/api/licenses/${license}/shares/${share}`).set(admin).expect(200);
    expect((await pull(ahead.next_cursor)).changes).toMatchObject([{ entity_type: 'license', deleted: 1, revoked: 1 }]);
  });

  it('a made-up device cursor does not move the changelog', async () => {
    const { token } = registerDevice('admin', 'admin123', undefined, 'boese', 'linux');
    const seq = () => getDb().prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog'").pluck().get() as number;
    const { file } = await backup('seq.db');
    await request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({ cursor: Number.MAX_SAFE_INTEGER });
    const before = seq();
    await restore(file).expect(200);
    expect(seq()).toBeLessThan(before + 1000);
    await addLicense('geht noch');
  });

  it('access that ends through the restore is taken from the devices', async () => {
    const user = (await request(app).post('/api/users').set(admin)
      .send({ username: 'spaetfreigabe', email: 'sf@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
    const license = await addLicense('Erst spaeter geteilt');
    const { token } = registerDevice('spaetfreigabe', 'pw', undefined, 'laptop', 'linux');
    const { file } = await backup('access.db');
    await request(app).post(`/api/licenses/${license}/shares`).set(admin).send({ user_id: user }).expect(201);
    const pull = async (cursor: number) =>
      (await request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({ cursor }).expect(200)).body;
    const seen = await pull(0);
    expect(seen.changes.some((c: { entity_id?: number; payload?: { id: number } }) => c.payload?.id === license)).toBe(true);
    await restore(file).expect(200);
    expect((await pull(seen.next_cursor)).changes).toMatchObject([{ entity_type: 'license', deleted: 1, revoked: 1 }]);
  });

  it('a revocation the device has not fetched yet survives the restore', async () => {
    const user = (await request(app).post('/api/users').set(admin)
      .send({ username: 'offline', email: 'off@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
    const license = await addLicense('Kurz geteilt');
    const { token } = registerDevice('offline', 'pw', undefined, 'laptop', 'linux');
    const { file } = await backup('pending.db');
    const share = (await request(app).post(`/api/licenses/${license}/shares`).set(admin).send({ user_id: user }).expect(201)).body.id as number;
    const pull = async (cursor: number) =>
      (await request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({ cursor }).expect(200)).body;
    const seen = await pull(0);
    await request(app).delete(`/api/licenses/${license}/shares/${share}`).set(admin).expect(200);
    await restore(file).expect(200);
    expect((await pull(seen.next_cursor)).changes).toMatchObject([{ entity_type: 'license', deleted: 1, revoked: 1 }]);
  });

  it('keeps the live database when the safety copy fails', async () => {
    const { file } = await backup('copyfail.db');
    await addLicense('bleibt erhalten');
    const before = state();
    fail.aside = true;
    await restore(file).expect(500);
    expect(fail.aside).toBe(false);
    expect(state()).toEqual(before);
    expect(dataDir()).toEqual(['backups', 'secrets', 'uploads', 'work']);
    await addLicense('danach nutzbar');
  });

  it('rolls back when opening the new database fails', async () => {
    const { file } = await backup('rollback.db');
    await addLicense('nach dem Backup');
    const before = state();
    fail.reopen = true;
    await restore(file).expect(500);
    expect(fail.reopen).toBe(false);
    expect(state()).toEqual(before);
    expect(dataDir()).toEqual(['backups', 'secrets', 'uploads', 'work']);
    await addLicense('weiter nutzbar');
  });
});

describe('auto-backup', () => {
  it('saves the retention and keeps values that are not sent', async () => {
    const url = '/api/backup/auto';
    await request(app).post(url).set(admin).send({ enabled: false, keep: 0, keepDays: 5, keepWeeks: 0, keepMonths: 'x' }).expect(200);
    expect((await request(app).get(url).set(admin)).body).toMatchObject({ keep: 1, keepDays: 5, keepWeeks: 0, keepMonths: 3 });
    await request(app).post(url).set(admin).send({ enabled: false }).expect(200);
    expect((await request(app).get(url).set(admin)).body).toMatchObject({ keep: 1, keepDays: 5, keepWeeks: 0, keepMonths: 3 });
  });

  it('keeps the configured number and leaves pre-restore backups alone', async () => {
    fs.mkdirSync(testBackupDir, { recursive: true });
    fs.writeFileSync(path.join(testBackupDir, 'pre-restore-2020.db'), 'x');
    setSetting('auto_backup_keep', '2');
    for (const k of ['days', 'weeks', 'months']) setSetting(`auto_backup_keep_${k}`, '0');
    for (let i = 0; i < 4; i++) {
      runAutoBackup();
      await new Promise(r => setTimeout(r, 5));
    }
    const files = fs.readdirSync(testBackupDir);
    expect(files.filter(f => f.startsWith('auto-backup-'))).toHaveLength(2);
    expect(files).toContain('pre-restore-2020.db');
  });

  it('a failed run leaves no partial file and removes no older backup', () => {
    runAutoBackup();
    const before = fs.readdirSync(testBackupDir);
    const row = getDb().prepare("SELECT file_path FROM attachments WHERE file_path != '' LIMIT 1").pluck().get() as string;
    const file = path.join(testUploadDir, row);
    fs.renameSync(file, `${file}.bak`);
    fs.mkdirSync(file); // reading a directory throws
    try {
      expect(() => runAutoBackup()).toThrow();
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(`${file}.bak`, file);
    }
    expect(fs.readdirSync(testBackupDir)).toEqual(before);
  });
});
