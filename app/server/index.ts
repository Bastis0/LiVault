// Entry point: prepares directories and the database, then starts the app
// (app.ts) and the recurring maintenance.
import { app } from './app.js';
import { maskOldAuditSecrets } from './audit.js';
import { encryptStoredAttachments } from './attachment-files.js';
import { initDatabase } from './database.js';
import { initAutoBackupSettings, startAutoBackupScheduler } from './backup.js';
import { startOffsiteScheduler } from './offsite/index.js';
import { startReminderScheduler } from './mail/reminders.js';
import { autoBackupDir, PORT, uploadDir, ensureDir } from './config.js';
import { applyChangelogRetention, applyMissingChangelogBackfill } from './sync/changelog.js';
import { expireDevices } from './sync/device-policy.js';
import { applyMissingAttachmentHashes } from './sync/attachment-hash.js';
import { repairExpiryDates } from './sync/licensing.js';

ensureDir(uploadDir());
ensureDir(autoBackupDir());

// Initialize database and start server
initDatabase();
initAutoBackupSettings();

// Repairs for entries and log rows written by older versions; both do nothing on a clean database.
try {
  const dates = repairExpiryDates();
  if (dates > 0) console.log(`expiry dates: ${dates} derived date(s) corrected`);
  const masked = maskOldAuditSecrets();
  if (masked > 0) console.log(`audit log: secrets masked in ${masked} row(s)`);
} catch (err) {
  console.error('data repair failed:', err);
}

// Before the first request, so no upload or download meets a file in between.
try {
  const files = encryptStoredAttachments();
  if (files.encrypted > 0) console.log(`attachments: ${files.encrypted} file(s) encrypted`);
} catch (err) {
  console.error('attachment encryption failed:', (err as Error).message);
}

startAutoBackupScheduler();
startOffsiteScheduler();
startReminderScheduler();

app.listen(PORT, (err?: Error) => {
  // Express 5 reports a failed start here, e.g. a port in use. Without exiting,
  // the timers would keep a server alive that nobody can reach.
  if (err) {
    console.error(`LiVault startet nicht: Port ${PORT} ist nicht verfügbar (${(err as NodeJS.ErrnoException).code ?? err.message}).`);
    process.exit(1);
  }
  console.log(`Server running on port ${PORT}`);
  // sync_changelog retention (backlog fix, Phase 1): default 90 days,
  // disabled with LIVAULT_SYNC_RETENTION_DAYS=0. Runs once at startup and
  // then daily; a failing run must never take the server down.
  // One-time repair, idempotent: stock licenses from before the sync era have no changelog
  // row, so no device could ever pull them. Runs before the retention run.
  try {
    const bf = applyMissingChangelogBackfill();
    if (bf.licenses + bf.attachments > 0) {
      console.log(`sync_changelog backfill: ${bf.licenses} license(s), ${bf.attachments} attachment(s) now visible to sync clients`);
    }
  } catch (err) {
    console.error('sync_changelog backfill failed:', err);
  }
  try {
    const repaired = applyMissingAttachmentHashes();
    if (repaired > 0) console.log(`attachment hashes: ${repaired} added, sync clients can download these files now`);
  } catch (err) {
    console.error('attachment hash backfill failed:', err);
  }
  const runExpiry = () => {
    try {
      const expired = expireDevices();
      if (expired > 0) console.log(`device expiry: ${expired} device(s) without contact removed`);
    } catch (err) {
      console.error('device expiry failed:', err);
    }
  };
  runExpiry();
  setInterval(runExpiry, 60 * 60 * 1000).unref();
  const retentionDays = Number(process.env.LIVAULT_SYNC_RETENTION_DAYS ?? '90');
  if (Number.isFinite(retentionDays) && retentionDays > 0) {
    const runRetention = () => {
      try {
        const result = applyChangelogRetention({ days: retentionDays });
        if (result.deleted > 0) {
          console.log(
            `sync_changelog retention: removed ${result.deleted} entries ` +
            `(cursor floor ${result.cursorFloor}, ${result.cursorsReset} device(s) reset for resync)`
          );
        }
      } catch (err) {
        console.error('sync_changelog retention failed:', err);
      }
    };
    runRetention();
    const timer = setInterval(runRetention, 24 * 60 * 60 * 1000);
    timer.unref();
  }
});
