// Removed devices and deleted accounts: HTTP 410 tells the app to delete the
// server data. Everything else must never look like that.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { listDevices, registerDevice, removeDevice, revokeDevice } from '../sync/devices.js';

const { app } = await import('../app.js');

type Auth = { Authorization: string };
let admin: Auth;
let n = 0;

const bearer = (token: string): Auth => ({ Authorization: `Bearer ${token}` });
const addUser = async () => {
  const username = `u${++n}`;
  const id = (await request(app).post('/api/users').set(admin)
    .send({ username, email: `${username}@t`, password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
  return { id, username };
};
const login = (username: string, name = 'handy') => registerDevice(username, 'pw', undefined, name, 'android');
const pull = (token: string) => request(app).post('/api/sync/pull').set(bearer(token)).send({});
const wipeOf = (deviceName: string) =>
  getDb().prepare('SELECT * FROM device_wipes WHERE device_name = ?').get(deviceName) as
    { reason: string; delivered_at: string | null; done_at: string | null } | undefined;

beforeAll(() => {
  createTestDb();
  const row = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
  admin = bearer(jwt.sign({ userId: row.id, username: 'admin', isAdmin: 1 }, JWT_SECRET));
});
afterAll(() => closeTestDb());

describe('410 device_wipe', () => {
  it('answers every sync route of a removed device', async () => {
    const user = await addUser();
    const { token, deviceId } = login(user.username, 'weg');
    removeDevice(deviceId);
    const uuid = 'a'.repeat(32);
    const answers = await Promise.all([
      pull(token),
      request(app).post('/api/sync/push').set(bearer(token)).send({ changes: [] }),
      request(app).get(`/api/sync/attachments/${uuid}`).set(bearer(token)),
      request(app).put(`/api/sync/attachments/${uuid}/content`).set(bearer(token)).send('x'),
      request(app).get('/api/sync/devices').set(bearer(token)),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({ code: 'device_wipe', reason: 'device_removed' });
      expect(res.body.error).toMatch(/entfernt/);
    }
    expect(wipeOf('weg')?.delivered_at).toBeTruthy();
    expect(wipeOf('weg')?.done_at).toBeNull();
    expect(listDevices(user.id)).toEqual([]);
  });

  it('reaches all devices of a deleted user, also signed off ones', async () => {
    const user = await addUser();
    const a = login(user.username, 'geloescht-a');
    const b = login(user.username, 'geloescht-b');
    revokeDevice(user.id, b.deviceId);
    expect((await pull(b.token)).status).toBe(403);
    await request(app).delete(`/api/users/${user.id}`).set(admin).expect(200);
    for (const token of [a.token, b.token]) {
      const res = await pull(token);
      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({ code: 'device_wipe', reason: 'user_deleted' });
    }
  });

  it('keeps the first order when a removed device loses its user as well', async () => {
    const user = await addUser();
    const { deviceId } = login(user.username, 'erst-geraet');
    removeDevice(deviceId);
    await request(app).delete(`/api/users/${user.id}`).set(admin).expect(200);
    expect(wipeOf('erst-geraet')?.reason).toBe('device_removed');
  });

  it('is not left behind when deleting the user fails', async () => {
    const user = await addUser();
    const { token } = login(user.username, 'bleibt');
    getDb().exec(`CREATE TRIGGER no_delete BEFORE DELETE ON users WHEN OLD.id = ${user.id} BEGIN SELECT RAISE(ABORT, 'no'); END`);
    const res = await request(app).delete(`/api/users/${user.id}`).set(admin);
    getDb().exec('DROP TRIGGER no_delete');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(wipeOf('bleibt')).toBeUndefined();
    expect((await pull(token)).status).toBe(200);
  });
});

describe('no wipe', () => {
  it('for deactivated accounts, signed off devices and unknown tokens', async () => {
    const user = await addUser();
    const a = login(user.username, 'a');
    const b = login(user.username, 'b');
    revokeDevice(user.id, b.deviceId);
    getDb().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(user.id);
    for (const token of [a.token, b.token, 'f'.repeat(60)]) {
      const res = await pull(token);
      expect(res.status).toBe(403);
      expect(res.body).not.toHaveProperty('code');
    }
  });

  it('for a new phone with the name of the removed one', async () => {
    const user = await addUser();
    const old = login(user.username, 's24ultra');
    const second = login(user.username, 's24ultra');
    expect(second.deviceId).not.toBe(old.deviceId);
    expect((await pull(old.token)).status).toBe(200);
    removeDevice(old.deviceId);
    expect((await pull(old.token)).status).toBe(410);
    expect((await pull(second.token)).status).toBe(200);
    expect(listDevices(user.id).map(d => d.id)).toEqual([second.deviceId]);
  });
});

describe('POST /api/sync/wipe-done', () => {
  const done = (token: string) => request(app).post('/api/sync/wipe-done').set(bearer(token));

  it('is accepted from a removed device only', async () => {
    const user = await addUser();
    const gone = login(user.username, 'fertig');
    const active = login(user.username, 'aktiv');
    removeDevice(gone.deviceId);
    await done(gone.token).expect(200);
    expect(wipeOf('fertig')?.done_at).toBeTruthy();
    await done(active.token).expect(403);
    await done('0'.repeat(60)).expect(403);
    await request(app).post('/api/sync/wipe-done').expect(401);
  });
});

it('a contact is remembered', async () => {
  const user = await addUser();
  const { token, deviceId } = login(user.username);
  getDb().prepare("UPDATE devices SET last_seen_at = '2020-01-01 00:00:00' WHERE id = ?").run(deviceId);
  await pull(token).expect(200);
  expect(listDevices(user.id)[0].last_seen_at! > '2026').toBe(true);
});
