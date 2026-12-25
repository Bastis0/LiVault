// SHA-256 of attachment files. Sync clients verify every download against the
// hash and refuse attachments without one.
import { readAttachment, sha256Of } from '../attachment-files.js';
import { getDb } from '../database.js';
import { recordChange } from './changelog.js';

/**
 * Adds the hash to stored attachments that have none (web uploads up to server
 * 1.3.7, restored backups). Each one gets a changelog entry, otherwise devices
 * that already know the attachment would never learn the hash. Idempotent.
 * Returns the number of repaired attachments.
 */
export function applyMissingAttachmentHashes(): number {
  const db = getDb();
  const rows = db.prepare(
    "SELECT id, file_path FROM attachments WHERE (sha256 IS NULL OR sha256 = '') AND is_deleted = 0 AND file_path != ''"
  ).all() as { id: number; file_path: string }[];

  let repaired = 0;
  for (const row of rows) {
    try {
      const content = readAttachment(row.file_path);
      if (!content) throw new Error('file is missing');
      const sha256 = sha256Of(content);
      db.transaction(() => {
        // updated_at stays: the content did not change (last-write-wins).
        db.prepare('UPDATE attachments SET sha256 = ? WHERE id = ?').run(sha256, row.id);
        recordChange({ entityType: 'attachment', entityId: row.id });
      })();
      repaired++;
    } catch (err) {
      console.error(`Attachment ${row.id} has no hash:`, (err as Error).message);
    }
  }
  return repaired;
}
