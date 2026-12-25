// Backlog fixes: (a) changelog backfill for stock licenses (they never got
// sync rows, so clients could never pull them), (b) owner-delete gate for the
// web delete route (owner self-actions stay above the role gate, spec §11).
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { applyMissingChangelogBackfill } from '../sync/changelog.js';
import { createLicense } from '../sync/licensing.js';
import { getAclUser } from '../sync/acl.js';
import { registerDevice } from '../sync/devices.js';
import { syncRouter } from '../sync/routes.js';
import { mayDeleteLicense } from '../sync/licensing.js';

const db = () => getDb();

afterAll(() => closeTestDb());
beforeEach(() => {
  createTestDb();
  // The temp DB file persists across the tests of this suite: start clean.
  db().prepare('DELETE FROM sync_changelog').run();
  db().prepare('DELETE FROM attachments').run();
  db().prepare('DELETE FROM licenses').run();
});

describe('applyMissingChangelogBackfill', () => {
  it('creates changelog rows for licenses without one and sets the revision', () => {
    const owner = getAclUser(1);
    const lic = createLicense({ description: 'Altbestand A' }, owner);
    createLicense({ description: 'Altbestand B' }, owner);

    // Simulate stock: drop the sync rows and the revisions.
    db().prepare('DELETE FROM sync_changelog WHERE entity_type = ?').run('license');
    db().prepare('UPDATE licenses SET revision = 0').run();

    const first = applyMissingChangelogBackfill();
    expect(first.licenses).toBe(2);
    expect(first.attachments).toBe(0);

    const row = db().prepare('SELECT revision, deleted FROM sync_changelog WHERE entity_uuid = ?').get(lic.uuid) as { revision: number; deleted: number };
    expect(row.revision).toBeGreaterThanOrEqual(1);
    expect(row.deleted).toBe(0);
    const rev = db().prepare('SELECT revision FROM licenses WHERE id = ?').get(lic.id) as { revision: number };
    expect(rev.revision).toBe(row.revision);

    // Idempotent: the second run has nothing left to do.
    expect(applyMissingChangelogBackfill().licenses).toBe(0);
    expect(db().prepare('SELECT COUNT(*) n FROM sync_changelog WHERE entity_type = ?').get('license')).toEqual({ n: 2 });
  });

  it('writes a tombstone row for a soft-deleted stock license', () => {
    const owner = getAclUser(1);
    const gone = createLicense({ description: 'Gelöscht im Altbestand' }, owner);
    db().prepare('DELETE FROM sync_changelog WHERE entity_type = ?').run('license');
    db().prepare('UPDATE licenses SET is_deleted = 1 WHERE id = ?').run(gone.id);

    expect(applyMissingChangelogBackfill().licenses).toBe(1);
    const row = db().prepare('SELECT deleted FROM sync_changelog WHERE entity_uuid = ?').get(gone.uuid) as { deleted: number };
    expect(row.deleted).toBe(1);
  });
});

describe('mayDeleteLicense', () => {
  // A regular user whose role group carries NO licenses.delete (like "Benutzer" on the container).
  const makeRolelessUser = () => {
    db().prepare("INSERT OR IGNORE INTO groups (id, name) VALUES (9, 'RolleX')").run();
    db().prepare('INSERT OR REPLACE INTO group_permissions (group_id, permission_id) VALUES (9, 1)').run(); // view only
    db().prepare("INSERT OR IGNORE INTO users (id, username, email, password_hash, is_admin, is_active) VALUES (77, 'rollex', '77@x', 'x', 0, 1)").run();
    db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (77, 9)').run();
    return getAclUser(77);
  };

  it('lets an owner without the role permission delete his own license', () => {
    const user = makeRolelessUser();
    const lic = createLicense({ description: 'Mein Eintrag' }, user);
    expect(mayDeleteLicense(user, lic.id)).toBe(true);
  });

  it('refuses the same user for a license owned by somebody else', () => {
    const user = makeRolelessUser();
    const foreign = createLicense({ description: 'Fremder Eintrag', visibility: 'group' }, getAclUser(1));
    expect(mayDeleteLicense(user, foreign.id)).toBe(false);
  });

  it('lets an admin delete anything', () => {
    const user = makeRolelessUser();
    const lic = createLicense({ description: 'Eintrag eines Nutzers' }, user);
    expect(mayDeleteLicense(getAclUser(1), lic.id)).toBe(true);
  });
});

// The user-visible symptom: clients synced only the handful of rows that had a
// changelog entry. After the backfill a device of a normal user must receive
// the whole stock (real pull through the sync router, device token auth).
describe('pull after the backfill (stock reaches a normal user device)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sync', syncRouter);

  it('a Benutzer device pulls group-visible stock that had no changelog rows before', async () => {
    const gid = (db().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number }).id;
    const uid = Number(db().prepare(
      "INSERT OR IGNORE INTO users (username, email, password_hash, full_name, is_admin) VALUES ('stockpuller', 'sp@localhost', ?, 'sp', 0)"
    ).run(bcrypt.hashSync('pw-stockpuller', 10)).lastInsertRowid)
      || (db().prepare("SELECT id FROM users WHERE username = 'stockpuller'").get() as { id: number }).id;
    db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)').run(uid, gid);

    const uuids = [1, 2, 3, 4, 5].map(n =>
      createLicense({ description: `Altbestand ${n}`, visibility: 'group' }, getAclUser(1)).uuid);
    // The stock never had changelog rows (it predates the sync era).
    db().prepare('DELETE FROM sync_changelog').run();

    const token = registerDevice('stockpuller', 'pw-stockpuller', undefined, 'stock-device', 'test').token;
    const pull = (cursor: number) =>
      request(app).post('/api/sync/pull').set({ Authorization: `Bearer ${token}` }).send({ cursor, limit: 200 });

    const before = await pull(0);
    expect(before.status).toBe(200);
    expect((before.body.changes as { entity_uuid: string }[]).filter(c => uuids.includes(c.entity_uuid))).toHaveLength(0);

    applyMissingChangelogBackfill();

    const after = await pull(0);
    const got = (after.body.changes as { entity_uuid: string }[]).map(c => c.entity_uuid);
    for (const u of uuids) expect(got).toContain(u);
  });
});
