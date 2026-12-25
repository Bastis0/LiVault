// Attachment files are encrypted on the disk; users and apps see no difference.
import { closeTestDb, createTestDb, testSecretsDir, testUploadDir } from './helpers.js';
import * as fs from 'fs';
import * as path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ failRename: '', plainDatabase: false }));
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  return {
    ...original,
    renameSync: (from: string, to: string) => {
      if (state.failRename && to.endsWith(state.failRename)) throw new Error('disk full');
      original.renameSync(from, to);
    }
  };
});
vi.mock('../database.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../database.js')>();
  return { ...original, isDatabaseEncrypted: () => !state.plainDatabase && original.isDatabaseEncrypted() };
});

const { app } = await import('../app.js');
const { JWT_SECRET } = await import('../auth.js');
const { countPlainAttachments, encryptStoredAttachments, readAttachment, sha256Of } = await import('../attachment-files.js');
const { runAutoBackup } = await import('../backup.js');
const { getDb } = await import('../database.js');
const { applyMissingAttachmentHashes } = await import('../sync/attachment-hash.js');

const MARK = 'KLARTEXT-RECHNUNG-4711';
const keyFile = path.join(testSecretsDir, 'database.key');
let admin: Record<string, string>;
let license: number;

const upload = (content = MARK, name = 'a.txt') =>
  request(app).post(`/api/licenses/${license}/attachments`).set(admin).attach('file', Buffer.from(content), name);
const add = async (content?: string, name?: string) => (await upload(content, name).expect(201)).body.id as number;
const download = (id: number) => request(app).get(`/api/attachments/${id}/file`).set(admin);
const nameOf = (id: number) => getDb().prepare('SELECT file_path FROM attachments WHERE id = ?').pluck().get(id) as string;
const fileOf = (id: number) => path.join(testUploadDir, nameOf(id));
const files = () => fs.readdirSync(testUploadDir).sort();
const readable = () => files().filter(name => fs.readFileSync(path.join(testUploadDir, name)).includes(MARK));
/** As servers before 1.10.0 left it. */
const makePlain = (id: number, content = MARK) => fs.writeFileSync(fileOf(id), content);

beforeAll(async () => {
  createTestDb();
  const id = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").pluck().get() as number;
  admin = { Authorization: `Bearer ${jwt.sign({ userId: id, username: 'admin' }, JWT_SECRET)}` };
  license = (await request(app).post('/api/licenses').set(admin).send({ description: 'A', status: 'active' }).expect(201)).body.id;
});
beforeEach(() => {
  Object.assign(state, { failRename: '', plainDatabase: false });
  getDb().prepare('DELETE FROM attachments').run();
  fs.rmSync(testUploadDir, { recursive: true, force: true });
  fs.mkdirSync(testUploadDir, { recursive: true });
});
afterAll(() => closeTestDb());

it('stores an upload unreadable and returns the original', async () => {
  const [id, twin] = [await add(), await add()];
  expect(readable()).toEqual([]);
  expect(fs.readFileSync(fileOf(id)).equals(fs.readFileSync(fileOf(twin)))).toBe(false);
  expect(fs.statSync(fileOf(id)).mode & 0o007).toBe(0);
  expect(getDb().prepare('SELECT file_size, sha256 FROM attachments WHERE id = ?').get(id))
    .toEqual({ file_size: MARK.length, sha256: sha256Of(Buffer.from(MARK)) });
  expect((await download(id).expect(200)).text).toBe(MARK);
});

it('an HTML file is always a download, with its stored type and name', async () => {
  const res = await download(await add('<script>alert(1)</script>', 'seite.html')).expect(200);
  expect(res.headers['content-disposition']).toBe('attachment; filename="seite.html"');
  expect(res.headers['content-type']).toMatch(/^text\/html/);
  expect(res.headers['cache-control']).toBe('private, no-store');
});

it('a changed, cut or foreign file is an error, not "not found" and never wrong content', async () => {
  const id = await add();
  const good = fs.readFileSync(fileOf(id));
  const flipped = Buffer.from(good);
  flipped[25] ^= 1;
  for (const bad of [flipped, good.subarray(0, good.length - 1), good.subarray(0, 10)]) {
    fs.writeFileSync(fileOf(id), bad);
    await download(id).expect(500);
  }
  fs.writeFileSync(fileOf(id), good);
  // Two files swapped in the directory.
  const other = await add('ein anderer Anhang');
  fs.copyFileSync(fileOf(other), fileOf(id));
  await download(id).expect(500);
  fs.writeFileSync(fileOf(id), good);
  const key = fs.readFileSync(keyFile);
  fs.writeFileSync(keyFile, `${'ab'.repeat(32)}\n`);
  try {
    await download(id).expect(500);
  } finally {
    fs.writeFileSync(keyFile, key);
  }
  await download(id).expect(200);
  fs.rmSync(fileOf(id));
  await download(id).expect(404);
});

it('a missing key is never replaced, and a failed upload leaves nothing behind', async () => {
  const key = fs.readFileSync(keyFile);
  fs.rmSync(keyFile);
  try {
    await upload().expect(500);
    expect(fs.existsSync(keyFile)).toBe(false);
  } finally {
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
  }
  getDb().exec("CREATE TRIGGER reject BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT, 'no'); END");
  try {
    await upload().expect(500);
  } finally {
    getDb().exec('DROP TRIGGER reject');
  }
  expect(files()).toEqual([]);
  expect(getDb().prepare('SELECT COUNT(*) FROM attachments').pluck().get()).toBe(0);
});

