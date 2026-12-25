// Holders of users.manage / groups.manage must not gain rights they do not have.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';

const { app } = await import('../app.js');

type Auth = { Authorization: string };
let admin: Auth;
let manager: Auth;
const ids: Record<string, number> = {};
// isAdmin: 1 on purpose: the token claim must not count, only the database.
const bearer = (userId: number): Auth =>
  ({ Authorization: `Bearer ${jwt.sign({ userId, username: 'x', isAdmin: 1 }, JWT_SECRET)}` });
const permission = (name: string) =>
  (getDb().prepare('SELECT id FROM permissions WHERE name = ?').get(name) as { id: number }).id;
const addUser = async (username: string) =>
  (await request(app).post('/api/users').set(admin)
    .send({ username, email: `${username}@t`, password: 'pw', isActive: 1, isAdmin: 0 }).expect(201)).body.id as number;
const addGroup = async (name: string, permissions: string[]) => {
  const { id } = (await request(app).post('/api/groups').set(admin).send({ name }).expect(201)).body;
  for (const p of permissions) {
    await request(app).post(`/api/groups/${id}/permissions`).set(admin).send({ permissionId: permission(p) }).expect(200);
  }
  return id as number;
};
const user = (id: number) => getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
const groupsOf = (id: number) =>
  (getDb().prepare('SELECT group_id FROM user_groups WHERE user_id = ? ORDER BY group_id').all(id) as { group_id: number }[]).map(g => g.group_id);

beforeAll(async () => {
  createTestDb();
  ids.admin = (getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id;
  admin = bearer(ids.admin);
  ids.managers = await addGroup('Verwalter', ['users.view', 'users.manage', 'groups.view', 'groups.manage']);
  ids.backup = await addGroup('Sicherung', ['backup.restore']);
  ids.manager = await addUser('manager');
  ids.operator = await addUser('operator');
  ids.normal = await addUser('normal');
  await request(app).post(`/api/users/${ids.manager}/groups`).set(admin).send({ groupId: ids.managers }).expect(200);
  await request(app).post(`/api/users/${ids.operator}/groups`).set(admin).send({ groupId: ids.backup }).expect(200);
  // The manager holds only the management rights, not those of "Benutzer".
  ids.benutzer = (getDb().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number }).id;
  await request(app).delete(`/api/users/${ids.manager}/groups/${ids.benutzer}`).set(admin).expect(200);
  manager = bearer(ids.manager);
});
afterAll(() => closeTestDb());

