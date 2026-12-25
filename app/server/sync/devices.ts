// Device registry for sync clients (Phase 1 Server-Sync).
//
// Devices log in once with regular account credentials (including
// optional 2FA) and receive a long-lived device token. Only the SHA-256
// hash of the token is stored; the plaintext token is handed to the
// client exactly once, at registration. `authenticateDevice` is the
// Bearer-token middleware for every `/api/sync` route.
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import speakeasy from 'speakeasy';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../database.js';

const db = () => getDb();

/** Error status of the sync API: mapped to an HTTP status + message. */
export class SyncError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

/**
 * Shared 2FA check for credential-based logins (login route, device
 * registration): TOTP first, then the unused backup codes as fallback
 * (same rule as POST /api/auth/login). A matched backup code is consumed
 * inside this call.
 */
export function verifySecondFactor(user: {
  id: number;
  two_fa_enabled: number;
  two_fa_secret: string | null;
}, token: string | undefined, totpWindow = 2): void {
  if (user.two_fa_enabled !== 1) return; // a passed code is ignored without 2FA enabled
  const verified = token
    ? speakeasy.totp.verify({ secret: user.two_fa_secret ?? '', encoding: 'base32', token, window: totpWindow })
    : false;
  if (verified) return;

  // Backup code fallback: mark the matched unused code as used.
  const codes = db().prepare('SELECT id, code_hash, used FROM user_backup_codes WHERE user_id = ?')
    .all(user.id) as { id: number; code_hash: string; used: number }[];
  const match = codes.find(c => c.used === 0 && bcrypt.compareSync(token ?? '', c.code_hash));
  if (match) {
    db().prepare('UPDATE user_backup_codes SET used = 1 WHERE id = ?').run(match.id);
    return;
  }
  throw new SyncError(401, '2FA required or invalid');
}

export interface DeviceRow {
  id: number;
  user_id: number;
  name: string;
  platform: string | null;
  last_pull_cursor: number;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
}

// Idempotent, so the registry already works before the schema migration runs.
let tablesEnsured = false;
export function ensureDevicesTable(): void {
  if (!tablesEnsured) createDeviceTables();
  tablesEnsured = true;
}

/** Tables of the device registry; also adds the columns older databases lack. */
export function createDeviceTables(): void {
  db().exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      platform TEXT,
      last_pull_cursor INTEGER NOT NULL DEFAULT 0,
      token_hash TEXT UNIQUE NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT,
      revoked_at TEXT
    );
    -- Orders to delete the server data on a device. No foreign keys: they have
    -- to outlive the device and the account.
    CREATE TABLE IF NOT EXISTS device_wipes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE NOT NULL,
      device_name TEXT NOT NULL,
      platform TEXT,
      user_id INTEGER,
      username TEXT NOT NULL,
      reason TEXT NOT NULL,       -- WipeReason
      signed_off_at TEXT,         -- had already signed off before the order
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      delivered_at TEXT,          -- the device was told (HTTP 410)
      done_at TEXT                -- the device confirmed the deletion
    );
  `);
  const columns = new Set((db().prepare('PRAGMA table_info(devices)').all() as { name: string }[]).map(c => c.name));
  if (!columns.has('last_seen_at')) {
    db().exec('ALTER TABLE devices ADD COLUMN last_seen_at TEXT');
    // Every finished pull touched updated_at.
    db().exec('UPDATE devices SET last_seen_at = updated_at');
  }
  if (!columns.has('revoked_at')) db().exec('ALTER TABLE devices ADD COLUMN revoked_at TEXT');
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export function registerDevice(
  username: string,
  password: string,
  totpCode: string | undefined,
  name: string,
  platformParam: string | null
): { userId: number; deviceId: number; token: string } {
  ensureDevicesTable();

  if (!name || !String(name).trim()) {
    throw new SyncError(400, 'Device name required');
  }

  // Credential check like POST /api/auth/login
  const user = db().prepare('SELECT * FROM users WHERE username = ? AND is_active = 1').get(username) as
    | { id: number; password_hash: string; two_fa_enabled: number; two_fa_secret: string | null }
    | undefined;
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    throw new SyncError(401, 'Invalid username or password');
  }

  // Same rule as POST /api/auth/login: TOTP first, then unused backup codes.
  verifySecondFactor(user, totpCode);

  const token = crypto.randomBytes(30).toString('hex');
  const tokenHash = sha256(token);
  const platform = platformParam === null || typeof platformParam === 'undefined' ? null : String(platformParam);

  // Always a new row: a replacement phone with the same name must not take over
  // the row (and later the wipe order) of the lost one.
  const result = db().prepare(`
    INSERT INTO devices (user_id, name, platform, token_hash, last_seen_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(user.id, name, platform, tokenHash);
  const deviceId = Number(result.lastInsertRowid);

  return { userId: user.id, deviceId, token };
}

