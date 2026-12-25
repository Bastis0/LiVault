import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import speakeasy from 'speakeasy';
import crypto from 'crypto';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb, initDatabase } from '../database.js';
import { JWT_SECRET, JWT_EXPIRES_IN, authenticateToken, checkPermission, hasPermission } from '../auth.js';
import {
  SyncError,
  registerDevice,
  revokeDevice,
  listDevices,
  setDeviceCursor,
  authenticateDevice
} from '../sync/devices.js';

const db = () => getDb();
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// Frischer Admin-Benutzer laut initDatabase: admin/admin123
const ADMIN_ID = 1;

// Gemeinsames Test-Setup: frische DB je Test, Devices-Registry geleert
// (Tabelle existiert erst nach dem ersten Registry-Gebrauch).
afterAll(() => closeTestDb());
beforeEach(() => {
  createTestDb();
  // Admin ohne 2FA-Zustand aus früheren Tests
  db().prepare('UPDATE users SET two_fa_enabled = 0, two_fa_secret = NULL WHERE username = ?').run('admin');
  if (db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'devices'").get()) {
    db().prepare('DELETE FROM devices').run();
  }
});

describe('auth module', () => {
  describe('JWT constants', () => {
    it('falls back to the dev secret outside production', () => {
      expect(JWT_SECRET).toBe('livault-dev-secret');
      expect(JWT_EXPIRES_IN).toBe('24h');
    });
  });

  describe('hasPermission', () => {
    it('grants an admin any permission', () => {
      expect(hasPermission(ADMIN_ID, 'users.manage')).toBe(true);
      expect(hasPermission(ADMIN_ID, 'alles.mögliche')).toBe(true);
    });

    it('resolves group permissions for a non-admin Benutzer', () => {
      db().prepare('INSERT INTO users (id, username, email, password_hash, full_name, is_admin) VALUES (?, ?, ?, ?, ?, 0)')
        .run(42, 'benutzer42', 'benutzer42@localhost', bcrypt.hashSync('pw123', 10), 'Benutzer 42');
      const group = db().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number };
      db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)').run(42, group.id);

      expect(hasPermission(42, 'licenses.view')).toBe(true);
      expect(hasPermission(42, 'licenses.create')).toBe(true);
      expect(hasPermission(42, 'users.manage')).toBe(false);
    });
  });

  describe('authenticateToken', () => {
    const app = express();
    app.get('/who', authenticateToken, (req: any, res) => res.json(req.user));

    it('passes a valid JWT as req.user', async () => {
      const token = jwt.sign({ userId: 1, username: 'admin', isAdmin: 1 }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
      const res = await request(app).get('/who').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.userId).toBe(1);
    });

    it('rejects a request without token with 401 and a broken token with 403', async () => {
      expect((await request(app).get('/who')).status).toBe(401);
      expect((await request(app).get('/who').set('Authorization', 'Bearer keks')).status).toBe(403);
    });
  });

  describe('checkPermission', () => {
    it('denies a Benutzer the admin-only permission and allows licensed ones', async () => {
      db().prepare('INSERT INTO users (id, username, email, password_hash, full_name, is_admin) VALUES (?, ?, ?, ?, ?, 0)')
        .run(7, 'benutzer7', 'benutzer7@localhost', bcrypt.hashSync('pw123', 10), 'Benutzer 7');
      const group = db().prepare("SELECT id FROM groups WHERE name = 'Benutzer'").get() as { id: number };
      db().prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)').run(7, group.id);

      const app = express();
      app.get('/admin-only', authenticateToken, checkPermission('users.manage'), (_req, res) => res.json({ ok: true }));
      app.get('/view', authenticateToken, checkPermission('licenses.view'), (_req, res) => res.json({ ok: true }));

      const token = jwt.sign({ userId: 7, username: 'benutzer7', isAdmin: 0 }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
      expect((await request(app).get('/admin-only').set('Authorization', `Bearer ${token}`)).status).toBe(403);
      expect((await request(app).get('/view').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    });
  });
});