describe('users.manage without admin', () => {
  it('cannot create or appoint admins', async () => {
    const body = { username: 'neu', email: 'neu@t', password: 'pw', isActive: 1 };
    await request(app).post('/api/users').set(manager).send({ ...body, isAdmin: 1 }).expect(403);
    expect(getDb().prepare("SELECT 1 FROM users WHERE username = 'neu'").get()).toBeUndefined();
    for (const id of [ids.manager, ids.normal]) {
      const before = user(id);
      await request(app).put(`/api/users/${id}`).set(manager).send({ email: 'x@t', isActive: 1, isAdmin: 1 }).expect(403);
      await request(app).put(`/api/users/${id}`).set(manager).send({ email: 'x@t', isActive: 1, is_admin: 1 }).expect(403);
      expect(user(id)).toEqual(before);
    }
  });

  it.each(['admin', 'operator'])('cannot touch an account with more rights (%s)', async (name) => {
    const id = ids[name];
    const before = [user(id), groupsOf(id)];
    await request(app).put(`/api/users/${id}`).set(manager).send({ email: 'x@t', isActive: 1, password: 'neu' }).expect(403);
    await request(app).delete(`/api/users/${id}`).set(manager).expect(403);
    await request(app).post(`/api/users/${id}/2fa/reset`).set(manager).expect(403);
    await request(app).post(`/api/users/${id}/groups`).set(manager).send({ groupId: ids.managers }).expect(403);
    await request(app).delete(`/api/users/${id}/groups/${before[1] instanceof Array ? before[1][0] : 0}`).set(manager).expect(403);
    expect([user(id), groupsOf(id)]).toEqual(before);
  });

  it('cannot hand out a group with more rights', async () => {
    await request(app).post(`/api/users/${ids.manager}/groups`).set(manager).send({ groupId: ids.backup }).expect(403);
    expect(groupsOf(ids.manager)).not.toContain(ids.backup);
  });

  it('cannot join a group to read the entries shared with it', async () => {
    const team = await addGroup('Projekt', []);
    const lic = await request(app).post('/api/licenses').set(admin).send({ description: 'Geheim', status: 'active' }).expect(201);
    await request(app).post(`/api/licenses/${lic.body.id}/shares`).set(admin).send({ group_id: team }).expect(201);
    await request(app).post(`/api/users/${ids.manager}/groups`).set(manager).send({ groupId: team }).expect(403);
    expect(groupsOf(ids.manager)).not.toContain(team);
    // Nor in advance, before anything is shared with the group.
    const empty = await addGroup('Noch leer', []);
    await request(app).post(`/api/users/${ids.manager}/groups`).set(manager).send({ groupId: empty }).expect(403);
    expect(groupsOf(ids.manager)).not.toContain(empty);
  });

  it('membership changes are audited', async () => {
    const team = await addGroup('Protokoll', []);
    await request(app).post(`/api/users/${ids.normal}/groups`).set(admin).send({ groupId: team }).expect(200);
    await request(app).delete(`/api/users/${ids.normal}/groups/${team}`).set(admin).expect(200);
    const rows = getDb().prepare("SELECT action, entity_id, details FROM audit_log WHERE action LIKE 'user.group.%' ORDER BY id DESC LIMIT 2").all();
    expect(rows).toEqual([
      { action: 'user.group.remove', entity_id: ids.normal, details: 'group:Protokoll' },
      { action: 'user.group.add', entity_id: ids.normal, details: 'group:Protokoll' },
    ]);
  });

  it('cannot use the automatic default group to gain its rights', async () => {
    // The manager has no licenses.* rights here, the group "Benutzer" does.
    // Saving without a change of role leaves the groups alone.
    const before = groupsOf(ids.manager);
    await request(app).put(`/api/users/${ids.manager}`).set(manager).send({ email: 'x@t', isActive: 1 }).expect(200);
    expect(groupsOf(ids.manager)).toEqual(before);
    await request(app).post('/api/users').set(manager)
      .send({ username: 'umweg', email: 'u@t', password: 'pw', isActive: 1 }).expect(403);
    expect(getDb().prepare("SELECT 1 FROM users WHERE username = 'umweg'").get()).toBeUndefined();
  });

  it('cannot bypass the check with another spelling of the id', async () => {
    const before = groupsOf(ids.operator);
    await request(app).put(`/api/users/0x${ids.operator.toString(16)}`).set(manager)
      .send({ email: 'x@t', isActive: 1 }).expect(400);
    expect(groupsOf(ids.operator)).toEqual(before);
    await request(app).put('/api/users/99999').set(manager).send({ email: 'x@t', isActive: 1 }).expect(404);
  });

  it('still manages ordinary accounts', async () => {
    // Give the manager the rights of the default group as well.
    await request(app).post(`/api/users/${ids.manager}/groups`).set(admin).send({ groupId: ids.benutzer });
    const { body } = await request(app).post('/api/users').set(manager)
      .send({ username: 'azubi', email: 'a@t', password: 'pw', isActive: 1, isAdmin: 0 }).expect(201);
    await request(app).put(`/api/users/${body.id}`).set(manager).send({ email: 'b@t', isActive: 1, password: 'pw2' }).expect(200);
    await request(app).post(`/api/users/${body.id}/2fa/reset`).set(manager).expect(200);
    await request(app).post(`/api/users/${body.id}/groups`).set(manager).send({ groupId: ids.managers }).expect(200);
    await request(app).delete(`/api/users/${body.id}/groups/${ids.managers}`).set(manager).expect(200);
    await request(app).delete(`/api/users/${body.id}`).set(manager).expect(200);
  });
});

describe('groups.manage without admin', () => {
  it('cannot change permissions of any group', async () => {
    await request(app).post(`/api/groups/${ids.managers}/permissions`).set(manager)
      .send({ permissionId: permission('backup.restore') }).expect(403);
    await request(app).delete(`/api/groups/${ids.managers}/permissions/${permission('groups.manage')}`).set(manager).expect(403);
  });

  it('cannot rename or delete a group with more rights, other groups work', async () => {
    // Renaming matters: new accounts join the group called "Benutzer".
    await request(app).put(`/api/groups/${ids.backup}`).set(manager).send({ name: 'X' }).expect(403);
    await request(app).delete(`/api/groups/${ids.backup}`).set(manager).expect(403);
    const { body } = await request(app).post('/api/groups').set(manager).send({ name: 'Team' }).expect(201);
    await request(app).put(`/api/groups/${body.id}`).set(manager).send({ name: 'Team 2' }).expect(200);
    await request(app).delete(`/api/groups/${body.id}`).set(manager).expect(200);
  });
});
