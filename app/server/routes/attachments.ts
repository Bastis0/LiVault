// Attachment upload and deletion. Downloads: webAttachmentsRouter in
// sync/routes.ts.
import { Router } from 'express';
import * as fs from 'fs';
import { authenticateToken, checkPermission } from '../auth.js';
import { logAudit } from '../audit.js';
import { storedUploadPath } from '../config.js';
import { newAttachmentName, sha256Of, writeAttachment } from '../attachment-files.js';
import { getDb as db } from '../database.js';
import { sendError } from '../errors.js';
import { getAclUser, canRead, canEdit } from '../sync/acl.js';
import { recordChange, type LicenseRow } from '../sync/changelog.js';
import { discardUpload, upload } from '../upload.js';

export const attachmentsRouter = Router();

// Attachment Routes
attachmentsRouter.post('/api/licenses/:id/attachments', authenticateToken, checkPermission('licenses.edit'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  let stored: string | null = null;
  try {
    const actor = getAclUser(req.user?.userId);
    const licenseId = Number(req.params.id);
    const parent = db().prepare('SELECT * FROM licenses WHERE id = ?').get(licenseId) as LicenseRow | undefined;
    if (!parent || !canRead(actor, parent)) {
      return res.status(404).json({ error: 'License not found' });
    }
    if (!canEdit(actor, parent)) {
      return res.status(403).json({ error: 'Not allowed to edit this license' });
    }

    const file = req.file;
    const name = newAttachmentName(file.originalname);
    stored = storedUploadPath(name);
    writeAttachment(name, file.buffer);
    const attachmentId = db().transaction(() => {
      const result = db().prepare(`
        INSERT INTO attachments (license_id, filename, original_name, file_path, file_size, mime_type, sha256, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `).run(
        licenseId,
        name,
        file.originalname,
        name,
        file.size,
        file.mimetype,
        sha256Of(file.buffer)
      );
      const id = Number(result.lastInsertRowid);
      // uuid + changelog entry (attachment revisions are changelog-only)
      recordChange({ entityType: 'attachment', entityId: id, changedBy: actor.userId });
      return id;
    })();
    stored = null;

    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'attachment.upload',
      entityType: 'attachment',
      entityId: attachmentId,
      details: req.file?.originalname
    });

    res.status(201).json({ id: attachmentId });
  } catch (err: unknown) {
    // Written, but no attachment points to it.
    if (stored) discardUpload({ path: stored });
    sendError(res, err);
  }
});

attachmentsRouter.delete('/api/attachments/:id', authenticateToken, checkPermission('licenses.edit'), (req, res) => {
  try {
    const actor = getAclUser(req.user?.userId);
    const attachmentId = Number(req.params.id);
    const attachment = db().prepare('SELECT file_path, license_id FROM attachments WHERE id = ?').get(attachmentId) as { file_path: string; license_id: number } | undefined;
    if (attachment) {
      const parent = db().prepare('SELECT * FROM licenses WHERE id = ?').get(attachment.license_id) as LicenseRow | undefined;
      if (!parent || !canRead(actor, parent)) {
        return res.status(404).json({ error: 'License not found' });
      }
      if (!canEdit(actor, parent)) {
        return res.status(403).json({ error: 'Not allowed to edit this license' });
      }
      const fullPath = storedUploadPath(attachment.file_path);
      if (fullPath && fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
      // Tombstone so sync clients drop the attachment
      recordChange({ entityType: 'attachment', entityId: attachmentId, deleted: true, changedBy: actor.userId });
      db().prepare('DELETE FROM attachments WHERE id = ?').run(attachmentId);
    }
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'attachment.delete',
      entityType: 'attachment',
      entityId: Number(req.params.id)
    });
    res.json({ success: true });
  } catch (err: unknown) {
    sendError(res, err);
  }
});
