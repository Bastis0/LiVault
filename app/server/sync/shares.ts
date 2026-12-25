// Share management endpoints (Task 6, Phase 1 Server-Sync).
//
// Mount under `/api/licenses` in index.ts (`app.use('/api/licenses',
// sharesRouter)`). All routes:
//   GET    /:id/shares            -> [{id, license_id, user_id, group_id, can_edit, created_at}]
//   POST   /:id/shares            {user_id? | group_id?, can_edit?}      -> 201 share row
//   DELETE /:id/shares/:shareId                                          -> 200 {success}
//   PUT    /:id/visibility        {visibility: 'private' | 'group'}      -> 200 {success, revision}
//
// Access: authenticateToken, then owner-or-admin (admin bypass). All changes
// run through withAccessTracking, which tells the devices of everybody who
// gained or lost access.
//
// All three mutations write an audit entry (Phase 2, Task 1): share.add,
// share.remove and share.visibility, each with a compact target
// description in `details` — never any secret-bearing field.
import { Router, type Request, type Response } from 'express';
import { authenticateToken } from '../auth.js';
import { getDb } from '../database.js';
import { logAudit } from '../audit.js';
import { getAclUser, type AclUser } from './acl.js';
import { allUserIds, groupMemberIds, withAccessTracking } from './access.js';
import { SyncError } from './devices.js';

export const sharesRouter = Router();

sharesRouter.use(authenticateToken);

// Wraps a synchronous handler so that SyncErrors map to their HTTP status.
function route(fn: (req: Request, res: Response) => void) {
  return (req: Request, res: Response): void => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof SyncError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }
  };
}

// Resolves the ACL user and verifies owner-or-admin; everything else
// (missing OR foreign entry) yields 404 — fail-closed like the sync GET /
// attachment routes, so the endpoint stays a non-existence oracle.
function requireOwnerOrAdmin(userId: number, licenseId: number): AclUser {
  const actor = getAclUser(userId);
  const license = getDb().prepare('SELECT id, owner_user_id FROM licenses WHERE id = ?')
    .get(licenseId) as { id: number; owner_user_id: number | null } | undefined;
  if (!license || (!actor.isAdmin && license.owner_user_id !== actor.userId)) {
    throw new SyncError(404, 'License not found');
  }
  return actor;
}

const licenseIdOf = (req: Request): number => Number(req.params.id);

// Compact target description for the audit details (username or group
// name, looked up at write time so the log stays readable after renames).
function describeTarget(
  userId: number | null,
  groupId: number | null,
  canEdit: boolean
): string {
  const db = getDb();
  const target = userId !== null
    ? (() => {
        const row = db.prepare('SELECT username FROM users WHERE id = ?').get(userId) as { username: string } | undefined;
        return `user:${row?.username ?? String(userId)}`;
      })()
    : (() => {
        const row = db.prepare('SELECT name FROM groups WHERE id = ?').get(groupId) as { name: string } | undefined;
        return `group:${row?.name ?? String(groupId)}`;
      })();
  return `target=${target} can_edit=${canEdit ? 1 : 0}`;
}

sharesRouter.get('/:id/shares', route((req, res) => {
  const db = getDb();
  requireOwnerOrAdmin(req.user.userId, licenseIdOf(req));
  const shares = db.prepare(`
    SELECT id, license_id, user_id, group_id, can_edit, created_at
    FROM entry_shares
    WHERE license_id = ?
    ORDER BY id
  `).all(licenseIdOf(req));
  res.json(shares);
}));

