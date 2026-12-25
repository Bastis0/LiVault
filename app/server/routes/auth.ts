// Web login (password, 2FA, rate limit) and the current user.
import { Router } from 'express';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { authenticateToken, JWT_SECRET, JWT_EXPIRES_IN } from '../auth.js';
import { logAudit } from '../audit.js';
import { getDb as db } from '../database.js';
import { createLoginRateLimiter } from '../login-limiter.js';
import { verifySecondFactor } from '../sync/devices.js';

export const authRouter = Router();

// Row shape for the better-sqlite3 cast (`.all()`/`.get()` return `unknown`).
interface UserRow {
  id: number;
  username: string;
  email: string | null;
  full_name: string | null;
  password_hash: string;
  is_admin: number;
  two_fa_enabled: number;
  two_fa_secret: string | null;
  [key: string]: unknown;
}

// Auth Routes
// Rate limiting for password-based logins (backlog fix, Phase 1): counts
// failed attempts per username + client ip; blocked keys get 429 + Retry-After.
const LOGIN_RATE_MAX_FAILURES = Number(process.env.LIVAULT_LOGIN_MAX_FAILURES || '10');
const LOGIN_RATE_WINDOW_MS = Number(process.env.LIVAULT_LOGIN_WINDOW_MINUTES || '15') * 60 * 1000;
const loginRateLimiter = createLoginRateLimiter({
  maxFailures: Number.isFinite(LOGIN_RATE_MAX_FAILURES) && LOGIN_RATE_MAX_FAILURES > 0 ? LOGIN_RATE_MAX_FAILURES : 10,
  windowMs: Number.isFinite(LOGIN_RATE_WINDOW_MS) && LOGIN_RATE_WINDOW_MS > 0 ? LOGIN_RATE_WINDOW_MS : 15 * 60 * 1000
});

authRouter.post('/api/auth/login', (req, res) => {
  const { username, password, token: twoFAToken } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Username and password required' });
  }
  const key = `${String(username ?? '').toLowerCase()}@${req.ip || 'unknown'}`;
  if (loginRateLimiter.isBlocked(key)) {
    const retrySeconds = Math.ceil(loginRateLimiter.retryAfterMs(key) / 1000);
    res.set('Retry-After', String(retrySeconds));
    return res.status(429).json({ error: `Too many failed login attempts, try again in ${retrySeconds}s` });
  }
  
  const user = db().prepare('SELECT * FROM users WHERE username = ? AND is_active = 1').get(username) as UserRow | undefined;
  
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    loginRateLimiter.recordFailure(key);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  if (user.two_fa_enabled === 1) {
    if (!twoFAToken) {
      return res.status(401).json({ error: '2FA required', requires2fa: true });
    }
    // Same rule as device registration: TOTP first (window 1, as before),
    // then the unused backup codes as fallback.
    try {
      verifySecondFactor(user, twoFAToken, 1);
    } catch {
      loginRateLimiter.recordFailure(key);
      return res.status(401).json({ error: 'Invalid 2FA code', requires2fa: true });
    }
  }

  loginRateLimiter.recordSuccess(key);

  const token = jwt.sign(
    { userId: user.id, username: user.username, isAdmin: user.is_admin },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );

  logAudit({
    userId: user.id,
    username: user.username,
    action: 'auth.login',
    entityType: 'user',
    entityId: user.id
  });

  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      fullName: user.full_name,
      isAdmin: user.is_admin
    }
  });
});

authRouter.get('/api/auth/me', authenticateToken, (req: Request, res: Response) => {
  const user = db().prepare('SELECT id, username, email, full_name, is_admin, is_active, two_fa_enabled, preview_width, copy_enabled, design FROM users WHERE id = ?')
    .get(req.user.userId);
  res.json(user);
});
