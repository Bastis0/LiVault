// Tests for the access-control module (Task 5, Phase 1 Server-Sync).
//
 // Rules under test (spec section 3 / 11):
 // - read: own entries OR owner IS NULL (legacy) OR visibility='group'
 //   OR a direct-user share OR a group share (via user_groups) — shares
 //   grant read regardless of the entry's visibility value.
 // - edit: admin OR owner OR (hasPermission('licenses.edit') AND a
 //   can_edit=1 share). A share must NOT grant edit when the user's role
 //   group lacks licenses.edit (role is the coarse gate).
 //
 // Both the single-row helpers (canRead/canEdit) and the list fragment
 // (visibleLicenseSql) are driven by the same underlying predicate, so
 // every scenario below is exercised on BOTH paths.
 //
 // TEST-IMPORT RULE: import `./helpers.js` first -- it sets
 // LIVAULT_DB_PATH before `../database.js` is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { hasPermission } from '../auth.js';
import {
  getAclUser,
  canRead,
  canEdit,
  visibleLicenseSql
} from '../sync/acl.js';
import type { AclUser } from '../sync/acl.js';

// Fixture ids, filled in beforeAll.
let admin: AclUser;
let u1: AclUser;      // member of 'Benutzer' (licenses.view/create/edit)
let u2: AclUser;      // member of 'Benutzer'
let u3: AclUser;      // member of 'NoEditUsers' (no permissions: role gate)
let lPriv: number;    // private entry of U1
let lGroup: number;   // visibility 'group', owned by admin
let lShared: number;  // private entry of U1, direct share to U2 (can_edit=1)
let lGroupShare: number; // private entry of admin, group share to 'Benutzer' (can_edit=1)
let lShareNoEdit: number; // private entry of admin, DIRECT can_edit=1 share to U3 — the role-gate fixture
let lLegacy: number;  // legacy entry: owner NULL, visibility NULL

function userRow(userId: number) {
  return getDb().prepare(
    'SELECT id, owner_user_id, visibility FROM licenses WHERE id = ?'
  ).get(userId);
}

