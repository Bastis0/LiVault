// Device management in the web app and the two time limits without contact.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { hasPermission, JWT_SECRET } from '../auth.js';
import { registerDevice, removeDevice, revokeDevice } from '../sync/devices.js';
import { expireDevices, restartExpiry } from '../sync/device-policy.js';

const { app } = await import('../app.js');

type Auth = { Authorization: string };
interface Entry { id: number; name: string; own: boolean; username: string; state: string }
let admin: Auth;
let adminId: number;
let n = 0;

const web = (userId: number, username: string): Auth =>
  ({ Authorization: `Bearer ${jwt.sign({ userId, username, isAdmin: 0 }, JWT_SECRET)}` });
const addUser = async (isAdmin = 0) => {
  const username = `d${++n}`;
  const id = (await request(app).post('/api/users').set(admin)
    .send({ username, email: `${username}@t`, password: 'pw', isActive: 1, isAdmin }).expect(201)).body.id as number;
  return { id, username, auth: web(id, username) };
};
const login = (username: string, name: string) => registerDevice(username, 'pw', undefined, name, 'android');
const list = async (auth: Auth) => (await request(app).get('/api/devices').set(auth).expect(200)).body as Entry[];
const pull = (token: string) => request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({});
const setSeen = (id: number, daysAgo: number) =>
  getDb().prepare("UPDATE devices SET last_seen_at = datetime('now', ?) WHERE id = ?").run(`-${daysAgo} days`, id);

/** An account that may manage users but is no administrator. */
const addManager = async () => {
  const user = await addUser();
  const group = (await request(app).post('/api/groups').set(admin).send({ name: `Verwalter${n}` }).expect(201)).body.id as number;
  const permissions = (await request(app).get('/api/permissions').set(admin)).body as { id: number; name: string }[];
  for (const p of permissions.filter(p => p.name.startsWith('users.'))) {
    await request(app).post(`/api/groups/${group}/permissions`).set(admin).send({ permissionId: p.id }).expect(200);
  }
  await request(app).post(`/api/users/${user.id}/groups`).set(admin).send({ groupId: group }).expect(200);
  return { ...user, group };
};

beforeAll(() => {
  createTestDb();
  adminId = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").pluck().get() as number;
  admin = web(adminId, 'admin');
});
beforeEach(() => { getDb().exec('DELETE FROM devices; DELETE FROM device_wipes'); });
afterAll(() => closeTestDb());