sharesRouter.post('/:id/shares', route((req, res) => {
  const db = getDb();
  const actor = requireOwnerOrAdmin(req.user.userId, licenseIdOf(req));
  const body = req.body || {};

  const userId = typeof body.user_id !== 'undefined' && body.user_id !== null
    ? Number(body.user_id)
    : null;
  const groupId = typeof body.group_id !== 'undefined' && body.group_id !== null
    ? Number(body.group_id)
    : null;
  const canEdit = body.can_edit ? 1 : 0;

  // Exactly one target (CHECK constraint on the table requires the same).
  if ((userId === null) === (groupId === null)) {
    throw new SyncError(400, 'Exactly one of user_id or group_id is required');
  }

  if (userId !== null) {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!user) throw new SyncError(400, 'Unknown user');
  } else {
    const group = db.prepare('SELECT id FROM groups WHERE id = ?').get(groupId);
    if (!group) throw new SyncError(400, 'Unknown group');
  }

  // Idempotent: an existing share for the same target keeps its identity.
  const existing = userId === null
    ? db.prepare('SELECT id, license_id, user_id, group_id, can_edit, created_at FROM entry_shares WHERE license_id = ? AND group_id = ? AND user_id IS NULL')
      .get(licenseIdOf(req), groupId)
    : db.prepare('SELECT id, license_id, user_id, group_id, can_edit, created_at FROM entry_shares WHERE license_id = ? AND user_id = ? AND group_id IS NULL')
      .get(licenseIdOf(req), userId);

  if (existing) {
    res.json(existing);
    return;
  }

  withAccessTracking(userId !== null ? [userId] : groupMemberIds(groupId!), actor.userId, () => {
    db.prepare(`
      INSERT INTO entry_shares (license_id, user_id, group_id, can_edit, created_by)
      VALUES (?, ?, ?, ?, ?)
    `).run(licenseIdOf(req), userId, groupId, canEdit, actor.userId);
  });

  const created = db.prepare(
    'SELECT id, license_id, user_id, group_id, can_edit, created_at FROM entry_shares WHERE license_id = ? ORDER BY id DESC LIMIT 1'
  ).get(licenseIdOf(req));

  logAudit({
    userId: actor.userId,
    action: 'share.add',
    entityType: 'license',
    entityId: licenseIdOf(req),
    details: describeTarget(userId, groupId, canEdit === 1),
    detailsJson: { shareId: created ? (created as { id: number }).id : null }
  });

  res.status(201).json(created);
}));

sharesRouter.delete('/:id/shares/:shareId', route((req, res) => {
  requireOwnerOrAdmin(req.user.userId, licenseIdOf(req));
  // Read the row before deleting so the audit entry can name the target.
  const existing = getDb().prepare(
    'SELECT user_id, group_id, can_edit FROM entry_shares WHERE id = ? AND license_id = ?'
  ).get(Number(req.params.shareId), licenseIdOf(req)) as
    { user_id: number | null; group_id: number | null; can_edit: number } | undefined;
  if (!existing) throw new SyncError(404, 'Share not found');
  withAccessTracking(
    existing.user_id !== null ? [existing.user_id] : groupMemberIds(existing.group_id!),
    req.user.userId,
    () => getDb().prepare('DELETE FROM entry_shares WHERE id = ?').run(Number(req.params.shareId))
  );
  logAudit({
    userId: req.user?.userId,
    action: 'share.remove',
    entityType: 'license',
    entityId: licenseIdOf(req),
    details: describeTarget(existing.user_id, existing.group_id, existing.can_edit === 1),
    detailsJson: { shareId: Number(req.params.shareId) }
  });
  res.json({ success: true });
}));

sharesRouter.put('/:id/visibility', route((req, res) => {
  const db = getDb();
  const actor = requireOwnerOrAdmin(req.user.userId, licenseIdOf(req));
  const visibility = req.body?.visibility;

  if (visibility !== 'private' && visibility !== 'group') {
    throw new SyncError(400, "visibility must be 'private' or 'group'");
  }

  const id = licenseIdOf(req);
  // visibility is a synced column: devices that keep access need the new value too.
  withAccessTracking(allUserIds(), actor.userId, () => {
    db.prepare('UPDATE licenses SET visibility = ? WHERE id = ?').run(visibility, id);
  }, [id]);
  const revision = db.prepare('SELECT revision FROM licenses WHERE id = ?').pluck().get(id) as number;

  logAudit({
    userId: actor.userId,
    action: 'share.visibility',
    entityType: 'license',
    entityId: licenseIdOf(req),
    details: `visibility=${visibility}`,
    detailsJson: { revision }
  });
  res.json({ success: true, revision });
}));