describe('ACL', () => {
  beforeAll(() => {
    createTestDb();
    const db = getDb();

    // Users: default admin exists from initDatabase; three normal users.
    const insertUser = db.prepare(
      "INSERT INTO users (username, email, password_hash, full_name) VALUES (?, ?, 'x', ?)"
    );
    const uid1 = Number(insertUser.run('acl-u1', 'acl-u1@localhost', 'U1').lastInsertRowid);
    const uid2 = Number(insertUser.run('acl-u2', 'acl-u2@localhost', 'U2').lastInsertRowid);
    const uid3 = Number(insertUser.run('acl-u3', 'acl-u3@localhost', 'U3').lastInsertRowid);
    const uidAdmin = (db.prepare(
      "SELECT id FROM users WHERE username = 'admin'"
    ).get() as { id: number }).id;

    // Groups: the fixed 'Benutzer' role group exists (with
    // licenses.view/create/edit); 'NoEditUsers' has NO permissions at all.
    const benutzer = (db.prepare(
      "SELECT id FROM groups WHERE name = 'Benutzer'"
    ).get() as { id: number }).id;
    const noEdit = Number(db.prepare(
      "INSERT INTO groups (name, description) VALUES ('NoEditUsers', 'role gate fixture')"
    ).run().lastInsertRowid);

    const addMembership = db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)');
    addMembership.run(uid1, benutzer);
    addMembership.run(uid2, benutzer);
    addMembership.run(uid3, noEdit);

    // License fixtures. owner/visibility are NOT backfilled after init
    // (the migration only touched rows existing at init time).
    const insertLicense = db.prepare(
      'INSERT INTO licenses (description, owner_user_id, visibility) VALUES (?, ?, ?)'
    );
    lPriv = Number(insertLicense.run('Private U1', uid1, 'private').lastInsertRowid);
    lGroup = Number(insertLicense.run('Group', uidAdmin, 'group').lastInsertRowid);
    lShared = Number(insertLicense.run('Private U1 shared', uid1, 'private').lastInsertRowid);
    lGroupShare = Number(insertLicense.run('Private admin, shared', uidAdmin, 'private').lastInsertRowid);
    lShareNoEdit = Number(insertLicense.run('Private admin, share without role right', uidAdmin, 'private').lastInsertRowid);
    lLegacy = Number(db.prepare(
      'INSERT INTO licenses (description, owner_user_id, visibility) VALUES (?, NULL, NULL)'
    ).run('Legacy stock data').lastInsertRowid);

    // Shares: direct share to U2 (can_edit=1) and group share to
    // 'Benutzer' (can_edit=1). Both on entries that are visibility
    // 'private', proving shares override the visibility column (read).
    db.prepare(
      'INSERT INTO entry_shares (license_id, user_id, group_id, can_edit, created_by) VALUES (?, ?, NULL, 1, ?)'
    ).run(lShared, uid2, uid1);
    db.prepare(
      'INSERT INTO entry_shares (license_id, user_id, group_id, can_edit, created_by) VALUES (?, NULL, ?, 1, ?)'
    ).run(lGroupShare, benutzer, uidAdmin);
    // Role-gate fixture: U3 HOLDS a direct can_edit=1 share, but its role
    // group 'NoEditUsers' lacks licenses.edit. Pin the premise.
    db.prepare(
      'INSERT INTO entry_shares (license_id, user_id, group_id, can_edit, created_by) VALUES (?, ?, NULL, 1, ?)'
    ).run(lShareNoEdit, uid3, uidAdmin);
    expect(hasPermission(uid3, 'licenses.edit')).toBe(false);
    expect(hasPermission(uid2, 'licenses.edit')).toBe(true);

    admin = getAclUser(uidAdmin);
    u1 = getAclUser(uid1);
    u2 = getAclUser(uid2);
    u3 = getAclUser(uid3);

    expect(admin.isAdmin).toBe(true);
    expect(u1.isAdmin).toBe(false);
    expect(u2.isAdmin).toBe(false);
    expect(u3.isAdmin).toBe(false);
  });

  afterAll(() => closeTestDb());

  describe('getAclUser', () => {
    it('resolves isAdmin from the users table and rejects unknown users', () => {
      expect(() => getAclUser(999999)).toThrow();
      expect(getAclUser(admin.userId).isAdmin).toBe(true);
    });
  });

  describe('canRead', () => {
    it('private entry: only the owner (and admin) may read it', () => {
      expect(canRead(u1, userRow(lPriv))).toBe(true);
      expect(canRead(admin, userRow(lPriv))).toBe(true);
      expect(canRead(u2, userRow(lPriv))).toBe(false);
      expect(canRead(u3, userRow(lPriv))).toBe(false);
    });

    it("visibility='group' is readable by every non-admin user", () => {
      expect(canRead(u1, userRow(lGroup))).toBe(true);
      expect(canRead(u2, userRow(lGroup))).toBe(true);
      expect(canRead(u3, userRow(lGroup))).toBe(true);
    });

    it('legacy entries with owner NULL are readable, visibility column notwithstanding', () => {
      expect(canRead(u2, userRow(lLegacy))).toBe(true);
      expect(canRead(admin, userRow(lLegacy))).toBe(true);
    });

    it('direct user share grants read even on private entries', () => {
      expect(canRead(u2, userRow(lShared))).toBe(true);
      // The share is addressed to U2 only.
      expect(canRead(u3, userRow(lShared))).toBe(false);
    });

    it('group share grants read only to members of the shared group', () => {
      expect(canRead(u2, userRow(lGroupShare))).toBe(true); // in 'Benutzer'
      expect(canRead(u3, userRow(lGroupShare))).toBe(false); // in 'NoEditUsers'
      expect(canRead(u1, userRow(lGroupShare))).toBe(true);
    });

    it('unknown license ids read as false', () => {
      expect(canRead(u2, { id: 999999, owner_user_id: null, visibility: 'group' })).toBe(false);
      expect(canRead(admin, { id: 999999, owner_user_id: null, visibility: 'group' })).toBe(false);
    });
  });

  describe('canEdit', () => {
    it('the owner may edit without any share', () => {
      expect(canEdit(u1, userRow(lPriv))).toBe(true);
      expect(canEdit(u1, userRow(lShared))).toBe(true);
    });

    it('a can_edit share grants edit when the role has licenses.edit', () => {
      // U2 is in 'Benutzer', which has licenses.edit.
      expect(canEdit(u2, userRow(lShared))).toBe(true);
      expect(canEdit(u2, userRow(lGroupShare))).toBe(true);
    });

    it('role gate: a genuinely held can_edit share does NOT grant edit when the role lacks licenses.edit', () => {
      // U3 HOLDS the direct can_edit=1 share on lShareNoEdit (read granted
      // by that very share) but its group lacks licenses.edit. The pair
      // read=true / edit=false proves the gate — not merely that no share
      // is addressed to U3. U3 additionally sits inside no group share at all.
      expect(canRead(u3, userRow(lShareNoEdit))).toBe(true);
      expect(canEdit(u3, userRow(lShareNoEdit))).toBe(false);
      expect(canEdit(u3, userRow(lGroupShare))).toBe(false); // group share targets 'Benutzer'
      expect(canEdit(u3, userRow(lShared))).toBe(false); // not even addressed
    });

    it('non-owners without a share may not edit', () => {
      expect(canEdit(u2, userRow(lPriv))).toBe(false);
      expect(canEdit(u1, userRow(lGroup))).toBe(false);
    });

    it('admin can edit everything', () => {
      expect(canEdit(admin, userRow(lPriv))).toBe(true);
      expect(canEdit(admin, userRow(lGroup))).toBe(true);
      expect(canEdit(admin, userRow(lGroupShare))).toBe(true);
    });

    it('unknown license ids edit as false', () => {
      expect(canEdit(u2, { id: 999999, owner_user_id: null, visibility: 'group' })).toBe(false);
      expect(canEdit(admin, { id: 999999, owner_user_id: null, visibility: 'group' })).toBe(false);
    });
  });

  describe('visibleLicenseSql', () => {
    // Helper: run the fragment the way callers do (appended to a WHERE 1=1 chain).
    function visibleIds(user: AclUser): number[] {
      const f = visibleLicenseSql(user);
      const rows = getDb().prepare(
        `SELECT id FROM licenses WHERE 1=1${f.sql} ORDER BY id`
      ).all(...f.params) as { id: number }[];
      return rows.map(r => r.id);
    }

    it('returns a fragment for the WHERE-chain (AND-wrapped, with params)', () => {
      const f = visibleLicenseSql(u2);
      expect(f.sql.startsWith(' AND (')).toBe(true);
      expect(f.sql.endsWith(')')).toBe(true);
      expect(Array.isArray(f.params)).toBe(true);
      // Admin is always-true, so callers need no special branch.
      expect(visibleLicenseSql(admin).sql).toBe(' AND (1=1)');
      expect(visibleLicenseSql(admin).params).toEqual([]);
    });

    it('admin sees every entry', () => {
      expect(visibleIds(admin)).toEqual(
        [lPriv, lGroup, lShared, lGroupShare, lShareNoEdit, lLegacy].sort((a, b) => a - b)
      );
    });

    it('U1 sees own entries, group entries, legacy entries and the group share of its own group', () => {
      // U1 is a member of 'Benutzer', so the group share on lGroupShare
      // applies to it as well; U2's direct share stays invisible.
      expect(visibleIds(u1)).toEqual(
        [lGroup, lPriv, lShared, lGroupShare, lLegacy].sort((a, b) => a - b)
      );
    });

    it('U2 sees group entries, legacy entries and every entry shared with it', () => {
      expect(visibleIds(u2)).toEqual([lGroup, lShared, lGroupShare, lLegacy].sort((a, b) => a - b));
    });

    it('U3 (other group) sees group/legacy entries plus its own direct share — no other shares', () => {
      expect(visibleIds(u3)).toEqual([lGroup, lShareNoEdit, lLegacy].sort((a, b) => a - b));
    });

    it('agrees with canRead for every fixture user and entry (no drift)', () => {
      for (const user of [admin, u1, u2, u3]) {
        for (const id of [lPriv, lGroup, lShared, lGroupShare, lShareNoEdit, lLegacy]) {
          expect(visibleIds(user).includes(id)).toBe(canRead(user, userRow(id)));
        }
      }
    });
  });
});
