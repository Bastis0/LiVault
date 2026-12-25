// Directory endpoint (Phase 2, Task 1): the address book the web share UI
// pulls user/group targets from.
//
// Deliberately minimal fields: any authenticated user may see WHO exists
// (username plus display name) so shares can be addressed, but the response
// must never carry email addresses, password hashes, admin flags or
// inactive users. Groups are only namespaced targets, not permission
// sources (the ACL resolves group visibility through user_groups).
import { Router } from 'express';
import { authenticateToken, checkPermission } from '../auth.js';
import { getDb } from '../database.js';

export const directoryRouter = Router();

export function listDirectory(): { users: { id: number; username: string; full_name: string | null; is_active: number }[]; groups: { id: number; name: string }[] } {
  const db = getDb();
  const users = db.prepare(`
    SELECT id, username, full_name, is_active
    FROM users
    WHERE is_active = 1
    ORDER BY username COLLATE NOCASE, id
  `).all() as { id: number; username: string; full_name: string | null; is_active: number }[];
  const groups = db.prepare('SELECT id, name FROM groups ORDER BY name COLLATE NOCASE, id')
    .all() as { id: number; name: string }[];
  return { users, groups };
}

// Only users that can use the license API see the directory: whoever may open
// the share dialog holds licenses.view anyway, everyone else has no use for it.
directoryRouter.get('/', authenticateToken, checkPermission('licenses.view'), (_req, res) => {
  res.json(listDirectory());
});
