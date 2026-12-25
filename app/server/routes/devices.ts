// Device management of the web app (the apps use /api/sync, see sync/devices.ts).
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { authenticateToken, hasPermission, isAdminUser, mayManageUser } from '../auth.js';
import { logAudit } from '../audit.js';
import { getDb as db } from '../database.js';
import { getDevicePolicy, POLICY_LIMITS, setDevicePolicy, type DevicePolicy } from '../sync/device-policy.js';
import { removeDevice } from '../sync/devices.js';

export const devicesRouter = Router();

// Finished removals disappear from the list; the order itself stays.
const SHOW_DONE_DAYS = 90;

interface DeviceEntry {
  id: number;
  kind: 'device' | 'removed';
  name: string;
  platform: string | null;
  user_id: number | null;
  username: string;
  created_at: string;
  last_seen_at: string | null;
  removed_at: string | null;
  done_at: string | null;
  reason: string | null;
  state: 'active' | 'waiting' | 'delivered' | 'done';
}

const mayManageDevicesOf = (actorId: number, ownerId: number) =>
  ownerId === actorId || (hasPermission(actorId, 'users.manage') && mayManageUser(actorId, ownerId));

const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  if (isAdminUser(req.user.userId)) return next();
  res.status(403).json({ error: 'Nur Administratoren dürfen die Fristen für Geräte ändern.' });
};

devicesRouter.get('/api/devices', authenticateToken, (req, res) => {
  const actorId = req.user.userId;
  const entries = db().prepare(`
    SELECT d.id AS id, 'device' AS kind, d.name AS name, d.platform, d.user_id, u.username AS username, d.created_at, d.last_seen_at,
           NULL AS removed_at, NULL AS done_at, NULL AS reason, 'active' AS state
    FROM devices d JOIN users u ON u.id = d.user_id
    WHERE d.revoked_at IS NULL
    UNION ALL
    SELECT w.id, 'removed', w.device_name, w.platform, u.id, w.username, w.created_at, COALESCE(w.done_at, w.delivered_at),
           w.created_at, w.done_at, w.reason,
           CASE WHEN w.done_at IS NOT NULL THEN 'done' WHEN w.delivered_at IS NOT NULL THEN 'delivered' ELSE 'waiting' END
    FROM device_wipes w LEFT JOIN users u ON u.id = w.user_id
    WHERE (w.done_at IS NULL OR w.done_at > datetime('now', '-${SHOW_DONE_DAYS} days'))
      -- Apps delete the data before they sign off.
      AND (w.signed_off_at IS NULL OR w.delivered_at IS NOT NULL)
    ORDER BY username, name, id
  `).all() as DeviceEntry[];

  const allowed = new Map<number, boolean>();
  const visible = (ownerId: number | null) => {
    // The account is gone, so nobody but administrators is responsible.
    if (ownerId === null) return isAdminUser(actorId);
    if (!allowed.has(ownerId)) allowed.set(ownerId, mayManageDevicesOf(actorId, ownerId));
    return allowed.get(ownerId)!;
  };
  res.json(entries.filter(e => visible(e.user_id)).map(({ user_id, ...e }) => ({ ...e, own: user_id === actorId })));
});

devicesRouter.get('/api/devices/policy', authenticateToken, requireAdmin, (_req, res) => {
  res.json(getDevicePolicy());
});

devicesRouter.put('/api/devices/policy', authenticateToken, requireAdmin, (req, res) => {
  const policy = {} as DevicePolicy;
  for (const [key, max] of Object.entries(POLICY_LIMITS) as [keyof DevicePolicy, number][]) {
    const value = req.body[key];
    if (!Number.isInteger(value) || value < 0 || value > max) {
      return res.status(400).json({ error: `Bitte eine ganze Zahl von 0 bis ${max} Tagen angeben.` });
    }
    policy[key] = value;
  }
  setDevicePolicy(policy);
  logAudit({
    userId: req.user.userId, username: req.user.username, action: 'device.policy', entityType: 'settings',
    details: `offline_wipe_days=${policy.offline_wipe_days} device_expiry_days=${policy.device_expiry_days}`
  });
  res.json(policy);
});

devicesRouter.delete('/api/devices/:id', authenticateToken, (req, res) => {
  const device = /^\d+$/.test(req.params.id as string)
    ? db().prepare('SELECT id, user_id, name FROM devices WHERE id = ? AND revoked_at IS NULL')
      .get(req.params.id) as { id: number; user_id: number; name: string } | undefined
    : undefined;
  // The same answer for foreign devices: their ids stay unknown.
  if (!device || !mayManageDevicesOf(req.user.userId, device.user_id)) {
    return res.status(404).json({ error: 'Gerät nicht gefunden.' });
  }
  removeDevice(device.id);
  logAudit({
    userId: req.user.userId, username: req.user.username, action: 'device.remove', entityType: 'device',
    entityId: device.id, details: device.name
  });
  res.json({ success: true });
});