describe('device registry', () => {
  describe('registerDevice', () => {
    it('issues a 60-hex token and stores only its sha256 hash', () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      expect(d.token).toMatch(/^[0-9a-f]{60}$/);
      expect(d.userId).toBe(ADMIN_ID);
      expect(d.deviceId).toBeGreaterThan(0);

      const row = db().prepare('SELECT * FROM devices WHERE id = ?').get(d.deviceId) as any;
      expect(row.token_hash).toBe(sha256(d.token));
      expect(JSON.stringify(row)).not.toContain(d.token);
      expect(row.name).toBe('Test-Laptop');
      expect(row.platform).toBe('linux');
      expect(row.last_pull_cursor).toBe(0);
    });

    it('rejects a wrong password with 401', () => {
      expect(() => registerDevice('admin', 'falsch', undefined, 'x', null)).toThrow(/password/i);
      try {
        registerDevice('admin', 'falsch', undefined, 'x', null);
      } catch (err) {
        expect(err).toBeInstanceOf(SyncError);
        expect((err as SyncError).status).toBe(401);
      }
    });

    it('rejects an unknown user (keine Aufteilung von Benutzer/Passwort-Fehlern)', () => {
      expect(() => registerDevice('niemand', 'admin123', undefined, 'x', null)).toThrow(/password/i);
    });

    it('allows an admin without 2FA even when a totp code is passed', () => {
      expect(() => registerDevice('admin', 'admin123', '000000', 'No-2FA-Gerät', null)).not.toThrow();
    });

    it('requires a valid 2FA code for a user with 2FA enabled', () => {
      const secret = 'JBSWY3DPEHPK3PXP';
      db().prepare('UPDATE users SET two_fa_enabled = 1, two_fa_secret = ? WHERE id = ?').run(secret, ADMIN_ID);

      expect(() => registerDevice('admin', 'admin123', undefined, 'x', null)).toThrow(/2fa/i);
      expect(() => registerDevice('admin', 'admin123', '000000', 'x', null)).toThrow(/2fa/i);

      const validCode = speakeasy.totp({ secret, encoding: 'base32' });
      expect(() => registerDevice('admin', 'admin123', validCode, '2FA-Gerät', 'android')).not.toThrow();
    });

    it('accepts an unused backup code for registration like the login route does', () => {
      const secret = 'JBSWY3DPEHPK3PXP';
      db().prepare('UPDATE users SET two_fa_enabled = 1, two_fa_secret = ? WHERE id = ?').run(secret, ADMIN_ID);
      // 2FA enabled, but without a backup code row the old rule applies.
      expect(() => registerDevice('admin', 'admin123', 'deadbeef01', 'x', null)).toThrow(/2fa/i);

      const backup = 'a1b2c3d4';
      db().prepare('INSERT INTO user_backup_codes (user_id, code_hash, used) VALUES (?, ?, 0)')
        .run(ADMIN_ID, bcrypt.hashSync(backup, 10));

      expect(() => registerDevice('admin', 'admin123', backup, 'Backup-Gerät', 'linux')).not.toThrow();

      // The code is consumed after the first use — parity with the login route.
      const row = db().prepare('SELECT used FROM user_backup_codes WHERE user_id = ?').get(ADMIN_ID) as { used: number };
      expect(row.used).toBe(1);
      expect(() => registerDevice('admin', 'admin123', backup, 'Zweitnutzung', 'linux')).toThrow(/2fa/i);
    });

    it('keeps devices with the same name apart', () => {
      const first = registerDevice('admin', 'admin123', undefined, 'Mein Handy', 'android');
      const second = registerDevice('admin', 'admin123', undefined, 'Mein Handy', 'android');
      expect(second.deviceId).not.toBe(first.deviceId);
      expect(listDevices(ADMIN_ID)).toHaveLength(2);
    });
  });

  describe('authenticateDevice', () => {
    const app = express();
    app.get('/who', authenticateDevice, (req: any, res) => res.json(req.device));

    it('accepts a valid device token and exposes device data', async () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      const res = await request(app).get('/who').set('Authorization', `Bearer ${d.token}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deviceId: d.deviceId, userId: ADMIN_ID, name: 'Test-Laptop' });
    });

    it('rejects a missing token with 401 and an invalid token with 403', async () => {
      expect((await request(app).get('/who')).status).toBe(401);
      expect((await request(app).get('/who').set('Authorization', 'Bearer abcd')).status).toBe(403);
    });

    it('rejects a revoked device token', async () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      revokeDevice(ADMIN_ID, d.deviceId);
      expect((await request(app).get('/who').set('Authorization', `Bearer ${d.token}`)).status).toBe(403);
    });

    it('rejects the device token of a deactivated user with 403', async () => {
      db().prepare('INSERT INTO users (username, email, password_hash, full_name, is_admin, is_active) VALUES (?, ?, ?, ?, 0, 1)')
        .run('inactiveuser', 'inactiveuser@localhost', bcrypt.hashSync('pw123', 10), 'Inactive User');
      const d = registerDevice('inactiveuser', 'pw123', undefined, 'Test-Laptop', 'linux');
      expect((await request(app).get('/who').set('Authorization', `Bearer ${d.token}`)).status).toBe(200);

      // Deactivated AFTER registration: the long-lived token must no longer
      // open the sync API.
      db().prepare('UPDATE users SET is_active = 0 WHERE username = ?').run('inactiveuser');
      const res = await request(app).get('/who').set('Authorization', `Bearer ${d.token}`);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/deactivated/i);
    });
  });

  describe('revokeDevice', () => {
    it('removes the device exactly once', () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      expect(revokeDevice(ADMIN_ID, d.deviceId)).toBe(true);
      expect(revokeDevice(ADMIN_ID, d.deviceId)).toBe(false);
      expect(listDevices(ADMIN_ID)).toHaveLength(0);
    });

    it('does not revoke devices of other users', () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      expect(revokeDevice(999, d.deviceId)).toBe(false);
      expect(listDevices(ADMIN_ID)).toHaveLength(1);
    });
  });

  describe('listDevices', () => {
    it('lists the devices of only the owner without token hashes', () => {
      registerDevice('admin', 'admin123', undefined, 'Laptop', 'linux');
      registerDevice('admin', 'admin123', undefined, 'Handy', 'android');
      const rows = listDevices(ADMIN_ID);
      expect(rows).toHaveLength(2);
      expect(rows[0].name).toBe('Laptop');
      expect(Object.keys(JSON.parse(JSON.stringify(rows[0])))).not.toContain('token_hash');
    });
  });

  describe('setDeviceCursor', () => {
    it('persists the pull cursor of the device', () => {
      const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
      setDeviceCursor(d.deviceId, 42);
      const row = db().prepare('SELECT last_pull_cursor FROM devices WHERE id = ?').get(d.deviceId) as any;
      expect(row.last_pull_cursor).toBe(42);
    });
  });

  it('survives a re-initialization of the default schema', () => {
    const d = registerDevice('admin', 'admin123', undefined, 'Test-Laptop', 'linux');
    expect(() => initDatabase()).not.toThrow();
    expect(listDevices(ADMIN_ID)).toHaveLength(1);
    expect(db().prepare('SELECT id FROM devices WHERE id = ?').get(d.deviceId)).toBeDefined();
  });
});
