// Losing and gaining read access, seen from the pull of a device.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { registerDevice } from '../sync/devices.js';
import { applyChangelogRetention } from '../sync/changelog.js';

const { app } = await import('../app.js');

interface Change { entity_type: string; entity_id: number; deleted: number; revoked?: number; payload?: unknown }
type Auth = { Authorization: string };

let admin: Auth;
let edi: { id: number; device: Auth };
let uli: { id: number; device: Auth };
let n = 0;

const addUser = async (username: string, isAdmin = 0) => {
  const id = (await request(app).post('/api/users').set(admin)
    .send({ username, email: `${username}@t`, password: 'pw', isActive: 1, isAdmin }).expect(201)).body.id as number;
  return { id, device: { Authorization: `Bearer ${registerDevice(username, 'pw', undefined, username, 'android').token}` } };
};
const addLicense = async () =>
  (await request(app).post('/api/licenses').set(admin).send({ description: `E${++n}`, status: 'active' }).expect(201)).body.id as number;
const attach = async (id: number) =>
  (await request(app).post(`/api/licenses/${id}/attachments`).set(admin).attach('file', Buffer.from('x'), 'x.txt').expect(201)).body.id as number;
const share = async (id: number, target: { user_id?: number; group_id?: number }) =>
  (await request(app).post(`/api/licenses/${id}/shares`).set(admin).send(target).expect(201)).body.id as number;
const unshare = (id: number, shareId: number) => request(app).delete(`/api/licenses/${id}/shares/${shareId}`).set(admin).expect(200);
const addGroup = async (...members: number[]) => {
  const id = (await request(app).post('/api/groups').set(admin).send({ name: `G${++n}` }).expect(201)).body.id as number;
  for (const m of members) await request(app).post(`/api/users/${m}/groups`).set(admin).send({ groupId: id }).expect(200);
  return id;
};
const pull = async (device: Auth, cursor: number) =>
  (await request(app).post('/api/sync/pull').set(device).send({ cursor, limit: 200 }).expect(200)).body as { changes: Change[]; next_cursor: number };
const end = async () => (await pull(edi.device, 0)).next_cursor;
const forLicense = (changes: Change[], id: number) => changes.filter(c => c.entity_type === 'license' && c.entity_id === id);

const expectRevoked = async (id: number, cursor: number) => {
  const changes = forLicense((await pull(edi.device, cursor)).changes, id);
  expect(changes.length).toBeGreaterThan(0);
  for (const c of changes) {
    expect(c).toMatchObject({ deleted: 1, revoked: 1 });
    expect(c).not.toHaveProperty('payload');
  }
};

beforeAll(async () => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  const row = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
  admin = { Authorization: `Bearer ${jwt.sign({ userId: row.id, username: 'admin', isAdmin: 1 }, JWT_SECRET)}` };
  edi = await addUser('edi');
  uli = await addUser('uli');
});
afterAll(() => closeTestDb());

describe('losing access removes the entry from the device', () => {
  it('share removed; nobody else hears about it', async () => {
    const id = await addLicense();
    const s = await share(id, { user_id: edi.id });
    const cursor = await end();
    await unshare(id, s);
    await expectRevoked(id, cursor);
    expect(forLicense((await pull(uli.device, 0)).changes, id)).toEqual([]);
  });

  it('visibility set to private, the owner keeps the entry', async () => {
    const id = await addLicense();
    const boss = { Authorization: `Bearer ${registerDevice('admin', 'admin123', undefined, 'boss', 'linux').token}` };
    await request(app).put(`/api/licenses/${id}/visibility`).set(admin).send({ visibility: 'group' }).expect(200);
    const cursor = await end();
    const res = await request(app).put(`/api/licenses/${id}/visibility`).set(admin).send({ visibility: 'private' }).expect(200);
    await expectRevoked(id, cursor);
    const own = forLicense((await pull(boss, cursor)).changes, id);
    expect(own).toHaveLength(1);
    expect(own[0].payload).toMatchObject({ visibility: 'private', revision: res.body.revision });
    expect(own[0]).not.toHaveProperty('revoked');
  });

  it('removed from the group', async () => {
    const group = await addGroup(edi.id);
    const id = await addLicense();
    await share(id, { group_id: group });
    const cursor = await end();
    await request(app).delete(`/api/users/${edi.id}/groups/${group}`).set(admin).expect(200);
    await expectRevoked(id, cursor);
  });

  it('group deleted', async () => {
    const group = await addGroup(edi.id);
    const id = await addLicense();
    await share(id, { group_id: group });
    const cursor = await end();
    await request(app).delete(`/api/groups/${group}`).set(admin).expect(200);
    await expectRevoked(id, cursor);
  });

  it('admin rights taken away, and given', async () => {
    const id = await addLicense();
    const save = (isAdmin: number) => request(app).put(`/api/users/${edi.id}`).set(admin)
      .send({ email: 'edi@t', isActive: 1, isAdmin }).expect(200);
    const start = await end();
    await save(1);
    expect(forLicense((await pull(edi.device, start)).changes, id)[0].payload).toBeDefined();
    const cursor = await end();
    await save(0);
    await expectRevoked(id, cursor);
  });

  it('in the trash first, then unshared, while the device was offline', async () => {
    const id = await addLicense();
    const s = await share(id, { user_id: edi.id });
    const cursor = await end();
    await request(app).delete(`/api/licenses/${id}`).set(admin).expect(200);
    await unshare(id, s);
    await expectRevoked(id, cursor);
  });

  it('survives the changelog retention', async () => {
    const id = await addLicense();
    const s = await share(id, { user_id: edi.id });
    await unshare(id, s);
    getDb().prepare("UPDATE sync_changelog SET updated_at = datetime('now', '-200 days')").run();
    applyChangelogRetention({ days: 90 });
    await expectRevoked(id, 0);
  });
});

describe('access that stays or comes back', () => {
  it('a second share keeps the entry', async () => {
    const group = await addGroup(edi.id);
    const id = await addLicense();
    const direct = await share(id, { user_id: edi.id });
    await share(id, { group_id: group });
    const cursor = await end();
    await unshare(id, direct);
    expect(forLicense((await pull(edi.device, cursor)).changes, id).filter(c => c.deleted === 1)).toEqual([]);
  });

  it('shared again: the entry returns without any revocation', async () => {
    const id = await addLicense();
    const s = await share(id, { user_id: edi.id });
    await unshare(id, s);
    await share(id, { user_id: edi.id });
    const changes = forLicense((await pull(edi.device, 0)).changes, id);
    expect(changes.some(c => 'revoked' in c)).toBe(false);
    expect(changes.at(-1)?.payload).toBeDefined();
  });

  it('a new group member gets older entries with their attachments', async () => {
    const group = await addGroup();
    const id = await addLicense();
    const att = await attach(id);
    await share(id, { group_id: group });
    const cursor = await end();
    await request(app).post(`/api/users/${edi.id}/groups`).set(admin).send({ groupId: group }).expect(200);
    const { changes } = await pull(edi.device, cursor);
    expect(changes.map(c => `${c.entity_type}:${c.entity_id}`).sort()).toEqual([`attachment:${att}`, `license:${id}`]);
  });
});
