// Audit log: list, export, reset, retention (admin only).
import { Router } from 'express';
import type { Request } from 'express';
import { authenticateToken, checkPermission } from '../auth.js';
import { logAudit } from '../audit.js';
import { sendCsv, toCsv } from '../csv-export.js';
import { getDb as db } from '../database.js';
import { getSetting, setSetting } from '../settings.js';

export const auditRouter = Router();

// Row shape for the better-sqlite3 cast (`.all()`/`.get()` return `unknown`).
interface AuditRow {
  id: number;
  user_id: number | null;
  username: string | null;
  action: string;
  entity_type: string | null;
  entity_id: number | null;
  details: string | null;
  details_json: string | null;
  created_at: string;
}

const applyAuditRetention = () => {
  try {
    const days = Number(getSetting('audit_retention_days') ?? '0');
    if (!Number.isFinite(days) || days <= 0) return;
    db().prepare(`DELETE FROM audit_log WHERE created_at < datetime('now', ?)`)
      .run(`-${days} days`);
  } catch {
    // ignore retention errors
  }
};

/** SELECT for the filters shared by list and export. */
const buildAuditQuery = (req: Request, limit?: number) => {
  const { search, action, userOnly, days } = req.query as { search?: string; action?: string; userOnly?: string; days?: string };
  let query = 'SELECT * FROM audit_log';
  const params: unknown[] = [];
  const clauses: string[] = [];

  if (search) {
    clauses.push('(action LIKE ? OR username LIKE ? OR details LIKE ? OR entity_type LIKE ?)');
    const term = `%${search}%`;
    params.push(term, term, term, term);
  }

  if (action) {
    clauses.push('action = ?');
    params.push(action);
  }

  if (userOnly === 'true') {
    clauses.push('user_id = ?');
    params.push(req.user?.userId);
  }

  if (days) {
    const n = Number(days);
    if (Number.isFinite(n) && n > 0) {
      clauses.push("created_at >= datetime('now', ?)");
      params.push(`-${n} days`);
    }
  }

  if (clauses.length > 0) {
    query += ' WHERE ' + clauses.join(' AND ');
  }

  query += ' ORDER BY created_at DESC';
  if (limit) query += ` LIMIT ${limit}`;
  return { query, params };
};

// Audit Log (Admin only)
auditRouter.get('/api/audit-log', authenticateToken, checkPermission('users.manage'), (req, res) => {
  applyAuditRetention();
  const { query, params } = buildAuditQuery(req, 500);
  const logs = (db().prepare(query).all(...params) as AuditRow[]).map(l => ({
    ...l,
    details_json: l.details_json ? JSON.parse(l.details_json) : null
  }));
  res.json(logs);
});

auditRouter.get('/api/audit-log/actions', authenticateToken, checkPermission('users.manage'), (req, res) => {
  const actions = db().prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all() as { action: string }[];
  res.json(actions.map(a => a.action));
});

auditRouter.get('/api/audit-log/export', authenticateToken, checkPermission('users.manage'), (req, res) => {
  applyAuditRetention();
  const { format } = req.query as { format?: string };
  const { query, params } = buildAuditQuery(req);
  const logs = db().prepare(query).all(...params);

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    return res.send(JSON.stringify(logs));
  }

  sendCsv(res, 'audit-log.csv', toCsv([
    { id: 'created_at', title: 'Zeit' },
    { id: 'username', title: 'Benutzer' },
    { id: 'action', title: 'Aktion' },
    { id: 'entity_type', title: 'Typ' },
    { id: 'entity_id', title: 'ID' },
    { id: 'details', title: 'Details' }
  ], logs, ';'));
});

auditRouter.delete('/api/audit-log', authenticateToken, checkPermission('users.manage'), (req, res) => {
  db().prepare('DELETE FROM audit_log').run();
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'audit.reset'
  });
  res.json({ success: true });
});

auditRouter.get('/api/audit-log/retention', authenticateToken, checkPermission('users.manage'), (req, res) => {
  res.json({ days: Number(getSetting('audit_retention_days') ?? '0') });
});

auditRouter.post('/api/audit-log/retention', authenticateToken, checkPermission('users.manage'), (req, res) => {
  const { days } = req.body || {};
  const value = Number(days);
  if (!Number.isFinite(value) || value < 0) {
    return res.status(400).json({ error: 'Invalid days' });
  }
  setSetting('audit_retention_days', String(value));
  res.json({ success: true, days: value });
});
