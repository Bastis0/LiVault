// User management including group membership.
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { authenticateToken, checkPermission, isAdminUser, mayAssignGroup, mayManageUser } from '../auth.js';
import { logAudit } from '../audit.js';
import { getDb as db } from '../database.js';
import { withAccessTracking } from '../sync/access.js';
import { wipeDevicesOfUser } from '../sync/devices.js';

export const usersRouter = Router();

const ADMIN_ONLY = 'Nur Administratoren dürfen Administratorrechte vergeben.';

/** Blocks changes to accounts that have more rights than the actor. */
const requireManageableUser = (req: Request, res: Response, next: NextFunction) => {
  // One spelling only: SQLite and Number() read ids like "0x3" differently.
  if (!/^\d+$/.test(req.params.id as string)) return res.status(400).json({ error: 'Invalid user id' });
  if (!db().prepare('SELECT 1 FROM users WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'User not found' });
  if (mayManageUser(req.user.userId, req.params.id as string)) return next();
  res.status(403).json({ error: 'Dieses Konto hat mehr Rechte als deines und kann nur von einem Administrator geändert werden.' });
};

/**
 * Creating or saving an account sets its group (setUserGroup). Returns the
 * reason if the actor may not hand out those rights.
 */
const roleDenied = (actorId: number, wantsAdmin: boolean): string | null => {
  if (isAdminUser(actorId)) return null;
  if (wantsAdmin) return ADMIN_ONLY;
  const group = db().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number } | undefined;
  return !group || mayAssignGroup(actorId, group.id) ? null : 'Dafür musst du selbst Mitglied der Gruppe "Benutzer" sein.';
};

// User Management Routes
// Swaps the role group; all other groups of the account stay.
const setUserGroup = (userId: number, roleName: 'Admin' | 'Benutzer') => {
  const group = db().prepare('SELECT id FROM groups WHERE name = ?').get(roleName) as { id: number } | undefined;
  if (!group) return;
  db().prepare("DELETE FROM user_groups WHERE user_id = ? AND group_id IN (SELECT id FROM groups WHERE name IN ('Admin', 'Benutzer'))")
    .run(userId);
  db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)')
    .run(userId, group.id);
};

// Taking away admin rights must not leave them behind through a group. Groups
// for licenses only stay; an administrator can assign the others again.
const removeAdminGroups = (userId: number) => {
  db().prepare(`
    DELETE FROM user_groups WHERE user_id = ? AND group_id IN (
      SELECT gp.group_id FROM group_permissions gp JOIN permissions p ON p.id = gp.permission_id
      WHERE p.name NOT LIKE 'licenses.%'
    )
  `).run(userId);
};

usersRouter.get('/api/users', authenticateToken, checkPermission('users.view'), (req, res) => {
  const users = db().prepare('SELECT id, username, email, full_name, is_active, is_admin, two_fa_enabled, copy_enabled, created_at FROM users').all();
  res.json(users);
});

