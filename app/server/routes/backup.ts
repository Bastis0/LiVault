// Database backup, auto-backup settings and restore.
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import * as crypto from 'crypto';
import * as path from 'path';
import { authenticateToken, checkPermission } from '../auth.js';
import { logAudit, maskOldAuditSecrets } from '../audit.js';
import { createBackup, exportBackup, getRetention, parseTime, retentionValue, runAutoBackup, type BackupResult } from '../backup.js';
import { BackupPassphraseError, decryptFile, isEncryptedBackup } from '../backup-crypto.js';
import { countPlainAttachments } from '../attachment-files.js';
import { autoBackupDir, uploadDir } from '../config.js';
import { isDatabaseEncrypted } from '../database.js';
import { lastEncryptionError } from '../db-file.js';
import {
  checkPassphrase, copyOffsite, offsiteState, savePassphrase, saveTarget, TARGET_IDS, testTarget, type TargetId
} from '../offsite/index.js';
import { OffsiteError } from '../offsite/store.js';
import { CertificateError } from '../offsite/webdav.js';
import { InvalidBackupError, restoreBackup } from '../restore.js';
import { getSetting, setSetting } from '../settings.js';
import { applyMissingAttachmentHashes } from '../sync/attachment-hash.js';
import { applyMissingChangelogBackfill } from '../sync/changelog.js';
import { repairExpiryDates } from '../sync/licensing.js';
import { discardUpload, uploadBackup } from '../upload.js';

export const backupRouter = Router();

const describe = (r: BackupResult) => `attachments:${r.attachments}` + (r.missing > 0 ? ` missing:${r.missing}` : '');

// Backup/Restore Routes
backupRouter.post('/api/backup', authenticateToken, checkPermission('backup.restore'), async (req, res) => {
  const localPath = path.join(uploadDir(), `backup-${crypto.randomUUID()}.db`);
  const exportPath = `${localPath}.lvbackup`;
  const cleanUp = () => [localPath, exportPath].forEach(file => discardUpload({ path: file }));
  let result: BackupResult;
  try {
    const passphrase = checkPassphrase(req.body?.passphrase);
    result = createBackup(localPath);
    await exportBackup(localPath, exportPath, passphrase);
  } catch (err) {
    cleanUp();
    if (err instanceof OffsiteError) return res.status(400).json({ error: err.message });
    console.error('backup failed:', (err as Error).message);
    return res.status(500).json({ error: 'Das Backup ist fehlgeschlagen.' });
  }

  res.setHeader('X-Backup-Missing-Files', String(result.missing));
  res.download(exportPath, `livault-backup-${new Date().toISOString().split('T')[0]}.lvbackup`, () => {
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'backup.create',
      details: describe(result)
    });
    cleanUp();
  });
});

// Auto-Backup Settings
backupRouter.get('/api/backup/auto', authenticateToken, checkPermission('backup.restore'), (req, res) => {
  const retention = getRetention();
  const settings = {
    enabled: getSetting('auto_backup_enabled') === '1',
    unit: getSetting('auto_backup_unit') || 'days',
    value: Number(getSetting('auto_backup_value') || '1'),
    time: getSetting('auto_backup_time') || '02:00',
    weekday: Number(getSetting('auto_backup_weekday') || '0'),
    keep: retention.last,
    keepDays: retention.days,
    keepWeeks: retention.weeks,
    keepMonths: retention.months,
    directory: autoBackupDir(),
    databaseEncrypted: isDatabaseEncrypted(),
    encryptionError: isDatabaseEncrypted() ? null : lastEncryptionError(),
    plainAttachments: countPlainAttachments()
  };
  res.json(settings);
});

backupRouter.post('/api/backup/auto', authenticateToken, checkPermission('backup.restore'), (req, res) => {
  const { enabled, unit, value, time, weekday, keep, keepDays, keepWeeks, keepMonths } = req.body || {};
  const normalizedUnit = ['hours', 'days', 'weekly'].includes(unit) ? unit : 'days';
  const normalizedValue = Math.max(1, Number(value || 1));
  // Values a client does not send stay as they are.
  const current = getRetention();
  const normalizedWeekday = Number.isFinite(Number(weekday)) ? Number(weekday) : 0;
  const normalizedTime = parseTime(time) ? time : '02:00';

  setSetting('auto_backup_enabled', enabled ? '1' : '0');
  setSetting('auto_backup_unit', normalizedUnit);
  setSetting('auto_backup_value', String(normalizedValue));
  setSetting('auto_backup_time', normalizedTime);
  setSetting('auto_backup_weekday', String(normalizedWeekday));
  setSetting('auto_backup_keep', String(retentionValue(keep, current.last, 1)));
  setSetting('auto_backup_keep_days', String(retentionValue(keepDays, current.days)));
  setSetting('auto_backup_keep_weeks', String(retentionValue(keepWeeks, current.weeks)));
  setSetting('auto_backup_keep_months', String(retentionValue(keepMonths, current.months)));

  res.json({ success: true });
});

