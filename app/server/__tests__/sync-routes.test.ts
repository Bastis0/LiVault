// Tests for the sync REST routes (Task 7, Phase 1 Server-Sync): pull with
// per-device cursor and ACL filtering, push with revision-based merge, the
// device-token login route and the device management routes.
//
// The real index.ts starts the server at module load and must not be
// imported in tests, so a small supertest app mounts the routers the same
// way the production server does.
//
// TEST-IMPORT RULE: import `./helpers.js` first -- it sets
// LIVAULT_DB_PATH before `../database.js` is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { getAclUser } from '../sync/acl.js';
import type { AclUser } from '../sync/acl.js';
import { createLicense, deleteLicense } from '../sync/licensing.js';
import { recordChange } from '../sync/changelog.js';
import { registerDevice } from '../sync/devices.js';
import { syncRouter, deviceAuthRouter } from '../sync/routes.js';

const app = express();
app.use(express.json());
app.use('/api/auth/device', deviceAuthRouter);
app.use('/api/sync', syncRouter);

// --- Fixtures ---------------------------------------------------------------

let syncerUser: AclUser;
let otherUser: AclUser;
let nopermUser: AclUser;

function createUserWithGroup(username: string, group: 'Benutzer' | null): AclUser {
  const db = getDb();
  const id = Number(db.prepare(
    'INSERT INTO users (username, email, password_hash, full_name, is_admin) VALUES (?, ?, ?, ?, 0)'
  ).run(username, `${username}@localhost`, bcrypt.hashSync(`pw-${username}`, 10), username).lastInsertRowid);
  if (group) {
    const gid = (db.prepare('SELECT id FROM groups WHERE name = ?').get(group) as { id: number }).id;
    db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(id, gid);
  }
  return getAclUser(id);
}

function deviceToken(user: AclUser, name: string): string {
  const password = passwordOf(user);
  return registerDevice(usernameOf(user), password, undefined, name, 'test').token;
}

let deviceNameCounter = 0;
function freshDevice(user: AclUser): string {
  deviceNameCounter++;
  return deviceToken(user, `${usernameOf(user)}-device-${deviceNameCounter}`);
}

function passwordOf(user: AclUser): string {
  return usernameOf(user) === 'admin' ? 'admin123' : `pw-${usernameOf(user)}`;
}

