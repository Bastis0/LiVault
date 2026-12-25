import type { ServerApi } from './api.js';
import type { LocalRepository } from './repository.js';
import type { SqlStore } from './store.js';

export async function ensureAttachmentContent(
  deps: { store: SqlStore; repo: LocalRepository; api: ServerApi },
  uuid: string,
): Promise<Uint8Array> {
  const local = await deps.repo.getAttachmentContent(uuid);
  if (local !== null) return local;

  const expected = await deps.repo.getAttachmentSha256(uuid);
  if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) {
    throw new Error(`Attachment has no valid SHA-256: ${uuid}`);
  }

  const downloaded = await deps.api.downloadAttachment(uuid);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', downloaded as BufferSource));
  const actual = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expected.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for attachment ${uuid}`);
  }

  const saved = await deps.store.exec(
    `UPDATE attachments
     SET content = ?, content_synced = 1
     WHERE uuid = ? AND deleted = 0 AND content IS NULL AND sha256 = ?`,
    [downloaded, uuid, expected],
  );
  if (saved.changes > 0) return downloaded;

  // Another operation may have populated the cache while the request was in flight.
  const current = await deps.repo.getAttachmentContent(uuid);
  if (current !== null) return current;
  const remaining = await deps.store.query<{ sha256: string | null }>(
    'SELECT sha256 FROM attachments WHERE uuid = ? AND deleted = 0', [uuid],
  );
  if (remaining.length === 0) throw new Error(`Attachment not found: ${uuid}`);
  throw new Error(`Attachment metadata changed while downloading: ${uuid}`);
}