backupRouter.post('/api/backup/auto/run', authenticateToken, checkPermission('backup.restore'), (req, res) => {
  try {
    const result = runAutoBackup();
    setSetting('auto_backup_last_run', new Date().toISOString());
    copyOffsite().catch(err => console.error('offsite backup failed:', (err as Error).message));
    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'backup.auto.run',
      details: describe(result)
    });
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    res.status(500).json({ error: (err as Error).message || 'Auto-backup failed' });
  }
});

// Encrypted copies on a NAS
const offsite = (handler: (req: Request, res: Response) => unknown): RequestHandler => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err instanceof CertificateError) return res.status(409).json({ error: err.message, fingerprint: err.fingerprint });
    if (err instanceof OffsiteError) return res.status(400).json({ error: err.message });
    console.error('offsite backup:', (err as Error).message);
    res.status(500).json({ error: 'Die NAS-Sicherung ist auf einen unerwarteten Fehler gelaufen.' });
  }
};

const targetId = (req: Request, res: Response): TargetId | undefined => {
  const id = TARGET_IDS.find(t => t === req.params.id);
  if (!id) res.status(404).json({ error: 'Unknown target' });
  return id;
};

const auditOffsite = (req: Request, action: string, details?: string) =>
  logAudit({ userId: req.user?.userId, username: req.user?.username, action, details });

backupRouter.get('/api/backup/offsite', authenticateToken, checkPermission('backup.restore'), offsite(async (_req, res) => {
  res.json(await offsiteState());
}));

// Before /:id, which would match it.
backupRouter.put('/api/backup/offsite/passphrase', authenticateToken, checkPermission('backup.restore'), offsite((req, res) => {
  savePassphrase(req.body.passphrase);
  auditOffsite(req, 'backup.offsite.passphrase');
  res.json({ success: true });
}));

backupRouter.put('/api/backup/offsite/:id', authenticateToken, checkPermission('backup.restore'), offsite((req, res) => {
  const id = targetId(req, res);
  if (!id) return;
  saveTarget(id, req.body);
  auditOffsite(req, 'backup.offsite.update', `${id}: ${req.body.enabled === true ? 'enabled' : 'disabled'}`);
  res.json({ success: true });
}));

backupRouter.post('/api/backup/offsite/:id/test', authenticateToken, checkPermission('backup.restore'), offsite(async (req, res) => {
  const id = targetId(req, res);
  if (!id) return;
  await testTarget(id, req.body);
  res.json({ success: true });
}));

// Answers at once, the client follows the progress through GET.
backupRouter.post('/api/backup/offsite/run', authenticateToken, checkPermission('backup.restore'), offsite((_req, res) => {
  copyOffsite().catch(err => console.error('offsite backup failed:', (err as Error).message));
  res.status(202).json({ success: true });
}));

backupRouter.post('/api/restore', authenticateToken, checkPermission('backup.restore'), uploadBackup.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const decrypted = `${req.file.path}.decrypted`;
  try {
    let source = req.file.path;
    let key: Buffer | undefined;
    if (isEncryptedBackup(source)) {
      if (!req.body.passphrase) throw new BackupPassphraseError('Diese Sicherung ist verschlüsselt. Bitte die Passphrase eingeben.');
      key = await decryptFile(source, decrypted, String(req.body.passphrase));
      source = decrypted;
    }
    const result = restoreBackup(source, key);

    // Same repairs as at startup, for backups from older servers.
    try {
      applyMissingChangelogBackfill();
      applyMissingAttachmentHashes();
      repairExpiryDates();
      maskOldAuditSecrets();
    } catch (err) {
      console.error('backfill after restore failed:', (err as Error).message);
    }

    logAudit({
      userId: req.user?.userId,
      username: req.user?.username,
      action: 'backup.restore',
      details: result.includesAttachments ? `attachments:${result.attachments}` : 'database only'
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof InvalidBackupError || err instanceof BackupPassphraseError) {
      return res.status(400).json({ error: err.message });
    }
    console.error('restore failed:', (err as Error).message);
    res.status(500).json({ error: 'Wiederherstellung fehlgeschlagen, die bisherigen Daten sind unverändert.' });
  } finally {
    discardUpload(req.file);
    discardUpload({ path: decrypted });
  }
});