function usernameOf(user: AclUser): string {
  return (getDb().prepare('SELECT username FROM users WHERE id = ?').get(user.userId) as { username: string }).username;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// Highest changelog id so far (pulls start behind this point).
const maxCursor = (): number =>
  Number((getDb().prepare('SELECT COALESCE(MAX(id), 0) AS m FROM sync_changelog').get() as { m: number }).m);

const deviceCursor = (token: string): number => {
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const row = getDb().prepare('SELECT last_pull_cursor FROM devices WHERE token_hash = ?').get(hash) as
    | { last_pull_cursor: number }
    | undefined;
  return row ? row.last_pull_cursor : -1;
};

function rowUuid(licenseId: number): string {
  return (getDb().prepare('SELECT uuid FROM licenses WHERE id = ?').get(licenseId) as { uuid: string }).uuid;
}

function deviceIdOf(token: string): number {
  const row = getDb().prepare('SELECT id FROM devices WHERE token_hash = ?')
    .get(crypto.createHash('sha256').update(token).digest('hex')) as { id: number } | undefined;
  return row ? row.id : -1;
}

// 32-hex test uuid, unique per call.
let uuidCounter = 0;
const testUuid = (prefix: string): string =>
  `${prefix}${String(uuidCounter++).padStart(4, '0')}${'a'.repeat(32 - prefix.length - 4)}`;

describe('sync routes', () => {
  beforeAll(() => {
    createTestDb();
    syncerUser = createUserWithGroup('syncer', 'Benutzer');
    otherUser = createUserWithGroup('other', 'Benutzer');
    nopermUser = createUserWithGroup('noperm', null);
  });
  afterAll(() => closeTestDb());

  // --- device login ---------------------------------------------------------

  describe('POST /api/auth/device', () => {
    it('issues a device token for valid credentials', async () => {
      const res = await request(app).post('/api/auth/device')
        .send({ username: 'admin', password: 'admin123', name: 'Admin-Laptop', platform: 'linux' });
      expect(res.status).toBe(200);
      expect(res.body.token).toMatch(/^[0-9a-f]{60}$/);
      expect(res.body.deviceId).toBeGreaterThan(0);
      expect(res.body.userId).toBe(1);
    });

    it('rejects wrong credentials with 401', async () => {
      const res = await request(app).post('/api/auth/device')
        .send({ username: 'admin', password: 'wrong', name: 'x' });
      expect(res.status).toBe(401);
    });
  });

  it('answers pull and push unauthorized without or with a broken token', async () => {
    expect((await request(app).post('/api/sync/pull').send({})).status).toBe(401);
    expect((await request(app).post('/api/sync/pull').set(bearer('nope')).send({})).status).toBe(403);
    expect((await request(app).post('/api/sync/push').send({ changes: [] })).status).toBe(401);
    expect((await request(app).post('/api/sync/push').set(bearer('nope')).send({ changes: [] })).status).toBe(403);
    expect((await request(app).get('/api/sync/devices')).status).toBe(401);
  });

  // --- pull ----------------------------------------------------------------

  it('pull returns own entries with the full row payload', async () => {
    const token = freshDevice(syncerUser);
    const cursor = maxCursor();
    const { id } = createLicense({ description: 'Pull-Lizenz', license_key: 'KEY-1' }, syncerUser);
    const logId = Number((getDb().prepare('SELECT id FROM sync_changelog WHERE entity_type = ? AND entity_id = ?')
      .get('license', id) as { id: number }).id);

    const res = await request(app).post('/api/sync/pull').set(bearer(token)).send({ cursor });
    expect(res.status).toBe(200);
    const mine = (res.body.changes as any[]).find(c => c.payload && c.payload.description === 'Pull-Lizenz');
    expect(mine).toBeDefined();
    expect(mine.changelog_id).toBe(logId);
    expect(mine.entity_type).toBe('license');
    expect(mine.entity_id).toBe(id);
    expect(mine.revision).toBe(1);
    expect(mine.deleted).toBe(0);
    expect(typeof mine.updated_at).toBe('string');
    expect(mine.payload.license_key).toBe('KEY-1');
    // cursor bookkeeping: drained pull persists the new cursor
    expect(res.body.has_more).toBe(false);
    expect(res.body.next_cursor).toBe(maxCursor());
    expect(deviceCursor(token)).toBe(res.body.next_cursor);
  });

  it('pull skips invisible entries and still advances the cursor', async () => {
    const token = freshDevice(otherUser);
    const previousCursor = maxCursor();
    const { id } = createLicense({ description: 'Privat von syncer' }, syncerUser);
    const uuid = rowUuid(id);

    const res = await request(app).post('/api/sync/pull').set(bearer(token)).send({ cursor: previousCursor });
    expect(res.status).toBe(200);
    // nothing visible in this scan range, but the cursor moved past the
    // invisible change (no stall)
    expect(res.body.changes).toEqual([]);
    expect(res.body.has_more).toBe(false);
    expect(res.body.next_cursor).toBe(maxCursor());
    expect(res.body.next_cursor).toBeGreaterThan(previousCursor);
    expect(deviceCursor(token)).toBe(res.body.next_cursor);
    expect(uuid).toMatch(/^[0-9a-f]{32}$/); // just to keep the fixture used
  });

  it('pull paginates with limit, has_more and keeps mid-stream cursors unpersisted', async () => {
    const token = freshDevice(syncerUser);
    const cursor = maxCursor();
    createLicense({ description: 'Page-1' }, syncerUser);
    createLicense({ description: 'Page-2' }, syncerUser);
    createLicense({ description: 'Page-3' }, syncerUser);

    const first = await request(app).post('/api/sync/pull').set(bearer(token)).send({ cursor, limit: 2 });
    expect(first.status).toBe(200);
    expect(first.body.changes).toHaveLength(2);
    expect(first.body.has_more).toBe(true);
    expect(first.body.next_cursor).toBeGreaterThan(cursor);
    // mid-stream cursors are NOT persisted
    expect(deviceCursor(token)).toBe(0);

    const second = await request(app).post('/api/sync/pull').set(bearer(token))
      .send({ cursor: first.body.next_cursor, limit: 2 });
    expect(second.body.changes).toHaveLength(1);
    expect(second.body.has_more).toBe(false);
    expect(deviceCursor(token)).toBe(second.body.next_cursor);
  });

  it('pull sends a soft-delete tombstone without payload only to users who may read it', async () => {
    const ownToken = freshDevice(syncerUser);
    const foreignToken = freshDevice(otherUser);
    const cursor = maxCursor();
    const { id } = createLicense({ description: 'Sofort gelöscht' }, syncerUser);
    deleteLicense(id, syncerUser);

    const own = await request(app).post('/api/sync/pull').set(bearer(ownToken)).send({ cursor });
    const change = (own.body.changes as any[]).find(c => c.deleted === 1 && c.entity_id === id);
    expect(change).toBeDefined();
    expect(change.payload).toBeUndefined();

    // foreign user: the soft-deleted row still exists and stays invisible
    // (the ACL is checked against the still-present row)
    const foreign = await request(app).post('/api/sync/pull').set(bearer(foreignToken)).send({ cursor });
    expect((foreign.body.changes as any[]).find(c => c.entity_id === id)).toBeUndefined();
  });

  it('pull sends tombstones of physically removed rows to everyone without payload', async () => {
    const foreignToken = freshDevice(otherUser);
    const cursor = maxCursor();
    const { id } = createLicense({ description: 'Physisch weg' }, syncerUser);
    recordChange({ entityType: 'license', entityId: id, deleted: true, changedBy: syncerUser.userId });
    getDb().prepare('DELETE FROM licenses WHERE id = ?').run(id);

    const foreign = await request(app).post('/api/sync/pull').set(bearer(foreignToken)).send({ cursor });
    const change = (foreign.body.changes as any[]).find(c => c.entity_id === id);
    expect(change).toBeDefined();
    expect(change.deleted).toBe(1);
    expect(change.payload).toBeUndefined();
  });

  it('pull delivers attachment changes with metadata payload but without file_path', async () => {
    const ownToken = freshDevice(syncerUser);
    const foreignToken = freshDevice(otherUser);
    const cursor = maxCursor();
    const { id } = createLicense({ description: 'Mit Anhang' }, syncerUser);
    const attId = Number(getDb().prepare(
      "INSERT INTO attachments (license_id, filename, original_name, file_path, file_size, mime_type, sha256, created_at) VALUES (?, 'f.txt', 'foto.txt', 'f.txt', 12, 'text/plain', 'abc', CURRENT_TIMESTAMP)"
    ).run(id).lastInsertRowid);
    recordChange({ entityType: 'attachment', entityId: attId, changedBy: syncerUser.userId });

    const own = await request(app).post('/api/sync/pull').set(bearer(ownToken)).send({ cursor });
    const att = (own.body.changes as any[]).find(c => c.entity_type === 'attachment' && c.entity_id === attId);
    expect(att).toBeDefined();
    expect(att.payload.filename).toBe('f.txt');
    expect(att.payload.original_name).toBe('foto.txt');
    expect(att.payload.file_size).toBe(12);
    expect(att.payload.mime_type).toBe('text/plain');
    expect(att.payload.license_id).toBe(id);
    expect(att.payload).not.toHaveProperty('file_path');

    // foreign user: private parent is invisible → attachment filtered
    const foreign = await request(app).post('/api/sync/pull').set(bearer(foreignToken)).send({ cursor });
    expect((foreign.body.changes as any[]).find(c => c.entity_type === 'attachment' && c.entity_id === attId)).toBeUndefined();
  });

  it('pull rejects malformed cursor/limit with 400', async () => {
    const token = freshDevice(syncerUser);
    expect((await request(app).post('/api/sync/pull').set(bearer(token)).send({ cursor: -1 })).status).toBe(400);
    expect((await request(app).post('/api/sync/pull').set(bearer(token)).send({ cursor: 'aktuell' })).status).toBe(400);
    expect((await request(app).post('/api/sync/pull').set(bearer(token)).send({ limit: 0 })).status).toBe(400);
    expect((await request(app).post('/api/sync/pull').set(bearer(token)).send({ limit: 1.5 })).status).toBe(400);
  });

  // --- push ------------------------------------------------------------------

  it('push creates an unknown uuid with base_revision 0', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('b1');

    const res = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'Von Client', license_key: 'CL-1' }, changed_at: new Date().toISOString() }] });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    const result = res.body.results[0];
    expect(result.status).toBe('created');
    expect(result.revision).toBe(1);
    expect(result.uuid).toBe(uuid);

    // The row exists with the CLIENT uuid, owned by the device user,
    // private by default.
    const row = getDb().prepare('SELECT * FROM licenses WHERE uuid = ?').get(uuid) as any;
    expect(row).toBeDefined();
    expect(row.description).toBe('Von Client');
    expect(row.owner_user_id).toBe(syncerUser.userId);
    expect(row.visibility).toBe('private');
    expect(row.revision).toBe(1);
  });

  it('push applies at the current revision via LWW and falls back to merged/current', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('b2');

    const created = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'B2' }, changed_at: new Date().toISOString() }] });
    expect(created.body.results[0].status).toBe('created');

    const applied = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 1, fields: { description: 'B2-v2' }, changed_at: new Date().toISOString() }] });
    expect(applied.body.results[0]).toEqual({ uuid, status: 'applied', revision: 2 });
    expect((getDb().prepare('SELECT description FROM licenses WHERE uuid = ?').get(uuid) as any).description).toBe('B2-v2');

    // Server wins (row.updated_at is newer than the client's changed_at):
    // 'merged' with the current full row.
    const merged = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'alt' }, changed_at: '2020-01-01T00:00:00Z' }] });
    const mergedResult = merged.body.results[0];
    expect(mergedResult.status).toBe('merged');
    expect(mergedResult.current.description).toBe('B2-v2');

    // Client wins (future changed_at): fields are applied, status 'applied'.
    const clientWins = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 1, fields: { description: 'B2-v3' }, changed_at: '2100-01-01T00:00:00Z' }] });
    expect(clientWins.body.results[0]).toEqual({ uuid, status: 'applied', revision: 3 });
    expect((getDb().prepare('SELECT description FROM licenses WHERE uuid = ?').get(uuid) as any).description).toBe('B2-v3');
  });

  it('push deletes a known uuid as tombstone', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('b3');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'B3' }, changed_at: new Date().toISOString() }] });
    const cursorBefore = maxCursor();

    const res = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 1, deleted: true, changed_at: new Date().toISOString() }] });
    expect(res.body.results[0]).toEqual({ uuid, status: 'applied', revision: 2 });

    const row = getDb().prepare('SELECT is_deleted, revision FROM licenses WHERE uuid = ?').get(uuid) as any;
    expect(row.is_deleted).toBe(1);
    expect(row.revision).toBe(2);

    // The tombstone change has been recorded.
    const tombstone = getDb().prepare('SELECT * FROM sync_changelog WHERE entity_uuid = ? AND deleted = 1').get(uuid) as any;
    expect(Number(tombstone.id)).toBeGreaterThan(cursorBefore);
  });

  it('push tombstones an unknown uuid as changelog-only record', async () => {
    const token = freshDevice(syncerUser);
    const foreignToken = freshDevice(otherUser);
    const uuid = testUuid('b4');
    const cursorBefore = maxCursor();

    const res = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, deleted: true, changed_at: new Date().toISOString() }] });
    expect(res.body.results[0].status).toBe('applied');

    const log = getDb().prepare('SELECT * FROM sync_changelog WHERE entity_uuid = ?').get(uuid) as any;
    expect(Number(log.id)).toBeGreaterThan(cursorBefore);
    expect(log.entity_id).toBe(0);
    expect(log.deleted).toBe(1);

    // Pullable by everyone as a payload-free tombstone (the row is gone).
    const pull = await request(app).post('/api/sync/pull').set(bearer(foreignToken)).send({ cursor: cursorBefore });
    const change = (pull.body.changes as any[]).find(c => c.entity_uuid === uuid);
    expect(change).toBeDefined();
    expect(change.deleted).toBe(1);
    expect(change.payload).toBeUndefined();
  });

  it('push rejects every malformed or not permitted change with a reason', async () => {
    const token = freshDevice(syncerUser);
    const nopermToken = freshDevice(nopermUser);
    const uuid = testUuid('b5');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'B5' }, changed_at: new Date().toISOString() }] });

    const push = (changes: any[], t = token) =>
      request(app).post('/api/sync/push').set(bearer(t)).send({ changes });

    const cases: Array<[any, string]> = [
      [{ entity_type: 'note', uuid: testUuid('e'), base_revision: 0, changed_at: new Date().toISOString() }, 'entity_type'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: 0, fields: { visibility: 'group' }, changed_at: new Date().toISOString() }, 'visibility'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: 0, fields: { owner_user_id: 5 }, changed_at: new Date().toISOString() }, 'owner_user_id'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: -1, changed_at: new Date().toISOString() }, 'base_revision'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: 1, changed_at: new Date().toISOString() }, 'create'],
      [{ entity_type: 'license', uuid: 'keks!!', base_revision: 0, changed_at: new Date().toISOString() }, 'uuid'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: 42, changed_at: new Date().toISOString() }, 'create'],
      [{ entity_type: 'license', uuid, base_revision: 42, changed_at: new Date().toISOString() }, 'pull again'],
      [{ entity_type: 'license', uuid: testUuid('e'), base_revision: 0, deleted: true, fields: { description: 'x' }, changed_at: new Date().toISOString() }, 'deleted']
    ];
    for (const [change, expected] of cases) {
      const res = await push([change]);
      expect(res.status).toBe(200);
      const result = res.body.results[0];
      expect(result.status).toBe('rejected');
      expect(String(result.reason).toLowerCase()).toContain(expected.toLowerCase());
    }

    // Role gate: a user without licenses.create may not create entries.
    const noCreate = await push([{ entity_type: 'license', uuid: testUuid('e'), base_revision: 0, fields: { description: 'keine Rechte' }, changed_at: new Date().toISOString() }], nopermToken);
    expect(noCreate.body.results[0].status).toBe('rejected');
    expect(noCreate.body.results[0].reason.toLowerCase()).toContain('licenses.create');

    // Role gate: a user without licenses.edit may not delete entries.
    const noDelete = await push([{ entity_type: 'license', uuid, base_revision: 1, deleted: true, changed_at: new Date().toISOString() }], nopermToken);
    expect(noDelete.body.results[0].status).toBe('rejected');
    expect(noDelete.body.results[0].reason.toLowerCase()).toContain('licenses.edit');
  });

  it('push answers one result per change in input order', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('b6');

    const res = await request(app).post('/api/sync/push').set(bearer(token)).send({
      changes: [
        { entity_type: 'note', uuid: testUuid('d'), base_revision: 0, changed_at: new Date().toISOString() },
        { entity_type: 'license', uuid, base_revision: 0, fields: { description: 'B6' }, changed_at: new Date().toISOString() },
        { entity_type: 'license', uuid, base_revision: 7, changed_at: new Date().toISOString() }
      ]
    });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(3);
    expect(res.body.results.map((r: any) => r.status)).toEqual(['rejected', 'created', 'rejected']);
  });

  it('push without a changes array answers 400', async () => {
    const token = freshDevice(syncerUser);
    expect((await request(app).post('/api/sync/push').set(bearer(token)).send({})).status).toBe(400);
    expect((await request(app).post('/api/sync/push').set(bearer(token)).send({ changes: 'nope' })).status).toBe(400);
  });

  // --- push audit trail --------------------------------------------------------

  const auditRows = (): any[] =>
    getDb().prepare('SELECT * FROM audit_log WHERE action LIKE ? ORDER BY id').all('sync.%') as any[];
  const lastAudit = (action: string): any =>
    getDb().prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC').get(action) as any;

  it('push writes audit rows for created and applied license changes', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('a1');

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'Audit', license_key: 'A-1' }, changed_at: new Date().toISOString() }] });
    const createRow = lastAudit('sync.apply');
    expect(createRow.action).toBe('sync.apply');
    expect(createRow.entity_type).toBe('license');
    expect(createRow.entity_id).toBe(Number((getDb().prepare('SELECT id FROM licenses WHERE uuid = ?').get(uuid) as { id: number }).id));
    expect(JSON.parse(createRow.details_json)).toEqual({
      uuid,
      revision: 1,
      changed: ['description', 'license_key']
    });

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 1, fields: { description: 'Audit-2' }, changed_at: new Date().toISOString() }] });
    const applyRow = lastAudit('sync.apply');
    expect(JSON.parse(applyRow.details_json)).toEqual({ uuid, revision: 2, changed: ['description'] });
  });

  it('push logs a server-wins merge with the dropped keys and both timestamps', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('a2');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'A2' }, changed_at: new Date().toISOString() }] });

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'verloren' }, changed_at: '2020-01-01T00:00:00Z' }] });
    const row = lastAudit('sync.merge');
    expect(row.entity_type).toBe('license');
    const details = JSON.parse(row.details_json);
    expect(details.uuid).toBe(uuid);
    expect(details.droppedKeys).toContain('description');
    expect(details.changedAt).toBe('2020-01-01T00:00:00Z');
    expect(typeof details.serverUpdatedAt).toBe('string');
  });

  it('push logs license deletions and unknown-uuid tombstones', async () => {
    const token = freshDevice(syncerUser);
    const uuid = testUuid('a3');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 0, fields: { description: 'A3' }, changed_at: new Date().toISOString() }] });

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid, base_revision: 1, deleted: true, changed_at: new Date().toISOString() }] });
    const deleteRow = lastAudit('sync.delete');
    expect(deleteRow.entity_type).toBe('license');
    expect(JSON.parse(deleteRow.details_json).uuid).toBe(uuid);

    const goneUuid = testUuid('a4');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'license', uuid: goneUuid, base_revision: 0, deleted: true, changed_at: new Date().toISOString() }] });
    const tombstoneRow = lastAudit('sync.tombstone');
    expect(tombstoneRow.entity_type).toBe('license');
    expect(tombstoneRow.entity_id).toBe(0);
    expect(JSON.parse(tombstoneRow.details_json).uuid).toBe(goneUuid);
  });

  it('push logs attachment create, update, delete and tombstone decisions', async () => {
    const token = freshDevice(syncerUser);
    const license = createLicense({ description: 'Audit-Parent' }, syncerUser);
    const attUuid = testUuid('a5');

    const created = await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'attachment', uuid: attUuid, base_revision: 0, fields: { license_uuid: rowUuid(license.id), original_name: 'foto.txt' }, changed_at: new Date().toISOString() }] });
    expect(created.body.results[0].status).toBe('created');
    const createRow = getDb().prepare(
      "SELECT * FROM audit_log WHERE action = 'sync.apply' AND entity_type = 'attachment' ORDER BY id DESC"
    ).get() as any;
    expect(JSON.parse(createRow.details_json).changed).toContain('original_name');

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'attachment', uuid: attUuid, base_revision: 1, fields: { original_name: 'foto-2.txt' }, changed_at: new Date().toISOString() }] });
    const updateRow = getDb().prepare(
      "SELECT * FROM audit_log WHERE action = 'sync.apply' AND entity_type = 'attachment' ORDER BY id DESC"
    ).get() as any;
    expect(JSON.parse(updateRow.details_json).changed).toEqual(['original_name']);

    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'attachment', uuid: attUuid, base_revision: 2, deleted: true, changed_at: new Date().toISOString() }] });
    const deleteRow = lastAudit('sync.delete');
    expect(deleteRow.entity_type).toBe('attachment');
    expect(JSON.parse(deleteRow.details_json).uuid).toBe(attUuid);

    const goneAttUuid = testUuid('a6');
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'attachment', uuid: goneAttUuid, base_revision: 0, deleted: true, changed_at: new Date().toISOString() }] });
    const tombstoneRow = lastAudit('sync.tombstone');
    expect(tombstoneRow.entity_type).toBe('attachment');
    expect(JSON.parse(tombstoneRow.details_json).uuid).toBe(goneAttUuid);
  });

  it('push writes no audit rows for rejected changes', async () => {
    const before = auditRows().length;
    const token = freshDevice(syncerUser);
    await request(app).post('/api/sync/push').set(bearer(token))
      .send({ changes: [{ entity_type: 'note', uuid: testUuid('a7'), base_revision: 0, changed_at: new Date().toISOString() }] });
    expect(auditRows().length).toBe(before);
  });

  it('push rejects an unknown-uuid attachment tombstone without licenses.edit', async () => {
    const nopermToken = freshDevice(nopermUser);
    const res = await request(app).post('/api/sync/push').set(bearer(nopermToken))
      .send({ changes: [{ entity_type: 'attachment', uuid: testUuid('a8'), base_revision: 0, deleted: true, changed_at: new Date().toISOString() }] });
    expect(res.body.results[0].status).toBe('rejected');
    expect(res.body.results[0].reason.toLowerCase()).toContain('licenses.edit');

    // Admin bypass: the same tombstone succeeds for an admin user.
    const adminAcl = getAclUser(1);
    const adminDeviceToken = deviceToken(adminAcl, 'admin-att-tombstone');
    const ok = await request(app).post('/api/sync/push').set(bearer(adminDeviceToken))
      .send({ changes: [{ entity_type: 'attachment', uuid: testUuid('a9'), base_revision: 0, deleted: true, changed_at: new Date().toISOString() }] });
    expect(ok.body.results[0].status).toBe('applied');
  });

  // --- device management -----------------------------------------------------

  it('GET /api/sync/devices lists own devices only', async () => {
    freshDevice(syncerUser);
    freshDevice(syncerUser);
    freshDevice(otherUser);
    const token = freshDevice(syncerUser);

    const res = await request(app).get('/api/sync/devices').set(bearer(token));
    expect(res.status).toBe(200);
    const names = (res.body as any[]).map(d => d.name);
    expect(names.filter(n => n.startsWith('other-'))).toEqual([]);
    expect(names.filter(n => n.startsWith('syncer-'))).toEqual(names);
    expect(JSON.stringify(res.body)).not.toContain('token_hash');
  });

  it('DELETE /api/sync/devices/:id signs off only the device itself', async () => {
    const ownToken = freshDevice(syncerUser);
    const foreignToken = freshDevice(otherUser);
    const ownId = deviceIdOf(ownToken);

    // Unknown device id
    expect((await request(app).delete('/api/sync/devices/424242').set(bearer(ownToken))).status).toBe(404);
    // Foreign device
    expect((await request(app).delete(`/api/sync/devices/${deviceIdOf(foreignToken)}`).set(bearer(ownToken))).status).toBe(403);
    // Another device of the same user
    const second = freshDevice(syncerUser);
    expect((await request(app).delete(`/api/sync/devices/${deviceIdOf(second)}`).set(bearer(ownToken))).status).toBe(403);
    // Own device: after revocation the token is dead
    expect((await request(app).delete(`/api/sync/devices/${ownId}`).set(bearer(ownToken))).status).toBe(200);
    expect((await request(app).post('/api/sync/pull').set(bearer(ownToken)).send({})).status).toBe(403);
  });
});
