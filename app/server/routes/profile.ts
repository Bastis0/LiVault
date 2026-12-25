// Own profile: view settings, password, 2FA and backup codes.
import { Router } from 'express';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import QRCode from 'qrcode';
import speakeasy from 'speakeasy';
import { authenticateToken } from '../auth.js';
import { logAudit } from '../audit.js';
import { getDb as db } from '../database.js';

export const profileRouter = Router();

/** Same ids as in src/shared/design.ts. */
const DESIGNS: unknown[] = ['classic', 'timeline'];

profileRouter.post('/api/user/settings', authenticateToken, (req: Request, res: Response) => {
  const { previewWidth, copyEnabled, design } = req.body || {};
  const updates: string[] = [];
  const params: unknown[] = [];

  if (typeof previewWidth === 'number') {
    if (previewWidth < 20 || previewWidth > 80) {
      return res.status(400).json({ error: 'Invalid preview width' });
    }
    updates.push('preview_width = ?');
    params.push(previewWidth);
  }

  if (typeof copyEnabled === 'boolean') {
    updates.push('copy_enabled = ?');
    params.push(copyEnabled ? 1 : 0);
  }

  if (typeof design !== 'undefined') {
    if (!DESIGNS.includes(design)) {
      return res.status(400).json({ error: 'Invalid design' });
    }
    updates.push('design = ?');
    params.push(design);
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No settings provided' });
  }

  updates.push('updated_at = CURRENT_TIMESTAMP');
  const query = `UPDATE users SET ${updates.join(', ')} WHERE id = ?`;
  params.push(req.user.userId);
  db().prepare(query).run(...params);
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.settings.update',
    entityType: 'user',
    entityId: req.user?.userId
  });
  res.json({ success: true });
});

// Current User Profile Routes
profileRouter.post('/api/user/password', authenticateToken, (req: Request, res: Response) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Passwortdaten fehlen' });
  }

  const user = db().prepare('SELECT id, password_hash FROM users WHERE id = ?').get(req.user.userId) as { id: number; password_hash: string } | undefined;
  if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
    return res.status(400).json({ error: 'Aktuelles Passwort ist falsch' });
  }

  const passwordHash = bcrypt.hashSync(newPassword, 10);
  db().prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(passwordHash, req.user.userId);

  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.password.change',
    entityType: 'user',
    entityId: req.user?.userId
  });

  res.json({ success: true });
});

profileRouter.post('/api/user/2fa/setup', authenticateToken, (req: Request, res: Response) => {
  const secret = speakeasy.generateSecret({
    name: `LiVault:${req.user.username}`
  });

  QRCode.toDataURL(secret.otpauth_url || '', (err, dataUrl) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to generate QR code' });
    }
    res.json({
      secret: secret.base32,
      qrCode: dataUrl
    });
  });
});

profileRouter.post('/api/user/2fa/verify', authenticateToken, (req: Request, res: Response) => {
  const { token, secret } = req.body || {};
  if (!token || !secret) {
    return res.status(400).json({ error: 'Token oder Secret fehlt' });
  }

  const verified = speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token,
    window: 1
  });

  if (verified) {
    db().prepare('UPDATE users SET two_fa_secret = ?, two_fa_enabled = 1 WHERE id = ?')
      .run(secret, req.user.userId);
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'user.2fa.enable',
      entityType: 'user',
      entityId: req.user?.userId
    });
    res.json({ verified: true });
  } else {
    res.status(400).json({ verified: false, error: 'Invalid code' });
  }
});

profileRouter.post('/api/user/2fa/disable', authenticateToken, (req: Request, res: Response) => {
  db().prepare('UPDATE users SET two_fa_secret = NULL, two_fa_enabled = 0 WHERE id = ?')
    .run(req.user.userId);
  db().prepare('DELETE FROM user_backup_codes WHERE user_id = ?').run(req.user.userId);
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.2fa.disable',
    entityType: 'user',
    entityId: req.user?.userId
  });
  res.json({ success: true });
});

profileRouter.post('/api/user/2fa/backup', authenticateToken, (req: Request, res: Response) => {
  const codes: string[] = [];
  for (let i = 0; i < 8; i++) {
    const code = crypto.randomBytes(4).toString('hex');
    codes.push(code);
  }

  const transaction = db().transaction(() => {
    db().prepare('DELETE FROM user_backup_codes WHERE user_id = ?').run(req.user.userId);
    const stmt = db().prepare('INSERT INTO user_backup_codes (user_id, code_hash, used) VALUES (?, ?, 0)');
    codes.forEach(c => {
      const hash = bcrypt.hashSync(c, 10);
      stmt.run(req.user.userId, hash);
    });
  });
  transaction();

  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'user.2fa.backup',
    entityType: 'user',
    entityId: req.user?.userId
  });

  res.json({ codes });
});
