// What a device receives when entries are shared and files are uploaded in the
// web app: attachments need a SHA-256 (clients refuse a download without one)
// and newly shared entries must reach devices whose cursor is already past them.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { registerDevice } from '../sync/devices.js';
import { applyMissingAttachmentHashes } from '../sync/attachment-hash.js';

const { app } = await import('../app.js');

interface Change {
  entity_type: string; entity_id: number; entity_uuid: string; revision: number;
  payload?: { sha256?: string | null };
}

const bytes = Buffer.from('# Notiz\n');
const hash = crypto.createHash('sha256').update(bytes).digest('hex');
let admin: { Authorization: string };
let ediId: number;
let device: { Authorization: string };

const addLicense = async (description: string) =>
  (await request(app).post('/api/licenses').set(admin).send({ description, status: 'active' }).expect(201)).body.id as number;
const attach = async (id: number) =>
  (await request(app).post(`/api/licenses/${id}/attachments`).set(admin)
    .attach('file', bytes, 'notiz.md').expect(201)).body.id as number;
const pull = async (cursor: number) => {
  const res = await request(app).post('/api/sync/pull').set(device).send({ cursor, limit: 200 }).expect(200);
  return res.body as { changes: Change[]; next_cursor: number };
};
const end = async () => (await pull(0)).next_cursor;
const kinds = (changes: Change[]) => changes.map(c => `${c.entity_type}:${c.entity_id}`).sort();

beforeAll(async () => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  const row = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
  admin = { Authorization: `Bearer ${jwt.sign({ userId: row.id, username: 'admin', isAdmin: 1 }, JWT_SECRET)}` };
  ediId = (await request(app).post('/api/users').set(admin)
    .send({ username: 'edi', email: 'e@t', password: 'pw', isActive: 1, isAdmin: 0 })).body.id;
  device = { Authorization: `Bearer ${registerDevice('edi', 'pw', undefined, 'handy', 'android').token}` };
});
afterAll(() => closeTestDb());

describe('sharing reaches devices that already synced past the entry', () => {
  it('a share for a user delivers the private entry and its attachment', async () => {
    const id = await addLicense('Privat');
    const att = await attach(id);
    const cursor = await end();
    await request(app).post(`/api/licenses/${id}/shares`).set(admin).send({ user_id: ediId }).expect(201);
    expect(kinds((await pull(cursor)).changes)).toEqual([`attachment:${att}`, `license:${id}`]);
    // Adding the same share again changes nothing.
    const after = await end();
    await request(app).post(`/api/licenses/${id}/shares`).set(admin).send({ user_id: ediId }).expect(200);
    expect((await pull(after)).changes).toEqual([]);
  });

  it('visibility "group" delivers the attachment too', async () => {
    const id = await addLicense('Gruppe');
    const att = await attach(id);
    const cursor = await end();
    await request(app).put(`/api/licenses/${id}/visibility`).set(admin).send({ visibility: 'group' }).expect(200);
    expect(kinds((await pull(cursor)).changes)).toEqual([`attachment:${att}`, `license:${id}`]);
  });
});

describe('web uploads carry a SHA-256', () => {
  it('pull delivers the hash and the download matches it', async () => {
    const id = await addLicense('Hash');
    await request(app).put(`/api/licenses/${id}/visibility`).set(admin).send({ visibility: 'group' });
    const cursor = await end();
    await attach(id);
    const [change] = (await pull(cursor)).changes;
    expect(change.payload?.sha256).toBe(hash);
    const file = await request(app).get(`/api/sync/attachments/${change.entity_uuid}`).set(device)
      .buffer(true).parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (d: Buffer) => parts.push(d)).on('end', () => cb(null, Buffer.concat(parts)));
      }).expect(200);
    expect(crypto.createHash('sha256').update(file.body as Buffer).digest('hex')).toBe(hash);
  });

  it('existing uploads get their hash once and are delivered again', async () => {
    const id = await addLicense('Altbestand');
    await request(app).put(`/api/licenses/${id}/visibility`).set(admin).send({ visibility: 'group' });
    const att = await attach(id);
    const gone = await attach(id);
    const outside = await attach(id);
    const row = (n: number) => getDb().prepare('SELECT * FROM attachments WHERE id = ?').get(n) as
      { sha256: string | null; file_path: string; updated_at: string };
    getDb().prepare("UPDATE attachments SET sha256 = NULL, updated_at = '2026-01-01 00:00:00' WHERE id IN (?, ?, ?)").run(att, gone, outside);
    fs.rmSync(`${testUploadDir}/${row(gone).file_path}`);
    getDb().prepare("UPDATE attachments SET file_path = '../test.db' WHERE id = ?").run(outside);
    const cursor = await end();

    expect(applyMissingAttachmentHashes()).toBe(1);
    expect(row(att)).toMatchObject({ sha256: hash, updated_at: '2026-01-01 00:00:00' });
    expect(row(gone).sha256).toBeNull();
    expect(row(outside).sha256).toBeNull();
    const { changes } = await pull(cursor);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ entity_id: att, revision: 2, payload: { sha256: hash } });
    expect(applyMissingAttachmentHashes()).toBe(0);
  });
});