describe('/api/devices', () => {
  it('needs a login', async () => {
    await request(app).get('/api/devices').expect(401);
    await request(app).delete('/api/devices/1').expect(401);
    await request(app).get('/api/devices/policy').expect(401);
    await request(app).put('/api/devices/policy').send({}).expect(401);
  });

  it('users see and remove only their own devices', async () => {
    const a = await addUser();
    const b = await addUser();
    const own = login(a.username, 'eigenes');
    const foreign = login(b.username, 'fremd');
    const res = await request(app).get('/api/devices').set(a.auth).expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ id: own.deviceId, name: 'eigenes', platform: 'android', own: true, username: a.username, state: 'active' });
    expect(JSON.stringify(res.body)).not.toContain('token_hash');
    await request(app).delete(`/api/devices/${foreign.deviceId}`).set(a.auth).expect(404);
    await request(app).delete('/api/devices/99999').set(a.auth).expect(404);
    await request(app).delete(`/api/devices/${own.deviceId}`).set(a.auth).expect(200);
    await request(app).delete(`/api/devices/${own.deviceId}`).set(a.auth).expect(404);
    expect((await pull(own.token)).status).toBe(410);
    expect((await pull(foreign.token)).status).toBe(200);
  });

  it('managers reach the accounts they may manage, not administrators', async () => {
    const manager = await addManager();
    // The manager is in "Benutzer" as well and so holds all rights of a plain user.
    const user = await addUser();
    const boss = await addUser(1);
    const d = login(user.username, 'normal');
    const b = login(boss.username, 'chef');
    expect((await list(manager.auth)).map(e => e.name)).toEqual(['normal']);
    await request(app).delete(`/api/devices/${b.deviceId}`).set(manager.auth).expect(404);
    await request(app).delete(`/api/devices/${d.deviceId}`).set(manager.auth).expect(200);
    expect((await list(admin)).map(e => e.name).sort()).toEqual(['chef', 'normal']);
  });

  it('shows how far a removal got', async () => {
    const user = await addUser();
    const d = login(user.username, 'handy');
    const state = async () => (await list(admin)).find(e => e.name === 'handy')?.state;
    removeDevice(d.deviceId);
    expect(await state()).toBe('waiting');
    await pull(d.token);
    expect(await state()).toBe('delivered');
    await request(app).post('/api/sync/wipe-done').set({ Authorization: `Bearer ${d.token}` }).expect(200);
    expect(await state()).toBe('done');
    getDb().prepare("UPDATE device_wipes SET done_at = datetime('now', '-91 days')").run();
    expect(await state()).toBeUndefined();
    expect((await pull(d.token)).status).toBe(410);
  });

  it('devices of deleted accounts are visible to administrators only', async () => {
    const manager = await addManager();
    const user = await addUser();
    login(user.username, 'verwaist');
    // Deleted its data when it signed off, so nobody has to wait for it.
    revokeDevice(user.id, login(user.username, 'abgemeldet').deviceId);
    await request(app).delete(`/api/users/${user.id}`).set(admin).expect(200);
    expect((await list(admin)).map(e => `${e.name}/${e.username}`)).toEqual([`verwaist/${user.username}`]);
    expect(await list(manager.auth)).toEqual([]);
  });
});

describe('time limits without contact', () => {
  const setPolicy = (offline_wipe_days: unknown, device_expiry_days: unknown, auth = admin) =>
    request(app).put('/api/devices/policy').set(auth).send({ offline_wipe_days, device_expiry_days });

  it('are off by default and can only be changed by administrators', async () => {
    const user = await addUser();
    expect((await request(app).get('/api/devices/policy').set(admin).expect(200)).body)
      .toEqual({ offline_wipe_days: 0, device_expiry_days: 0 });
    await request(app).get('/api/devices/policy').set(user.auth).expect(403);
    await setPolicy(14, 90, user.auth).expect(403);
    for (const [a, b] of [[-1, 0], [366, 0], [1.5, 0], ['x', 0], [0, 3651], [null, 0], [undefined, 90]]) {
      await setPolicy(a, b).expect(400);
    }
    await setPolicy(14, 90).expect(200);
    expect((await request(app).get('/api/devices/policy').set(admin)).body).toEqual({ offline_wipe_days: 14, device_expiry_days: 90 });
  });

  it('the pull tells the app its limit', async () => {
    const d = registerDevice('admin', 'admin123', undefined, 'x', 'linux');
    await setPolicy(14, 0).expect(200);
    expect((await pull(d.token)).body.offline_wipe_days).toBe(14);
    await setPolicy(0, 0).expect(200);
    expect((await pull(d.token)).body.offline_wipe_days).toBe(0);
  });

  it('expired devices are removed with a wipe order, 0 switches it off', async () => {
    const user = await addUser();
    const old = login(user.username, 'alt');
    const fresh = login(user.username, 'neu');
    setSeen(old.deviceId, 91);
    setSeen(fresh.deviceId, 89);
    await setPolicy(0, 0).expect(200);
    expect(expireDevices()).toBe(0);
    await setPolicy(0, 90).expect(200);
    expect(expireDevices()).toBe(1);
    const res = await pull(old.token);
    expect(res.status).toBe(410);
    expect(res.body.reason).toBe('device_expired');
    expect((await pull(fresh.token)).status).toBe(200);
  });

  it('starts over after the server itself was off or a backup was restored', async () => {
    const user = await addUser();
    const d = login(user.username, 'urlaub');
    await setPolicy(0, 30).expect(200);
    const day = 24 * 60 * 60 * 1000;
    const start = Date.now();
    expect(expireDevices(new Date(start))).toBe(0);
    // The server was off for 40 days: no device could make contact.
    expect(expireDevices(new Date(start + 40 * day))).toBe(0);
    for (let i = 41; i < 70; i++) expect(expireDevices(new Date(start + i * day))).toBe(0);
    expect(expireDevices(new Date(start + 71 * day))).toBe(1);

    const second = login(user.username, 'gesichert');
    expireDevices();
    setSeen(second.deviceId, 200);
    restartExpiry();
    expect(expireDevices()).toBe(0);
    expect((await pull(d.token)).status).toBe(410);
  });
});