it('encrypts files from older versions, deleted ones included, and nothing else', async () => {
  const [a, deleted, missing, done] = [await add(), await add(), await add(), await add()];
  makePlain(a);
  makePlain(deleted, '');
  getDb().prepare('UPDATE attachments SET is_deleted = 1 WHERE id = ?').run(deleted);
  fs.rmSync(fileOf(missing));
  const before = fs.readFileSync(fileOf(done));
  fs.writeFileSync(path.join(testUploadDir, 'fremd.txt'), MARK);
  expect((await request(app).get('/api/backup/auto').set(admin)).body.plainAttachments).toBe(2);
  // Readable files stay usable until then.
  expect((await download(a).expect(200)).text).toBe(MARK);

  expect(encryptStoredAttachments()).toEqual({ encrypted: 2, failed: 0 });
  expect(readable()).toEqual(['fremd.txt']);
  expect(fs.readFileSync(fileOf(done)).equals(before)).toBe(true);
  expect(readAttachment(nameOf(a))?.toString()).toBe(MARK);
  expect(readAttachment(nameOf(deleted))?.length).toBe(0);
  expect(countPlainAttachments()).toBe(0);
  expect(encryptStoredAttachments()).toEqual({ encrypted: 0, failed: 0 });
});

it('a failure keeps the original file and the others go on', async () => {
  const [bad, good] = [await add(), await add()];
  makePlain(bad);
  makePlain(good);
  state.failRename = nameOf(bad);
  fs.writeFileSync(`${fileOf(bad)}.partial`, 'left over from an interrupted run');
  expect(encryptStoredAttachments()).toEqual({ encrypted: 1, failed: 1 });
  expect(readable()).toEqual([nameOf(bad)]);
  expect(files()).toHaveLength(2);
  expect(countPlainAttachments()).toBe(1);
  state.failRename = '';
  expect(encryptStoredAttachments()).toEqual({ encrypted: 1, failed: 0 });
  expect(readable()).toEqual([]);
});

it('without an encrypted database the files stay readable, too', async () => {
  state.plainDatabase = true;
  const id = await add();
  expect(readable()).toEqual([nameOf(id)]);
  expect((await download(id).expect(200)).text).toBe(MARK);
  expect(encryptStoredAttachments()).toEqual({ encrypted: 0, failed: 0 });
});

it('the hash for the apps and the backup use the original content', async () => {
  const [id, damaged] = [await add(), await add()];
  getDb().prepare('UPDATE attachments SET sha256 = NULL WHERE id = ?').run(id);
  expect(applyMissingAttachmentHashes()).toBe(1);
  expect(getDb().prepare('SELECT sha256 FROM attachments WHERE id = ?').pluck().get(id)).toBe(sha256Of(Buffer.from(MARK)));

  fs.writeFileSync(fileOf(damaged), fs.readFileSync(fileOf(damaged)).subarray(0, 40));
  expect(runAutoBackup()).toEqual({ attachments: 1, missing: 1 });
});

it('content that looks encrypted is kept and never stops a backup', async () => {
  const tricky = `LVFILE\x01${MARK}`;
  const id = await add(tricky);
  expect((await download(id).expect(200)).text).toBe(tricky);
  makePlain(id, tricky);
  expect((await download(id).expect(200)).text).toBe(tricky);
  expect(runAutoBackup()).toEqual({ attachments: 1, missing: 0 });

  state.plainDatabase = true;
  const key = fs.readFileSync(keyFile);
  const unencrypted = await add(tricky);
  fs.rmSync(keyFile);
  try {
    expect((await download(unencrypted).expect(200)).text).toBe(tricky);
  } finally {
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
  }
});

it('an unreadable file does not keep the others from being encrypted', async () => {
  const [locked, other] = [await add(), await add()];
  makePlain(locked);
  makePlain(other);
  fs.chmodSync(fileOf(locked), 0o000);
  try {
    expect(encryptStoredAttachments()).toEqual({ encrypted: 1, failed: 1 });
    expect((await request(app).get('/api/backup/auto').set(admin).expect(200)).body.plainAttachments).toBe(1);
  } finally {
    fs.chmodSync(fileOf(locked), 0o600);
  }
  expect((await download(other).expect(200)).text).toBe(MARK);
  expect((await download(locked).expect(200)).text).toBe(MARK);
});

it('a restore without the key changes nothing and creates no other key', async () => {
  const passphrase = 'eine lange passphrase';
  const id = await add();
  const backup = await request(app).post('/api/backup').set(admin).send({ passphrase }).buffer(true).parse((r, cb) => {
    const parts: Buffer[] = [];
    r.on('data', (c: Buffer) => parts.push(c));
    r.on('end', () => cb(null, Buffer.concat(parts)));
  }).expect(200);
  const before = files();
  const key = fs.readFileSync(keyFile);
  fs.rmSync(keyFile);
  try {
    const res = await request(app).post('/api/restore').set(admin).field('passphrase', passphrase).attach('file', backup.body as Buffer, 'x.lvbackup');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fs.existsSync(keyFile)).toBe(false);
  } finally {
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
  }
  expect(files()).toEqual(before);
  expect((await download(id).expect(200)).text).toBe(MARK);
});
