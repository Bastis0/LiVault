// Groups and their permissions.
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { authenticateToken, checkPermission, isAdminUser, mayManageGroup } from '../auth.js';
import { getDb as db } from '../database.js';
import { groupMemberIds, withAccessTracking } from '../sync/access.js';

export const groupsRouter = Router();

const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (isAdminUser(req.user.userId)) return next();
  res.status(403).json({ error: 'Nur Administratoren dürfen Gruppenrechte ändern.' });
};

/** Also covers renaming: new accounts join the group named "Benutzer". */
const requireManageableGroup = (req: Request, res: Response, next: NextFunction) => {
  if (mayManageGroup(req.user.userId, req.params.id as string)) return next();
  res.status(403).json({ error: 'Diese Gruppe hat Rechte, die du selbst nicht hast, oder Freigaben, die du nicht sehen darfst.' });
};

// Group Management Routes
groupsRouter.get('/api/groups', authenticateToken, checkPermission('groups.view'), (req, res) => {
  const groups = db().prepare('SELECT * FROM groups').all();
  res.json(groups);
});

groupsRouter.post('/api/groups', authenticateToken, checkPermission('groups.manage'), (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: 'Group name required' });
  
  try {
    const result = db().prepare('INSERT INTO groups (name, description) VALUES (?, ?)')
      .run(name, description);
    res.status(201).json({ id: result.lastInsertRowid });
  } catch (err: unknown) {
    res.status(400).json({ error: (err as Error).message });
  }
});

groupsRouter.put('/api/groups/:id', authenticateToken, checkPermission('groups.manage'), requireManageableGroup, (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: 'Group name required' });
  db().prepare('UPDATE groups SET name = ?, description = ? WHERE id = ?')
    .run(name, description, req.params.id);
  res.json({ success: true });
});

groupsRouter.delete('/api/groups/:id', authenticateToken, checkPermission('groups.manage'), requireManageableGroup, (req, res) => {
  const id = req.params.id as string;
  withAccessTracking(groupMemberIds(id), req.user.userId, () => db().prepare('DELETE FROM groups WHERE id = ?').run(id));
  res.json({ success: true });
});

groupsRouter.get('/api/groups/:id/permissions', authenticateToken, checkPermission('groups.view'), (req, res) => {
  const permissions = db().prepare(`
    SELECT p.id, p.name, p.description
    FROM permissions p
    JOIN group_permissions gp ON p.id = gp.permission_id
    WHERE gp.group_id = ?
  `).all(req.params.id);
  res.json(permissions);
});

groupsRouter.post('/api/groups/:id/permissions', authenticateToken, checkPermission('groups.manage'), requireAdmin, (req, res) => {
  const { permissionId } = req.body;
  if (!permissionId) return res.status(400).json({ error: 'permissionId required' });
  db().prepare('INSERT OR IGNORE INTO group_permissions (group_id, permission_id) VALUES (?, ?)')
    .run(req.params.id, permissionId);
  res.json({ success: true });
});

groupsRouter.delete('/api/groups/:id/permissions/:permissionId', authenticateToken, checkPermission('groups.manage'), requireAdmin, (req, res) => {
  db().prepare('DELETE FROM group_permissions WHERE group_id = ? AND permission_id = ?')
    .run(req.params.id, req.params.permissionId);
  res.json({ success: true });
});

groupsRouter.get('/api/permissions', authenticateToken, (req, res) => {
  const permissions = db().prepare('SELECT * FROM permissions').all();
  res.json(permissions);
});
