// Licenses: list, create, edit, trash, archive, bulk edit, suggestions.
import { Router } from 'express';
import type { Request } from 'express';
import * as fs from 'fs';
import { authenticateToken, checkPermission, hasPermission } from '../auth.js';
import { logAudit } from '../audit.js';
import { storedUploadPath } from '../config.js';
import { getDb as db } from '../database.js';
import { sendError } from '../errors.js';
import { getAclUser, canRead, canEdit } from '../sync/acl.js';
import { recordChange, type LicenseRow } from '../sync/changelog.js';
import { createLicense, updateLicense, deleteLicense, mayDeleteLicense, listVisibleLicenses, listOverview, getVisibleLicense, listVisibleValues, updateLicensesBulk, BULK_FIELDS, type LicenseFieldInput, requireEditableLicense } from '../sync/licensing.js';

export const licensesRouter = Router();

/** Deletes the attachment files of a license from disk (rows cascade). */
const removeAttachmentFiles = (licenseId: number) => {
  const attachments = db().prepare('SELECT file_path FROM attachments WHERE license_id = ?').all(licenseId) as { file_path: string }[];
  attachments.forEach(att => {
    const fullPath = storedUploadPath(att.file_path);
    if (fullPath && fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  });
};

// License Routes
licensesRouter.get('/api/licenses', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  const { search, category, status, view } = req.query as { search?: string; category?: string; status?: string; view?: string };

  try {
    const licenses = listVisibleLicenses(getAclUser(req.user?.userId), { search, category, status, view });
    res.json(licenses);
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// Not below /api/licenses: /:id would match it.
licensesRouter.get('/api/overview', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  res.json(listOverview(getAclUser(req.user.userId)));
});

licensesRouter.get('/api/licenses/:id', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  try {
    const license = getVisibleLicense(getAclUser(req.user?.userId), Number(req.params.id));

    // Get attachments (tombstoned attachments stay hidden; is_deleted is
    // NOT NULL DEFAULT 0 since the sync migration).
    const attachments = db().prepare("SELECT id, filename, original_name, file_size, created_at FROM attachments WHERE license_id = ? AND is_deleted = 0")
      .all(req.params.id);

    res.json({ ...license, attachments });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

licensesRouter.post('/api/licenses', authenticateToken, checkPermission('licenses.create'), (req, res) => {
  if (!req.body.description) {
    return res.status(400).json({ error: 'Description required' });
  }

  try {
    const actor = getAclUser(req.user?.userId);
    const { id, uuid } = createLicense(req.body, actor);

    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.create',
      entityType: 'license',
      entityId: id,
      details: req.body?.description || '',
      detailsJson: { uuid }
    });

    res.status(201).json({ id, uuid, revision: 1 });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

licensesRouter.put('/api/licenses/:id', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  try {
    const actor = getAclUser(req.user?.userId);
    const { revision, changes } = updateLicense(Number(req.params.id), req.body || {}, actor);

    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.update',
      entityType: 'license',
      entityId: Number(req.params.id),
      details: changes.length > 0 ? 'updated' : (req.body?.description || ''),
      detailsJson: changes.length > 0 ? changes : undefined
    });

    res.json({ success: true, revision });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

const requireLicenseEdit = (req: Request) => {
  const actor = getAclUser(req.user?.userId);
  const id = Number(req.params.id);
  const { license } = requireEditableLicense(id, actor);
  return { actor, id, license };
};

licensesRouter.post('/api/licenses/:id/restore', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  try {
    const { actor, id } = requireLicenseEdit(req);
    db().transaction(() => {
      db().prepare('UPDATE licenses SET is_deleted = 0 WHERE id = ?').run(id);
      recordChange({ entityType: 'license', entityId: id, changedBy: actor.userId });
      // Apps removed the attachments together with the entry and need them announced again.
      const files = db().prepare('SELECT id FROM attachments WHERE license_id = ? AND is_deleted = 0').all(id) as { id: number }[];
      for (const file of files) recordChange({ entityType: 'attachment', entityId: file.id, changedBy: actor.userId });
    })();
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.restore',
      entityType: 'license',
      entityId: id
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

licensesRouter.post('/api/licenses/:id/archive', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  try {
    const { actor, id } = requireLicenseEdit(req);
    db().prepare('UPDATE licenses SET is_archived = 1 WHERE id = ? AND is_deleted = 0').run(id);
    recordChange({ entityType: 'license', entityId: id, changedBy: actor.userId });
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.archive',
      entityType: 'license',
      entityId: id
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

licensesRouter.post('/api/licenses/:id/unarchive', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  try {
    const { actor, id } = requireLicenseEdit(req);
    db().prepare('UPDATE licenses SET is_archived = 0 WHERE id = ? AND is_deleted = 0').run(id);
    recordChange({ entityType: 'license', entityId: id, changedBy: actor.userId });
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.unarchive',
      entityType: 'license',
      entityId: id
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

licensesRouter.post('/api/licenses/archive', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  const { ids, archived } = req.body as { ids?: number[]; archived?: boolean };
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'IDs required' });
  }
  const value = archived ? 1 : 0;
  const actor = getAclUser(req.user?.userId);
  const stmt = db().prepare('UPDATE licenses SET is_archived = ? WHERE id = ? AND is_deleted = 0');

  let processed = 0;
  const transaction = db().transaction((licenseIds) => {
    for (const id of licenseIds) {
      const license = db().prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
      // Invisible or uneditable entries are skipped (they were not part
      // of the actor's visible list anyway).
      if (!license || !canRead(actor, license) || !canEdit(actor, license)) continue;
      stmt.run(value, id);
      recordChange({ entityType: 'license', entityId: id, changedBy: actor.userId });
      processed++;
    }
  });
  transaction(ids);
  logAudit({
    userId: req.user?.userId,
    username: req.user?.username,
    action: archived ? 'license.archive.bulk' : 'license.unarchive.bulk',
    entityType: 'license',
    details: `count=${processed}`
  });
  res.json({ success: true, count: processed });
});

licensesRouter.post('/api/licenses/bulk-edit', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  const { ids, fields } = (req.body ?? {}) as { ids?: unknown; fields?: Record<string, unknown> };
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => Number.isInteger(id))) {
    return res.status(400).json({ error: 'Keine Einträge angegeben' });
  }
  const names = fields && typeof fields === 'object' ? Object.keys(fields) : [];
  const allowed = names.length > 0 && names.every(name =>
    (BULK_FIELDS as readonly string[]).includes(name) && typeof fields?.[name] === 'string');
  if (!allowed) return res.status(400).json({ error: 'Nur Hersteller, Kategorie und Lizenzart lassen sich gemeinsam ändern' });

  try {
    const count = updateLicensesBulk(ids as number[], fields as LicenseFieldInput, getAclUser(req.user?.userId));
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.update.bulk',
      entityType: 'license',
      details: `count=${count}`,
      detailsJson: fields
    });
    res.json({ success: true, count, skipped: new Set(ids).size - count });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// The role gate (licenses.delete) is checked per entry via mayDeleteLicense: owners may always
// delete their own entries, everyone else needs the role (admins pass via the admin bypass).
licensesRouter.post('/api/licenses/bulk-delete', authenticateToken, (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Keine IDs angegeben.' });
  }

  const actor = getAclUser(req.user?.userId);
  const deleteStmt = db().prepare('DELETE FROM licenses WHERE id = ?');
  const softDeleteStmt = db().prepare('UPDATE licenses SET is_deleted = 1 WHERE id = ?');

  let processed = 0;
  const transaction = db().transaction((licenseIds) => {
    for (const id of licenseIds) {
      const license = db().prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
      if (!license || !canRead(actor, license) || !canEdit(actor, license)) continue;
      if (!mayDeleteLicense(actor, Number(id))) continue;

      recordChange({
        entityType: 'license',
        entityId: Number(id),
        deleted: true,
        changedBy: actor.userId
      });

      if (license.is_deleted === 1) {
        // Endgültig löschen (inkl. Anhänge)
        removeAttachmentFiles(id);
        deleteStmt.run(id);
      } else {
        // In Papierkorb verschieben
        softDeleteStmt.run(id);
      }
      processed++;
    }
  });

  try {
    transaction(ids);
    // Nothing deleted and the role is missing: same answer the old route-level gate gave.
    if (processed === 0 && !hasPermission(actor.userId, 'licenses.delete')) {
      return res.status(403).json({ error: 'Permission denied' });
    }
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.delete.bulk',
      entityType: 'license',
      details: `count=${processed}`
    });
    res.json({ success: true, count: processed });
  } catch (err: unknown) {
    res.status(500).json({ error: (err as Error).message });
  }
});

licensesRouter.delete('/api/licenses/:id', authenticateToken, (req, res) => {
  try {
    const actor = getAclUser(req.user?.userId);
    const id = Number(req.params.id);
    const license = db().prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;

    if (!license || !canRead(actor, license)) {
      return res.status(404).json({ error: 'License not found' });
    }

    // Role gate with owner exception (replaces the former route-level licenses.delete check).
    if (!mayDeleteLicense(actor, id)) {
      return res.status(403).json({ error: 'Permission denied' });
    }

    if (license.is_deleted === 0) {
      // Soft delete (tombstone), row stays restorable
      const { revision } = deleteLicense(id, actor);
      logAudit({
        userId: req.user?.userId,
        username: req.user?.username,
        action: 'license.trash',
        entityType: 'license',
        entityId: id
      });
      return res.json({ success: true, message: 'Moved to trash', revision });
    }

    // Permanent delete (second call on a trashed entry)
    if (!canEdit(actor, license)) {
      return res.status(403).json({ error: 'Not allowed to edit this license' });
    }

    // Delete attachments first
    removeAttachmentFiles(id);

    // Final tombstone so sync clients learn the entity is gone for good
    recordChange({ entityType: 'license', entityId: id, deleted: true, changedBy: actor.userId });
    db().prepare('DELETE FROM licenses WHERE id = ?').run(id);

    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'license.delete',
      entityType: 'license',
      entityId: id
    });
    res.json({ success: true, message: 'Permanently deleted' });
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// Suggestions: values of VISIBLE licenses only (private foreign entries excluded)
licensesRouter.get('/api/categories', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  res.json(listVisibleValues(getAclUser(req.user?.userId), 'category'));
});

licensesRouter.get('/api/vendors', authenticateToken, checkPermission('licenses.view'), (req, res) => {
  res.json(listVisibleValues(getAclUser(req.user?.userId), 'vendor'));
});
