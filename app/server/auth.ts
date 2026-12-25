// Auth module of the LiVault server.
//
// Contains the JWT configuration, the token middleware and the
// permission-based access control. The middleware code previously lived
// duplicated in `index.ts` and was taken over 1:1, plus `hasPermission`
// (the SQL query from `checkPermission` as a function, admin bypass).
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from './database.js';

const db = () => getDb();

// The fallback serves development only; in production the server
// deliberately exits without a set JWT_SECRET (see below).
export const JWT_SECRET: string = process.env.JWT_SECRET || 'livault-dev-secret';
// SignOptions['expiresIn'] keeps the numeric-vs-string value rules of the
// jwt library; the env fallback '24h' stays unchanged.
export const JWT_EXPIRES_IN: jwt.SignOptions['expiresIn'] =
  (process.env.JWT_EXPIRES_IN || '24h') as jwt.SignOptions['expiresIn'];

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set. Set JWT_SECRET in production.');
  process.exit(1);
}

// Authentication middleware
export function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid token' });
    }
    req.user = user as NonNullable<Request['user']>;
    next();
  });
}

// Role-based permission check with admin bypass (the core of checkPermission)
export function hasPermission(userId: number, name: string): boolean {
  const user = db().prepare('SELECT is_admin FROM users WHERE id = ?').get(userId) as { is_admin: number } | undefined;
  if (user?.is_admin) {
    return true;
  }

  const hasPermission = db().prepare(`
    SELECT 1 FROM group_permissions gp
    JOIN user_groups ug ON gp.group_id = ug.group_id
    JOIN permissions p ON gp.permission_id = p.id
    WHERE ug.user_id = ? AND p.name = ?
  `).get(userId, name);

  return !!hasPermission;
}

// Check permission middleware
export function checkPermission(permission: string): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    if (hasPermission(userId, permission)) {
      next();
    } else {
      res.status(403).json({ error: 'Permission denied' });
    }
  };
}

/** Admin status from the database; the claim in the token may be outdated. */
export function isAdminUser(userId: number | string): boolean {
  const user = db().prepare('SELECT is_admin FROM users WHERE id = ?').get(userId) as { is_admin: number } | undefined;
  return !!user?.is_admin;
}

const holdsAll = (actorId: number, permissions: { name: string }[]) =>
  permissions.every(p => hasPermission(actorId, p.name));

const isMember = (userId: number, groupId: number | string) =>
  !!db().prepare('SELECT 1 FROM user_groups WHERE group_id = ? AND user_id = ?').get(groupId, userId);

/**
 * Non-admins may only hand out groups they belong to. Checking the current
 * permissions and shares instead would allow joining a group in advance.
 */
export function mayAssignGroup(actorId: number, groupId: number | string): boolean {
  return isAdminUser(actorId) || isMember(actorId, groupId);
}

/** Renaming and deleting: not for groups with permissions or shares the actor lacks. */
export function mayManageGroup(actorId: number, groupId: number | string): boolean {
  if (isAdminUser(actorId)) return true;
  const hasShares = db().prepare('SELECT 1 FROM entry_shares WHERE group_id = ? LIMIT 1').get(groupId);
  if (hasShares && !isMember(actorId, groupId)) return false;
  return holdsAll(actorId, db().prepare(`
    SELECT p.name FROM group_permissions gp JOIN permissions p ON p.id = gp.permission_id
    WHERE gp.group_id = ?
  `).all(groupId) as { name: string }[]);
}

/**
 * users.manage alone must not lead to more rights: whoever can set the password
 * of an account owns it. Accounts with more rights than the actor are off limits.
 */
export function mayManageUser(actorId: number, targetId: number | string): boolean {
  if (isAdminUser(actorId)) return true;
  return !isAdminUser(targetId) && holdsAll(actorId, db().prepare(`
    SELECT DISTINCT p.name FROM user_groups ug
    JOIN group_permissions gp ON gp.group_id = ug.group_id
    JOIN permissions p ON p.id = gp.permission_id
    WHERE ug.user_id = ?
  `).all(targetId) as { name: string }[]);
}
