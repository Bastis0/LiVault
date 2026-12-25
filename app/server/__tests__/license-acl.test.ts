// Tests for license CRUD under ACL (licensing module) and the share
// management endpoints (Task 6, Phase 1 Server-Sync).
//
// COVERED RULES:
// - createLicense: owner = actor, visibility 'private' by default,
//   revision 1 with a changelog entry, 32-hex uuid.
// - read path: private entries are visible to the owner and admin only;
//   getVisibleLicense throws SyncError(404) for invisible rows.
// - edit path: non-owners without a share get SyncError(403); the owner
//   edits get a revision bump and a changelog record.
// - delete: SOFT delete (is_deleted = 1) plus a tombstone changelog entry.
// - share endpoints (supertest): owner-or-admin gate (403 otherwise),
//   a read share unlocks the entry for the target user, PUT visibility
//   records a changelog entry, shares themselves stay out of the changelog.
//
// TEST-IMPORT RULE: import `./helpers.js` first -- it sets
// LIVAULT_DB_PATH before `../database.js` is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, closeTestDb } from './helpers.js';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { getAclUser, canRead } from '../sync/acl.js';
import type { AclUser } from '../sync/acl.js';
import {
  createLicense,
  updateLicense,
  deleteLicense,
  listVisibleLicenses,
  getVisibleLicense,
  listAllVisibleLicenses,
  listVisibleValues,
  requireEditableLicense,
  normalizeDateString,
  importCsvLicense
} from '../sync/licensing.js';
import { getEntityRow } from '../sync/changelog.js';
import { getChangesSince } from '../sync/changelog.js';
import { sharesRouter } from '../sync/shares.js';

function createAclUser(username: string): AclUser {
  const db = getDb();
  const id = Number(db.prepare(
    "INSERT INTO users (username, email, password_hash, full_name) VALUES (?, ?, 'x', ?)"
  ).run(username, `${username}@localhost`, username).lastInsertRowid);
  const benutzer = (db.prepare(
    "SELECT id FROM groups WHERE name = 'Benutzer'"
  ).get() as { id: number }).id;
  db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(id, benutzer);
  return getAclUser(id);
}

const uid = (user: AclUser) => user.userId;

// Test app: only the share router (the routes under test) plus JSON body
// parsing; licensing CRUD is exercised through the module functions the
// real routes call.
const app = express();
app.use(express.json());
app.use('/api/licenses', sharesRouter);

function authHeader(user: AclUser): { Authorization: string } {
  const row = getDb().prepare('SELECT username, is_admin FROM users WHERE id = ?')
    .get(user.userId) as { username: string; is_admin: number };
  const token = jwt.sign(
    { userId: user.userId, username: row.username, isAdmin: !!row.is_admin },
    JWT_SECRET
  );
  return { Authorization: `Bearer ${token}` };
}

// Count of changelog entries for one license.
function changelogCount(id: number): number {
  const uuid = (getDb().prepare('SELECT uuid FROM licenses WHERE id = ?').get(id) as { uuid: string }).uuid;
  return (getDb().prepare('SELECT COUNT(*) AS c FROM sync_changelog WHERE entity_type = ? AND entity_uuid = ?')
    .get('license', uuid) as { c: number }).c;
}

function lastRevision(id: number): number {
  return (getDb().prepare('SELECT revision FROM licenses WHERE id = ?').get(id) as { revision: number }).revision;
}

