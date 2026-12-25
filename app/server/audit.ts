// Audit-trail writer for the LiVault server (web API and sync pipeline).
//
// Extracted verbatim from index.ts so both the web routes and the sync
// push handler write one audit schema: every merge decision of the sync
// pipeline lands in audit_log here next to the web-path entries.
import { getDb } from './database.js';

export const logAudit = (payload: {
  userId?: number;
  username?: string;
  action: string;
  entityType?: string;
  entityId?: number;
  details?: string;
  detailsJson?: unknown;
}) => {
  try {
    getDb().prepare(`
      INSERT INTO audit_log (user_id, username, action, entity_type, entity_id, details, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      payload.userId ?? null,
      payload.username ?? null,
      payload.action,
      payload.entityType ?? null,
      payload.entityId ?? null,
      payload.details ?? null,
      payload.detailsJson ? JSON.stringify(payload.detailsJson) : null
    );
  } catch {
    // ignore audit errors
  }
};

/** Stands for a secret value in the log. */
export const AUDIT_MASK = '••••';
const SECRET_LABELS = ['Lizenzschlüssel', 'Zusätzlicher Schlüssel', 'Kennwort'];

/** Versions up to 1.6.4 logged keys and passwords in plain text. Returns the number of masked rows. */
export function maskOldAuditSecrets(): number {
  const db = getDb();
  const rows = db.prepare("SELECT id, details_json FROM audit_log WHERE action IN ('license.update', 'license.merge') AND details_json IS NOT NULL")
    .all() as { id: number; details_json: string }[];
  const update = db.prepare('UPDATE audit_log SET details_json = ? WHERE id = ?');
  const mask = (value: unknown) => (String(value ?? '') === '' ? '' : AUDIT_MASK);
  return db.transaction(() => {
    let masked = 0;
    for (const row of rows) {
      let details: unknown;
      try { details = JSON.parse(row.details_json); } catch { continue; }
      if (Array.isArray(details)) {
        details = details.map((c) => (SECRET_LABELS.includes(c?.field) ? { ...c, from: mask(c.from), to: mask(c.to) } : c));
      } else if (details && typeof details === 'object') {
        details = { ...details, licenseKey: undefined };
      }
      const next = JSON.stringify(details);
      if (next === row.details_json) continue;
      update.run(next, row.id);
      masked++;
    }
    return masked;
  })();
}