usersRouter.post('/api/users', authenticateToken, checkPermission('users.manage'), (req, res) => {
  const { username, email, password, fullName, full_name, isActive, is_active, isAdmin, is_admin, copyEnabled, copy_enabled } = req.body;
  // The web app sends snake_case.
  const resolvedIsAdmin = isAdmin ?? is_admin;
  if (!username || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }
  const denied = roleDenied(req.user.userId, !!resolvedIsAdmin);
  if (denied) return res.status(403).json({ error: denied });
  const passwordHash = bcrypt.hashSync(password, 10);
  const resolvedCopyEnabled = typeof copyEnabled !== 'undefined' ? copyEnabled : copy_enabled;

  try {
    const result = db().prepare(`
      INSERT INTO users (username, email, password_hash, full_name, is_active, is_admin, copy_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      username,
      email,
      passwordHash,
      fullName ?? full_name,
      (isActive ?? is_active) ? 1 : 0,
      resolvedIsAdmin ? 1 : 0,
      typeof resolvedCopyEnabled === 'undefined' ? 1 : (resolvedCopyEnabled ? 1 : 0)
    );

    setUserGroup(result.lastInsertRowid as number, resolvedIsAdmin ? 'Admin' : 'Benutzer');
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'user.create',
      entityType: 'user',
      entityId: Number(result.lastInsertRowid),
      details: username
    });
    res.status(201).json({ id: result.lastInsertRowid });
  } catch (err: unknown) {
    res.status(400).json({ error: (err as Error).message });
  }
});

usersRouter.put('/api/users/:id', authenticateToken, checkPermission('users.manage'), requireManageableUser, (req, res) => {
  const { email, fullName, full_name, isActive, is_active, isAdmin, is_admin, password, copyEnabled, copy_enabled } = req.body;
  // Missing fields are written as empty/off: an empty request would lock the account.
  if (Object.keys(req.body).length === 0) {
    return res.status(400).json({ error: 'No user data provided' });
  }
  const resolvedIsAdmin = typeof isAdmin !== 'undefined' ? isAdmin : is_admin;
  const resolvedIsActive = typeof isActive !== 'undefined' ? isActive : is_active;
  const resolvedCopyEnabled = typeof copyEnabled !== 'undefined' ? copyEnabled : copy_enabled;

  // Rights are only handed out when the role changes.
  const roleChanges = isAdminUser(req.params.id as string) !== !!resolvedIsAdmin;
  const denied = roleChanges ? roleDenied(req.user.userId, !!resolvedIsAdmin) : null;
  if (denied) return res.status(403).json({ error: denied });

  let query = 'UPDATE users SET email = ?, full_name = ?, is_active = ?, is_admin = ?, copy_enabled = ?, updated_at = CURRENT_TIMESTAMP';
  const params: unknown[] = [
    email,
    fullName ?? full_name,
    resolvedIsActive ? 1 : 0,
    resolvedIsAdmin ? 1 : 0,
    typeof resolvedCopyEnabled === 'undefined' ? 1 : (resolvedCopyEnabled ? 1 : 0)
  ];

  if (password) {
    query += ', password_hash = ?';
    params.push(bcrypt.hashSync(password, 10));
  }

  query += ' WHERE id = ?';
  params.push(req.params.id);

  withAccessTracking([Number(req.params.id)], req.user.userId, () => {
    db().prepare(query).run(...params);
    if (roleChanges && !resolvedIsAdmin) removeAdminGroups(Number(req.params.id));
    if (roleChanges) setUserGroup(Number(req.params.id), resolvedIsAdmin ? 'Admin' : 'Benutzer');
  });
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.update',
    entityType: 'user',
    entityId: Number(req.params.id),
    details: email || ''
  });
  res.json({ success: true });
});

usersRouter.delete('/api/users/:id', authenticateToken, checkPermission('users.manage'), requireManageableUser, (req, res) => {
  db().transaction(() => {
    wipeDevicesOfUser(Number(req.params.id));
    db().prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  })();
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.delete',
    entityType: 'user',
    entityId: Number(req.params.id)
  });
  res.json({ success: true });
});

usersRouter.post('/api/users/:id/2fa/reset', authenticateToken, checkPermission('users.manage'), requireManageableUser, (req, res) => {
  db().prepare('UPDATE users SET two_fa_secret = NULL, two_fa_enabled = 0 WHERE id = ?')
    .run(req.params.id);
  db().prepare('DELETE FROM user_backup_codes WHERE user_id = ?').run(req.params.id);
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.2fa.reset',
    entityType: 'user',
    entityId: Number(req.params.id)
  });
  res.json({ success: true });
});

// User Groups Routes
const auditMembership = (req: Request, action: 'user.group.add' | 'user.group.remove', groupId: number | string) => {
  const group = db().prepare('SELECT name FROM groups WHERE id = ?').get(groupId) as { name: string } | undefined;
  logAudit({
    userId: req.user.userId,
    username: req.user.username,
    action,
    entityType: 'user',
    entityId: Number(req.params.id),
    details: `group:${group?.name ?? groupId}`
  });
};

usersRouter.get('/api/users/:id/groups', authenticateToken, checkPermission('users.view'), (req, res) => {
  const groups = db().prepare(`
    SELECT g.* FROM groups g
    JOIN user_groups ug ON g.id = ug.group_id
    WHERE ug.user_id = ?
  `).all(req.params.id);
  res.json(groups);
});

usersRouter.post('/api/users/:id/groups', authenticateToken, checkPermission('users.manage'), requireManageableUser, (req, res) => {
  const { groupId } = req.body;
  if (!groupId) return res.status(400).json({ error: 'groupId required' });
  if (!mayAssignGroup(req.user.userId, groupId)) {
    return res.status(403).json({ error: 'Du kannst nur Gruppen vergeben, in denen du selbst Mitglied bist.' });
  }
  withAccessTracking([Number(req.params.id)], req.user.userId, () =>
    db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)').run(req.params.id, groupId));
  auditMembership(req, 'user.group.add', groupId);
  res.json({ success: true });
});

usersRouter.delete('/api/users/:id/groups/:groupId', authenticateToken, checkPermission('users.manage'), requireManageableUser, (req, res) => {
  withAccessTracking([Number(req.params.id)], req.user.userId, () =>
    db().prepare('DELETE FROM user_groups WHERE user_id = ? AND group_id = ?').run(req.params.id, req.params.groupId));
  auditMembership(req, 'user.group.remove', req.params.groupId as string);
  res.json({ success: true });
});