/** Signs a device off. The row stays, so that deleting the account still reaches it. */
export function revokeDevice(userId: number, deviceId: number): boolean {
  ensureDevicesTable();
  const result = db().prepare(
    'UPDATE devices SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
  ).run(deviceId, userId);
  return result.changes > 0;
}

export type WipeReason = 'device_removed' | 'user_deleted' | 'device_expired';

// Old apps show only this text and delete nothing.
const WIPE_MESSAGES: Record<WipeReason, string> = {
  device_removed: 'Dieses Gerät wurde am Server entfernt.',
  user_deleted: 'Das Konto wurde am Server gelöscht.',
  device_expired: 'Dieses Gerät wurde am Server entfernt, weil es sich lange nicht gemeldet hat.',
};

const orderWipe = (where: 'd.id' | 'd.user_id', id: number, reason: WipeReason) => {
  // An existing order keeps its reason and progress.
  db().prepare(`
    INSERT OR IGNORE INTO device_wipes (token_hash, device_name, platform, user_id, username, signed_off_at, reason)
    SELECT d.token_hash, d.name, d.platform, d.user_id, u.username, d.revoked_at, ?
    FROM devices d JOIN users u ON u.id = d.user_id WHERE ${where} = ?
  `).run(reason, id);
};

/** Locks a device out and has it delete the server data on its next contact. */
export function removeDevice(deviceId: number, reason: WipeReason = 'device_removed'): void {
  ensureDevicesTable();
  db().transaction(() => {
    orderWipe('d.id', deviceId, reason);
    db().prepare('UPDATE devices SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP) WHERE id = ?').run(deviceId);
  })();
}

/** Call before the account is deleted and in the same transaction: its devices vanish with it. */
export function wipeDevicesOfUser(userId: number): void {
  ensureDevicesTable();
  orderWipe('d.user_id', userId, 'user_deleted');
}

export function listDevices(userId: number): DeviceRow[] {
  ensureDevicesTable();
  return db().prepare(`
    SELECT id, user_id, name, platform, last_pull_cursor, created_at, updated_at, last_seen_at
    FROM devices
    WHERE user_id = ? AND revoked_at IS NULL
    ORDER BY created_at, id
  `).all(userId) as DeviceRow[];
}

export function setDeviceCursor(deviceId: number, cursor: number): void {
  ensureDevicesTable();
  db().prepare(`
    UPDATE devices
    SET last_pull_cursor = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(cursor, deviceId);
}

// Bearer device-token middleware: sets req.device = { deviceId, userId, name }.
// A token of a DEACTIVATED user is rejected: devices are long-lived and
// must not outlive the account (403 same style as an invalid token). Only a
// removed device or one of a deleted account gets 410 with code
// 'device_wipe', which makes the app delete the server data.
export function authenticateDevice(req: Request, res: Response, next: NextFunction): void {
  ensureDevicesTable();

  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    res.status(401).json({ error: 'Device token required' });
    return;
  }

  const tokenHash = sha256(token);
  const wipe = db().prepare('SELECT id, reason FROM device_wipes WHERE token_hash = ?').get(tokenHash) as
    | { id: number; reason: WipeReason }
    | undefined;
  if (wipe) {
    db().prepare('UPDATE device_wipes SET delivered_at = CURRENT_TIMESTAMP WHERE id = ? AND delivered_at IS NULL').run(wipe.id);
    res.status(410).json({
      code: 'device_wipe',
      reason: wipe.reason,
      error: `${WIPE_MESSAGES[wipe.reason]} Bitte LiVault aktualisieren oder die Verbindung in den Einstellungen trennen.`
    });
    return;
  }

  const device = db().prepare(`
    SELECT d.id, d.user_id, d.name, u.is_active
    FROM devices d
    JOIN users u ON u.id = d.user_id
    WHERE d.token_hash = ? AND d.revoked_at IS NULL
  `).get(tokenHash) as { id: number; user_id: number; name: string; is_active: number } | undefined;

  if (!device) {
    res.status(403).json({ error: 'Invalid device token' });
    return;
  }

  if (!device.is_active) {
    res.status(403).json({ error: 'Device account is deactivated' });
    return;
  }

  // At most one write per minute and device.
  db().prepare(`
    UPDATE devices SET last_seen_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-1 minute'))
  `).run(device.id);

  req.device = { deviceId: device.id, userId: device.user_id, name: device.name };
  next();
}

/** The app reports that the server data is gone. False for a token without a wipe order. */
export function confirmWipe(token: string): boolean {
  ensureDevicesTable();
  return db().prepare(`
    UPDATE device_wipes
    SET done_at = COALESCE(done_at, CURRENT_TIMESTAMP), delivered_at = COALESCE(delivered_at, CURRENT_TIMESTAMP)
    WHERE token_hash = ?
  `).run(sha256(token)).changes > 0;
}
