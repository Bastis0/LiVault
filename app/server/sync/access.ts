// Changes of read access (Teil 3 of the design from 2026-12-23).
//
// Pulls only read sync_changelog, so a device learns about a gained or lost
// entry only if the change of access writes a row there. Every change of
// shares, visibility, groups or admin rights has to go through
// withAccessTracking.
import { getDb } from '../database.js';
import { getAclUser, visibleLicenseSql } from './acl.js';
import { recordChange } from './changelog.js';

/** License id -> is_deleted for everything the user can read, including the trash. */
function readableLicenses(userId: number): Map<number, number> {
  const visible = visibleLicenseSql(getAclUser(userId));
  const rows = getDb().prepare(`SELECT id, is_deleted FROM licenses WHERE 1=1${visible.sql}`)
    .all(...visible.params) as { id: number; is_deleted: number | null }[];
  return new Map(rows.map(r => [r.id, r.is_deleted ?? 0]));
}

/** Makes a license and its attachments part of the next pull. */
function recordForNewReaders(licenseId: number, changedBy: number): void {
  recordChange({ entityType: 'license', entityId: licenseId, changedBy });
  const attachments = getDb().prepare('SELECT id FROM attachments WHERE license_id = ? AND is_deleted = 0 ORDER BY id')
    .all(licenseId) as { id: number }[];
  attachments.forEach(({ id }) => recordChange({ entityType: 'attachment', entityId: id, changedBy }));
}

export const allUserIds = (): number[] => getDb().prepare('SELECT id FROM users').pluck().all() as number[];

export const groupMemberIds = (groupId: number | string): number[] =>
  getDb().prepare('SELECT user_id FROM user_groups WHERE group_id = ?').pluck().all(groupId) as number[];

/**
 * Runs `change` in a transaction, compares what the given users can read before
 * and after, and records the difference for their devices. `alsoRecord` names
 * licenses whose own columns changed; they get a changelog row in any case.
 */
export function withAccessTracking<T>(
  userIds: number[], changedBy: number, change: () => T, alsoRecord: number[] = []
): T {
  const db = getDb();
  return db.transaction((): T => {
    const before = new Map(userIds.map(id => [id, readableLicenses(id)]));
    const result = change();

    const lost = new Map<number, number>();
    const gained = new Set<number>();
    const remember = db.prepare('INSERT OR IGNORE INTO access_revocations (user_id, license_id) VALUES (?, ?)');
    for (const [userId, old] of before) {
      const now = readableLicenses(userId);
      for (const [id, isDeleted] of old) {
        // The trash counts too: an offline device may not know the deletion yet.
        if (now.has(id)) continue;
        remember.run(userId, id);
        lost.set(id, isDeleted);
      }
      for (const [id, isDeleted] of now) if (!old.has(id) && isDeleted !== 1) gained.add(id);
    }

    for (const id of gained) recordForNewReaders(id, changedBy);
    for (const [id, isDeleted] of lost) {
      if (!gained.has(id)) recordChange({ entityType: 'license', entityId: id, deleted: isDeleted === 1, changedBy });
    }
    for (const id of alsoRecord) {
      if (!gained.has(id) && !lost.has(id)) recordChange({ entityType: 'license', entityId: id, changedBy });
    }
    return result;
  })();
}

/**
 * Username -> uuids of the licenses that may be on the devices of that user: the
 * readable ones and revoked ones, whose removal a device may not have fetched yet.
 */
export function licensesOnDevices(): Map<string, string[]> {
  const db = getDb();
  const users = db.prepare('SELECT id, username FROM users WHERE id IN (SELECT user_id FROM devices WHERE revoked_at IS NULL)')
    .all() as { id: number; username: string }[];
  return new Map(users.map(({ id, username }) => {
    const visible = visibleLicenseSql(getAclUser(id));
    return [username, db.prepare(`
      SELECT uuid FROM licenses WHERE 1=1${visible.sql}
      UNION
      SELECT l.uuid FROM access_revocations r JOIN licenses l ON l.id = r.license_id WHERE r.user_id = ?
    `).pluck().all(...visible.params, id) as string[]];
  }));
}

/**
 * After a restore: whoever cannot read a license that may be on the devices
 * (licensesOnDevices, taken before) loses it there too. Licenses the backup does not contain are left alone, the
 * device may hold the only remaining copy.
 */
export function revokeLostByRestore(before: Map<string, string[]>): void {
  const db = getDb();
  const remember = db.prepare('INSERT OR IGNORE INTO access_revocations (user_id, license_id) VALUES (?, ?)');
  const lost = new Map<number, number>();
  for (const [username, uuids] of before) {
    const userId = db.prepare('SELECT id FROM users WHERE username = ?').pluck().get(username) as number | undefined;
    if (userId === undefined) continue;
    const now = readableLicenses(userId);
    for (const uuid of uuids) {
      const row = db.prepare('SELECT id, is_deleted FROM licenses WHERE uuid = ?').get(uuid) as { id: number; is_deleted: number | null } | undefined;
      if (!row || now.has(row.id)) continue;
      remember.run(userId, row.id);
      lost.set(row.id, row.is_deleted ?? 0);
    }
  }
  for (const [id, isDeleted] of lost) recordChange({ entityType: 'license', entityId: id, deleted: isDeleted === 1 });
}

/** The user could read this license once and lost that right. */
export function wasRevoked(userId: number, licenseId: number): boolean {
  return !!getDb().prepare('SELECT 1 FROM access_revocations WHERE user_id = ? AND license_id = ?').get(userId, licenseId);
}
