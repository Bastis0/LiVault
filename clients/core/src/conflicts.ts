import type { SqlStore } from './store.js';
import type { LocalRepository } from './repository.js';
import type { LicenseFields } from './types.js';

export interface ConflictRecord {
  id: number;
  license_uuid: string;
  created_at: string;
  dropped: Record<string, { local: unknown; server: unknown }>;
  kind?: 'server-deleted';
}

interface ConflictRow {
  id: number;
  license_uuid: string;
  dropped_json: string;
  created_at: string;
}

export const SERVER_DELETED_CONFLICT_KEY = '$server_deleted';

export function isServerDeletedConflictJson(value: string): boolean {
  try {
    const parsed = JSON.parse(value);
    return !!parsed && typeof parsed === 'object' && SERVER_DELETED_CONFLICT_KEY in parsed;
  } catch {
    return false;
  }
}

function toRecord(r: ConflictRow): ConflictRecord {
  let dropped: ConflictRecord['dropped'] = {};
  try {
    dropped = JSON.parse(r.dropped_json);
  } catch {
    // a damaged record still lists, with no field detail
  }
  if (isServerDeletedConflictJson(r.dropped_json)) {
    return { id: r.id, license_uuid: r.license_uuid, created_at: r.created_at, dropped: {}, kind: 'server-deleted' };
  }
  return { id: r.id, license_uuid: r.license_uuid, created_at: r.created_at, dropped };
}

/** Local values the server version overruled; the user decides whether to keep them. */
export class ConflictService {
  constructor(private readonly store: SqlStore, private readonly repo: LocalRepository) {}

  async list(): Promise<ConflictRecord[]> {
    const rows = await this.store.query<ConflictRow>('SELECT * FROM conflicts ORDER BY id');
    return rows.map(toRecord);
  }

  /**
   * reapply: writes the local values of the dropped fields again (new dirty entry on top of the
   * server base), then removes the record. dismiss: removes the record. Unknown ids are ignored.
   * If reapply fails (e.g. the license is gone) the record stays, so nothing is lost silently.
   */
  async resolve(id: number, action: 'reapply' | 'dismiss' | 'discard'): Promise<void> {
    await this.store.transaction(async () => {
      const rows = await this.store.query<ConflictRow>('SELECT * FROM conflicts WHERE id = ?', [id]);
      if (rows.length === 0) return;
      const rec = toRecord(rows[0]);
      if (rec.kind === 'server-deleted') {
        if (action !== 'discard') {
          throw new Error(action === 'reapply'
            ? 'Restore this license on the server before syncing its retained local data'
            : 'Use discard to permanently remove this retained license and its attachments');
        }
        await this.store.exec('DELETE FROM attachments WHERE license_uuid = ?', [rec.license_uuid]);
        await this.store.exec('DELETE FROM licenses WHERE uuid = ?', [rec.license_uuid]);
        await this.store.exec('DELETE FROM conflicts WHERE license_uuid = ?', [rec.license_uuid]);
        return;
      }
      if (action === 'discard') throw new Error('Discard is only valid for a server-deleted license conflict');
      if (action === 'reapply') {
        const fields: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec.dropped)) fields[k] = v.local ?? null;
        if (Object.keys(fields).length > 0) await this.repo.updateLicense(rec.license_uuid, fields as LicenseFields);
      }
      await this.store.exec('DELETE FROM conflicts WHERE id = ?', [id]);
    });
  }
}
