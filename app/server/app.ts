// Express app: middleware and router mounting, without starting anything, so
// tests can import it. The routes live in routes/ (web API) and sync/
// (devices, sync, shares).
import express from 'express';
import cors from 'cors';
import * as fs from 'fs';
import { currentVersion } from './version.js';
import { authenticateToken } from './auth.js';
import { ALLOWED_ORIGINS, FRONTEND_DIR, FRONTEND_INDEX } from './config.js';
import { attachmentsRouter } from './routes/attachments.js';
import { auditRouter } from './routes/audit.js';
import { authRouter } from './routes/auth.js';
import { backupRouter } from './routes/backup.js';
import { csvRouter } from './routes/csv.js';
import { duplicatesRouter } from './routes/duplicates.js';
import { groupsRouter } from './routes/groups.js';
import { licensesRouter } from './routes/licenses.js';
import { mailRouter } from './routes/mail.js';
import { profileRouter } from './routes/profile.js';
import { usersRouter } from './routes/users.js';
import { devicesRouter } from './routes/devices.js';
import { directoryRouter } from './sync/directory.js';
import { syncRouter, deviceAuthRouter, webAttachmentsRouter } from './sync/routes.js';
import { sharesRouter } from './sync/shares.js';

export const app = express();

// Middleware
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.length === 0) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  }
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
// Express 5 leaves req.body undefined without a body; with an empty object the
// routes reach their own validation (400) instead of crashing (500).
app.use((req, _res, next) => {
  req.body ??= {};
  next();
});
// Static /uploads is DELETED (Phase 2, Task 1): files were reachable by
// anyone without a token. Downloads now go through GET /api/attachments/:id/file
// (authenticateToken plus the license ACL). The tombstone answers 404 so
// stale frontend links cannot fall into the SPA catch-all either.
app.use('/uploads', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Serve frontend build in production (SPA)
if (process.env.NODE_ENV === 'production' && fs.existsSync(FRONTEND_INDEX)) {
  app.use(express.static(FRONTEND_DIR, { index: false }));
  app.get(/.*/, (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(FRONTEND_INDEX);
  });
} else if (process.env.NODE_ENV === 'production') {
  console.warn(`Frontend build not found: ${FRONTEND_INDEX}`);
}

// Web API. These routers declare their full paths (/api/...) and check
// authentication per route, so they are mounted without a prefix.
app.use(auditRouter);
app.use(authRouter);
app.use(profileRouter);
app.use(mailRouter);
// Before licensesRouter: /api/licenses/duplicates would match /:id.
app.use(duplicatesRouter);

// Share/Visibility management (owner-or-admin; authenticated inside the
// router). Mounted before the :id routes; its path patterns
// ('/:id/shares', '/:id/visibility') do not shadow 'GET /:id'.
app.use('/api/licenses', sharesRouter);

// Sync API (Phase 1 Server-Sync). The sync paths (/api/sync) are disjoint
// from the license routes and POST /api/auth/device does not collide with
// /api/auth/login or /api/auth/me.
app.use('/api/auth/device', deviceAuthRouter);
app.use('/api/sync', syncRouter);

// Address book for the web share UI (share/visibility handlers live in
// sync/shares.ts, mounted below /api/licenses).
app.use('/api/directory', directoryRouter);

app.get('/api/version', authenticateToken, (_req, res) => {
  res.json(currentVersion());
});
// Authenticated attachment downloads (replaces /uploads).
app.use('/api/attachments', webAttachmentsRouter);

app.use(licensesRouter);
app.use(attachmentsRouter);
app.use(csvRouter);
app.use(backupRouter);
app.use(usersRouter);
app.use(devicesRouter);
app.use(groupsRouter);