describe('saving a user keeps the groups', () => {
  const groupsOf = async (id: number) =>
    ((await request(app).get(`/api/users/${id}/groups`).set(admin)).body as { name: string }[]).map(g => g.name).sort();
  const save = (id: number, isAdmin: number, auth = admin) =>
    request(app).put(`/api/users/${id}`).set(auth).send({ email: `neu${++n}@t`, isActive: 1, isAdmin });

  it('swaps only the role group, and only when the role changes', async () => {
    const user = await addUser();
    const team = (await request(app).post('/api/groups').set(admin).send({ name: 'Team' }).expect(201)).body.id as number;
    await request(app).post(`/api/users/${user.id}/groups`).set(admin).send({ groupId: team }).expect(200);
    await save(user.id, 0).expect(200);
    expect(await groupsOf(user.id)).toEqual(['Benutzer', 'Team']);
    await save(user.id, 1).expect(200);
    expect(await groupsOf(user.id)).toEqual(['Admin', 'Team']);
    await save(user.id, 0).expect(200);
    expect(await groupsOf(user.id)).toEqual(['Benutzer', 'Team']);
    const base = getDb().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").pluck().get() as number;
    await request(app).delete(`/api/users/${user.id}/groups/${base}`).set(admin).expect(200);
    await save(user.id, 0).expect(200);
    expect(await groupsOf(user.id)).toEqual(['Team']);
  });

  it('taking away admin rights also ends memberships that carry them', async () => {
    const user = await addUser(1);
    const full = getDb().prepare("SELECT id FROM groups WHERE name = 'Administrators'").pluck().get() as number;
    const team = (await request(app).post('/api/groups').set(admin).send({ name: 'Einkauf' }).expect(201)).body.id as number;
    const support = (await request(app).post('/api/groups').set(admin).send({ name: 'Support' }).expect(201)).body.id as number;
    const manage = getDb().prepare("SELECT id FROM permissions WHERE name = 'users.manage'").pluck().get() as number;
    await request(app).post(`/api/groups/${support}/permissions`).set(admin).send({ permissionId: manage }).expect(200);
    for (const groupId of [full, team, support]) {
      await request(app).post(`/api/users/${user.id}/groups`).set(admin).send({ groupId }).expect(200);
    }
    await save(user.id, 0).expect(200);
    expect(await groupsOf(user.id)).toEqual(['Benutzer', 'Einkauf']);
    for (const p of ['users.manage', 'groups.manage', 'backup.restore']) expect(hasPermission(user.id, p)).toBe(false);
  });

  it('a manager outside of "Benutzer" may save, but not hand out admin rights', async () => {
    const manager = await addManager();
    const base = getDb().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").pluck().get() as number;
    await request(app).delete(`/api/users/${manager.id}/groups/${base}`).set(admin).expect(200);
    const user = await addUser();
    await request(app).delete(`/api/users/${user.id}/groups/${base}`).set(admin).expect(200);
    await save(user.id, 0, manager.auth).expect(200);
    await save(user.id, 1, manager.auth).expect(403);
  });
});
