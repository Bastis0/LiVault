// Find and merge licenses that share a license key (admin only).
// Must be mounted before licensesRouter: /duplicates would match /:id.
import { Router } from 'express';
import { authenticateToken, checkPermission } from '../auth.js';
import { logAudit } from '../audit.js';
import { getDb as db } from '../database.js';
import { recordChange, type LicenseRow } from '../sync/changelog.js';
import { LICENSE_FIELDS, deriveFieldValues, type LicenseFieldInput } from '../sync/licensing.js';
import { deviceList } from '../../src/shared/fields.js';

export const duplicatesRouter = Router();

// Duplicate Licenses (by license_key) - Admin only
duplicatesRouter.get('/api/licenses/duplicates', authenticateToken, checkPermission('users.manage'), (req, res) => {
  const groups = db().prepare(`
    SELECT license_key, COUNT(*) as cnt
    FROM licenses
    WHERE is_deleted = 0
      AND license_key IS NOT NULL
      AND TRIM(license_key) != ''
    GROUP BY license_key
    HAVING cnt > 1
    ORDER BY license_key
  `).all() as { license_key: string; cnt: number }[];

  const itemStmt = db().prepare(`
    SELECT id, description, product, registered_name, email, license_key, status, is_archived, created_at
    FROM licenses
    WHERE is_deleted = 0 AND license_key = ?
    ORDER BY created_at ASC
  `);

  const result = groups.map(g => ({
    license_key: g.license_key,
    items: itemStmt.all(g.license_key)
  }));

  res.json(result);
});

duplicatesRouter.post('/api/licenses/duplicates/merge', authenticateToken, checkPermission('users.manage'), (req, res) => {
  const { masterId, mergeIds } = req.body || {};
  if (!masterId || !Array.isArray(mergeIds) || mergeIds.length === 0) {
    return res.status(400).json({ error: 'Ungültige Daten' });
  }

  const uniqueMergeIds = Array.from(new Set(mergeIds.map(n => Number(n)).filter(n => Number.isFinite(n))));
  const master = db().prepare('SELECT * FROM licenses WHERE id = ? AND is_deleted = 0').get(masterId) as LicenseRow;
  if (!master) {
    return res.status(404).json({ error: 'Master-Lizenz nicht gefunden' });
  }
  if (!master.license_key || String(master.license_key).trim() === '') {
    return res.status(400).json({ error: 'Master-Lizenz hat keinen Lizenzschlüssel' });
  }

  const mergeList = uniqueMergeIds.filter(id => id !== Number(masterId));
  if (mergeList.length === 0) {
    return res.status(400).json({ error: 'Keine Duplikate ausgewählt' });
  }

  const placeholders = mergeList.map(() => '?').join(',');
  const others = db().prepare(`SELECT * FROM licenses WHERE id IN (${placeholders}) AND is_deleted = 0`).all(...mergeList) as LicenseRow[];
  if (others.length === 0) {
    return res.status(400).json({ error: 'Keine gültigen Duplikate gefunden' });
  }

  const allSameKey = others.every(o => String(o.license_key || '').trim() === String(master.license_key || '').trim());
  if (!allSameKey) {
    return res.status(400).json({ error: 'Duplikate müssen den gleichen Lizenzschlüssel haben' });
  }

  const isEmpty = (v: unknown) => v === null || typeof v === 'undefined' || String(v).trim() === '';

  // Belong together: a price must not get the currency or cycle of another entry.
  const priceFields = ['price_cents', 'currency', 'billing_cycle'];
  const single = LICENSE_FIELDS.filter(f =>
    !['two_fa_enabled', 'is_archived', 'expiry_date_norm', 'installed_on', ...priceFields].includes(f));

  const updated: LicenseRow = { ...master };
  others.forEach(o => {
    single.forEach(f => {
      if (isEmpty(updated[f]) && !isEmpty(o[f])) updated[f] = o[f];
    });
    if (isEmpty(updated.price_cents) && !isEmpty(o.price_cents)) priceFields.forEach(f => { updated[f] = o[f]; });
    if (o.two_fa_enabled === 1) updated.two_fa_enabled = 1;
    updated.installed_on = deviceList(`${updated.installed_on ?? ''}\n${o.installed_on ?? ''}`).join('\n');
  });

  const tx = db().transaction(() => {
    const values = deriveFieldValues(updated as LicenseFieldInput);
    db().prepare(`
      UPDATE licenses SET ${LICENSE_FIELDS.map(f => `${f} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(...LICENSE_FIELDS.map(f => values[f]), masterId);

    db().prepare(`UPDATE attachments SET license_id = ? WHERE license_id IN (${placeholders})`)
      .run(masterId, ...mergeList);

    // Tombstones for the removed duplicates, revision bump for the master:
    // without them sync clients would keep the merged entries forever.
    recordChange({ entityType: 'license', entityId: Number(masterId), changedBy: req.user?.userId });
    mergeList.forEach(mergeId => {
      recordChange({ entityType: 'license', entityId: Number(mergeId), deleted: true, changedBy: req.user?.userId });
    });
    db().prepare(`DELETE FROM licenses WHERE id IN (${placeholders})`).run(...mergeList);
  });

  tx();

  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: 'license.merge',
    entityType: 'license',
    entityId: Number(masterId),
    detailsJson: {
      mergedIds: mergeList
    }
  });

  res.json({ success: true });
});