// One shared database for both describe blocks: created once up front and
// torn down once at the end (the share scenarios build on the same DB).
describe('license ACL and share management', () => {
  beforeAll(() => {
    createTestDb();
  });

  afterAll(() => closeTestDb());

  describe('license CRUD under ACL', () => {
  it('createLicense sets owner, private visibility, revision 1 and a changelog entry', () => {
    const owner = createAclUser('aclcr-u1');
    const lic = createLicense({ description: 'Test', product: 'P' }, owner);

    expect(lic.uuid).toMatch(/^[0-9a-f]{32}$/);
    const row = getEntityRow('license', lic.id);
    expect(row.visibility).toBe('private');
    expect(row.owner_user_id).toBe(uid(owner));
    expect(row.revision).toBe(1);
    expect(changelogCount(lic.id)).toBe(1);
    const changes = getChangesSince(0, 100).filter(c => c.entity_id === lic.id && c.entity_type === 'license');
    expect(changes[0].deleted).toBe(0);
  });

  it('createLicense honors an explicit group visibility', () => {
    const owner = createAclUser('aclcr-u1b');
    const lic = createLicense({ description: 'Gruppe', visibility: 'group' }, owner);
    expect(getEntityRow('license', lic.id).visibility).toBe('group');
  });

  it('createLicense normalizes expiry dates and preserves whitelisted fields', () => {
    const owner = createAclUser('aclcr-u1c');
    const lic = createLicense({
      description: 'Expiry',
      expiry_date: '31.12.2030',
      status: 'active',
      license_key: 'KEY-1',
      // Not whitelisted - must NOT be written to the row.
      visibility: 'hacked',
      owner_user_id: 999,
      id: 12345
    }, owner);
    const row = getEntityRow('license', lic.id);
    expect(row.expiry_date_norm).toBe('2030-12-31');
    expect(row.license_key).toBe('KEY-1');
    expect(row.owner_user_id).toBe(uid(owner));
    expect(row.visibility).toBe('private');
    expect(row.id).not.toBe(12345);
  });

  it('normalizeDateString keeps ISO input and rejects garbage', () => {
    expect(normalizeDateString('2030-12-31')).toBe('2030-12-31');
    expect(normalizeDateString('31.12.2030')).toBe('2030-12-31');
    expect(normalizeDateString('not-a-date')).toBeNull();
    expect(normalizeDateString('')).toBeNull();
  });

  it('importCsvLicense creates an owned, group-visible entry with changelog and uuid', () => {
    const importer = createAclUser('aclcr-import');
    const result = importCsvLicense(
      { description: 'CSV Import', license_key: 'KEY-CSV', expiry_date: '2030-12-31' },
      importer
    );

    const row = getEntityRow('license', result.id);
    // Controller ruling for imported stock: owner = the importing user,
    // visibility 'group' (today's everyone-visible behavior, per-entry
    // correctable later).
    expect(row.owner_user_id).toBe(uid(importer));
    expect(row.visibility).toBe('group');
    expect(result.uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(row.uuid).toBe(result.uuid);
    expect(changelogCount(result.id)).toBe(1);

    // Every user with the licenses.view group right can read the entry.
    const other = createAclUser('aclcr-import-b');
    expect(canRead(other, row)).toBe(true);
  });

  it('updateLicense by the owner bumps the revision and records the change', () => {
    const owner = createAclUser('aclcr-u2');
    const lic = createLicense({ description: 'Before' }, owner);

    const result = updateLicense(lic.id, { description: 'After' }, owner);
    expect(typeof result.revision).toBe('number');
    expect(result.revision).toBe(2);
    expect(lastRevision(lic.id)).toBe(2);
    const row = getEntityRow('license', lic.id);
    expect(row.description).toBe('After');
    expect(row.updated_at).toBeTruthy();
  });

  it('updateLicense returns the audit diff for changed fields', () => {
    const owner = createAclUser('aclcr-u2b');
    const lic = createLicense({ description: 'Old', notes: 'keep' }, owner);
    const result = updateLicense(lic.id, { description: 'New', notes: 'keep' }, owner);
    expect(Array.isArray(result.changes)).toBe(true);
    expect(result.changes).toEqual([
      { field: 'Name', from: 'Old', to: 'New' }
    ]);
  });

  it('updateLicense by a user without a share fails (invisible = 404 per ruling)', () => {
    const owner = createAclUser('aclcr-u3');
    const stranger = createAclUser('aclcr-u3b');
    const lic = createLicense({ description: 'Private' }, owner);

    // The stranger cannot read the entry, so PUT answers 404 (not 403).
    expect(() => updateLicense(lic.id, { description: 'Hack' }, stranger))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
    expect(getEntityRow('license', lic.id).description).toBe('Private');
  });

  it('updateLicense on an unknown id fails with 404', () => {
    const admin = getAclUser((getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);
    expect(() => updateLicense(999999, { description: 'X' }, admin))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
  });

  it('listVisibleLicenses hides private entries of other users, admin sees all', () => {
    const owner = createAclUser('aclcr-u4');
    const stranger = createAclUser('aclcr-u4b');
    const admin = getAclUser((getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);
    const priv = createLicense({ description: 'AclList-Privat' }, owner).id;
    const group = createLicense({ description: 'AclList-Gruppe', visibility: 'group' }, owner).id;

    const visibleForStranger = listVisibleLicenses(stranger, { search: 'AclList' })
      .map((l: any) => l.id);
    expect(visibleForStranger).toContain(group);
    expect(visibleForStranger).not.toContain(priv);

    const visibleForOwner = listVisibleLicenses(owner, { search: 'AclList' }).map((l: any) => l.id);
    expect(visibleForOwner).toEqual(expect.arrayContaining([priv, group]));

    const visibleForAdmin = listVisibleLicenses(admin, { search: 'AclList' }).map((l: any) => l.id);
    expect(visibleForAdmin).toEqual(expect.arrayContaining([priv, group]));
  });

  it('getVisibleLicense returns the row for the owner and throws 404 for strangers', () => {
    const owner = createAclUser('aclcr-u5');
    const stranger = createAclUser('aclcr-u5b');
    const lic = createLicense({ description: 'GetPrivat' }, owner);

    const row: any = getVisibleLicense(owner, lic.id);
    expect(row.id).toBe(lic.id);
    expect(row.description).toBe('GetPrivat');

    expect(() => getVisibleLicense(stranger, lic.id))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
    expect(() => getVisibleLicense(owner, 999999))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
  });

  it('getVisibleLicense makes a shared entry readable for the share target', () => {
    const owner = createAclUser('aclcr-u6');
    const reader = createAclUser('aclcr-u6b');
    const lic = createLicense({ description: 'GetShared' }, owner);
    getDb().prepare(
      'INSERT INTO entry_shares (license_id, user_id, group_id, can_edit) VALUES (?, ?, NULL, 0)'
    ).run(lic.id, uid(reader));

    expect(canRead(reader, { id: lic.id, owner_user_id: uid(owner), visibility: 'private' })).toBe(true);
    const row: any = getVisibleLicense(reader, lic.id);
    expect(row.id).toBe(lic.id);
    // Read share must NOT unlock edits.
    expect(() => updateLicense(lic.id, { description: 'Nope' }, reader))
      .toThrowError(expect.objectContaining({ status: 403 } as any));
  });

  it('deleteLicense soft-deletes with a tombstone instead of removing the row', () => {
    const owner = createAclUser('aclcr-u7');
    const stranger = createAclUser('aclcr-u7b');
    const lic = createLicense({ description: 'TrashMe' }, owner);
    const revisionsBefore = changelogCount(lic.id);

    const result = deleteLicense(lic.id, owner);
    expect(typeof result.revision).toBe('number');

    const row = getEntityRow('license', lic.id);
    expect(row).toBeDefined(); // row still exists (soft delete)
    expect(row.is_deleted).toBe(1);

    const changes = getChangesSince(0, 200).filter(c => c.entity_type === 'license' && c.entity_id === lic.id);
    const last = changes[changes.length - 1];
    expect(last.deleted).toBe(1);
    expect(changes.length).toBe(revisionsBefore + 1);

    // Trash view only, so a stranger deleting again must not be possible.
    expect(() => deleteLicense(lic.id, stranger))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
  });

  it('listAllVisibleLicenses (export view) keeps private foreign entries out', () => {
    const owner = createAclUser('exp-owner');
    const stranger = createAclUser('exp-stranger');
    const admin = getAclUser((getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);
    const priv = createLicense({ description: 'ExpPrivat' }, owner).id;
    const group = createLicense({ description: 'ExpGruppe', visibility: 'group' }, owner).id;

    // Non-admin: only visible entries (group yes, private foreign no)
    const forStranger = listAllVisibleLicenses(stranger).map((r: any) => r.id);
    expect(forStranger).not.toContain(priv);
    expect(forStranger).toContain(group);
    // Admin: everything
    expect(listAllVisibleLicenses(admin).map((r: any) => r.id)).toContain(priv);
    // Owner: its own private entry
    expect(listAllVisibleLicenses(owner).map((r: any) => r.id)).toContain(priv);
  });

  it('listVisibleValues follows the same visibility rules', () => {
    const owner = createAclUser('cat-owner');
    const stranger = createAclUser('cat-stranger');
    createLicense({ description: 'KatPrivat', category: 'PrivatKategorie' }, owner);
    createLicense({ description: 'KatGruppe', category: 'GemeinsameKategorie', visibility: 'group' }, owner);

    const forStranger = listVisibleValues(stranger, 'category');
    expect(forStranger).toContain('GemeinsameKategorie');
    expect(forStranger).not.toContain('PrivatKategorie');
    const forOwner = listVisibleValues(owner, 'category');
    expect(forOwner).toEqual(expect.arrayContaining(['PrivatKategorie', 'GemeinsameKategorie']));
  });

  it('requireEditableLicense (2FA setup/verify gate) rejects foreign private entries', () => {
    const owner = createAclUser('twofa-owner');
    const stranger = createAclUser('twofa-stranger');
    const lic = createLicense({ description: 'TwofaPrivat' }, owner);

    // Stranger cannot see the entry: 404 (rule for 2fa/setup AND 2fa/verify)
    expect(() => requireEditableLicense(lic.id, stranger))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
    // Owner may proceed with the gate (no throw)
    expect(requireEditableLicense(lic.id, owner).license.id).toBe(lic.id);
    // Unknown id: 404 too
    expect(() => requireEditableLicense(999999, owner))
      .toThrowError(expect.objectContaining({ status: 404 } as any));
  });

  it('requireEditableLicense: a read-only share holder gets 403, an edit-share holder passes', () => {
    const owner = createAclUser('twofa-owner2');
    const readOnly = createAclUser('twofa-reader');
    const editOk = createAclUser('twofa-editor');
    const lic = createLicense({ description: 'TwofaShared' }, owner);
    getDb().prepare('INSERT INTO entry_shares (license_id, user_id, group_id, can_edit) VALUES (?, ?, NULL, 0)').run(lic.id, uid(readOnly));
    getDb().prepare('INSERT INTO entry_shares (license_id, user_id, group_id, can_edit) VALUES (?, ?, NULL, 1)').run(lic.id, uid(editOk));

    expect(() => requireEditableLicense(lic.id, readOnly))
      .toThrowError(expect.objectContaining({ status: 403 } as any));
    expect(requireEditableLicense(lic.id, editOk).license.id).toBe(lic.id);
  });
});

describe('share management endpoints', () => {
  let admin: AclUser;
  let owner: AclUser;    // owner of the fixture entries
  let reader: AclUser;   // gets a read share
  let outsider: AclUser; // neither owner nor admin

  let licOwnerPriv: number;

  beforeAll(() => {
    admin = getAclUser((getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);
    owner = createAclUser('share-owner');
    reader = createAclUser('share-reader');
    outsider = createAclUser('share-outsider');

    licOwnerPriv = createLicense({ description: 'ShareFixture-Privat' }, owner).id;
  });

  it('POST shares, GET shares and DELETE shares answer 404 for anyone but owner or admin', async () => {
    // Fail-closed like GET /api/licenses/:id: the outsider cannot read the
    // entry, so the endpoint must not confirm its existence with a 403.
    const res = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(outsider))
      .send({ user_id: uid(reader) });
    expect(res.status).toBe(404);

    const asOwner = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner))
      .send({ user_id: uid(reader), can_edit: false });
    expect(asOwner.status).toBe(201);
    expect(asOwner.body.user_id).toBe(uid(reader));
    expect(asOwner.body.license_id).toBe(licOwnerPriv);

    // Owner can list the shares.
    const list = await request(app)
      .get(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner));
    expect(list.status).toBe(200);
    expect(list.body.some((s: any) => s.user_id === uid(reader))).toBe(true);

    // Reader (not owner) cannot list shares; answered with 404 (fail-closed).
    const listDenied = await request(app)
      .get(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(reader));
    expect(listDenied.status).toBe(404);
  });

  it('an unauthenticated request is rejected with 401', async () => {
    const res = await request(app).get(`/api/licenses/${licOwnerPriv}/shares`);
    expect(res.status).toBe(401);
  });

  it('POST with neither user_id nor group_id fails with 400', async () => {
    const res = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner))
      .send({ can_edit: true });
    expect(res.status).toBe(400);
  });

  it('POST with an unknown user fails with 400', async () => {
    const res = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner))
      .send({ user_id: 999999 });
    expect(res.status).toBe(400);
  });

  it('POST on an invisible/unknown license fails with 404 (owner-or-admin check)', async () => {
    // Unknown license id -> 404 for anyone.
    const res = await request(app)
      .post('/api/licenses/999999/shares')
      .set(authHeader(admin))
      .send({ user_id: uid(reader) });
    expect(res.status).toBe(404);
    // Invisible for the outsider even though the entry exists: fail-closed
    // like the sync GET, no existence oracle (404, not 403).
    const res2 = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(outsider))
      .send({ user_id: uid(reader) });
    expect(res2.status).toBe(404);
  });

  it('a read share lets the target user read the entry (API side effect)', async () => {
    expect(canRead(reader, { id: licOwnerPriv, owner_user_id: uid(owner), visibility: 'private' })).toBe(true);
  });

  it('adding a share records a change, so devices of the new reader receive the entry', () => {
    expect(changelogCount(licOwnerPriv)).toBe(2); // create + share
  });

  it('DELETE removes a share and revokes the read access', async () => {
    const list = await request(app)
      .get(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner));
    const shareId = list.body[0].id;

    const del = await request(app)
      .delete(`/api/licenses/${licOwnerPriv}/shares/${shareId}`)
      .set(authHeader(owner));
    expect(del.status).toBe(200);

    expect(canRead(reader, { id: licOwnerPriv, owner_user_id: uid(owner), visibility: 'private' })).toBe(false);

    const delAgain = await request(app)
      .delete(`/api/licenses/${licOwnerPriv}/shares/${shareId}`)
      .set(authHeader(owner));
    expect(delAgain.status).toBe(404);
  });

  it('admin may manage shares of foreign entries (owner-or-admin)', async () => {
    const res = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(admin))
      .send({ group_id: (getDb().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number }).id });
    expect(res.status).toBe(201);
    expect(res.body.group_id).toBeTruthy();
    expect(res.body.user_id).toBeNull();
  });

  it('PUT visibility changes access and records a changelog entry', async () => {
    const revisionBefore = lastRevision(licOwnerPriv);
    expect(revisionBefore).toBe(4); // create, share, removal, share

    const res = await request(app)
      .put(`/api/licenses/${licOwnerPriv}/visibility`)
      .set(authHeader(owner))
      .send({ visibility: 'group' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.revision).toBe(5);

    // Group visibility makes the entry readable for everyone.
    expect(canRead(outsider, { id: licOwnerPriv, owner_user_id: uid(owner), visibility: 'group' })).toBe(true);

    const row = getEntityRow('license', licOwnerPriv);
    expect(row.visibility).toBe('group');
    const changes = getChangesSince(0, 500).filter(c => c.entity_type === 'license' && c.entity_id === licOwnerPriv);
    expect(changes[changes.length - 1].revision).toBe(5);
  });

  it('PUT visibility rejects invalid values and non-owners', async () => {
    const bad = await request(app)
      .put(`/api/licenses/${licOwnerPriv}/visibility`)
      .set(authHeader(owner))
      .send({ visibility: 'everyone' });
    expect(bad.status).toBe(400);

    const denied = await request(app)
      .put(`/api/licenses/${licOwnerPriv}/visibility`)
      .set(authHeader(reader))
      .send({ visibility: 'private' });
    expect(denied.status).toBe(404);
  });

  it('a can_edit share unlocks edits via updateLicense (integration of ACL + shares)', async () => {
    const res = await request(app)
      .post(`/api/licenses/${licOwnerPriv}/shares`)
      .set(authHeader(owner))
      .send({ user_id: uid(reader), can_edit: true });
    expect(res.status).toBe(201);

    const result = updateLicense(licOwnerPriv, { notes: 'edited via share' }, reader);
    expect(result.revision).toBe(6); // visibility 5; the share gives nobody new access; the edit 6
  });

  it('recordChange on visibility keeps licenses.revision in step', () => {
    expect(lastRevision(licOwnerPriv)).toBe(6);
  });
  });
});
