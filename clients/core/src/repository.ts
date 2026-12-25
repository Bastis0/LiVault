import type { SqlStore, SqlValue } from './store.js';
import { LICENSE_FIELDS, type LicenseFields } from './types.js';

export type LocalLicense = {
  uuid: string;
  server_id: number | null;
  base_revision: number;
  dirty: 0 | 1;
  deleted: 0 | 1;
  changed_at: string | null;
  owner_user_id: number | null;
  visibility: string | null;
  created_at: string | null;
  updated_at: string | null;
} & LicenseFields;

export type LicenseOverview = { uuid: string } & Pick<LicenseFields,
  'expiry_date' | 'expiry_date_norm' | 'is_archived' | 'license_type' | 'price_cents' | 'currency' | 'billing_cycle' |
  'purchase_date' | 'category' | 'vendor'>;

export interface LocalAttachment {
  uuid: string;
  license_uuid: string | null;
  original_name: string;
  file_size: number | null;
  mime_type: string | null;
  sha256: string | null;
  has_content: boolean;
  content_synced: boolean;
  dirty: boolean;
  deleted: boolean;
}

interface AttachmentRow {
  uuid: string;
  license_uuid: string | null;
  original_name: string;
  file_size: number | null;
  mime_type: string | null;
  sha256: string | null;
  has_content: number;
  content_synced: number;
  dirty: number;
  deleted: number;
}

const ATTACHMENT_COLUMNS =
  'uuid, license_uuid, original_name, file_size, mime_type, sha256, ' +
  '(content IS NOT NULL) AS has_content, content_synced, dirty, deleted';

/** Same fields as on the server, see SEARCH_FIELDS in app/server/sync/licensing.ts. */
const SEARCH_FIELDS = [
  'description', 'product', 'vendor', 'license_key', 'additional_key', 'registered_name', 'category', 'notes',
  'order_number', 'installed_on',
];
const KNOWN_FIELDS: ReadonlySet<string> = new Set(LICENSE_FIELDS);

function toAttachment(r: AttachmentRow): LocalAttachment {
  return {
    uuid: r.uuid,
    license_uuid: r.license_uuid,
    original_name: r.original_name,
    file_size: r.file_size,
    mime_type: r.mime_type,
    sha256: r.sha256,
    has_content: !!r.has_content,
    content_synced: !!r.content_synced,
    dirty: !!r.dirty,
    deleted: !!r.deleted,
  };
}

function newUuid(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Rejects keys that are not license fields (error names the key); returns the keys with a value. */
function checkFields(fields: LicenseFields): string[] {
  const keys = Object.keys(fields);
  for (const k of keys) {
    if (!KNOWN_FIELDS.has(k)) throw new Error(`Unknown license field: ${k}`);
  }
  // undefined means "not given": skipped, whereas an explicit null clears the field.
  return keys.filter((k) => fields[k as keyof LicenseFields] !== undefined);
}

/** Escapes LIKE wildcards so user input is matched literally (used with ESCAPE '\'). */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export class LocalRepository {
  private readonly now: () => Date;

  constructor(private readonly store: SqlStore, opts?: { now?: () => Date }) {
    this.now = opts?.now ?? (() => new Date());
  }

  private ts(): string {
    return this.now().toISOString();
  }

  async createLicense(fields: LicenseFields): Promise<LocalLicense> {
    const keys = checkFields(fields);
    const uuid = newUuid();
    const cols = ['uuid', 'base_revision', 'dirty', 'deleted', 'changed_at', ...keys];
    const params: SqlValue[] = [uuid, 0, 1, 0, this.ts(), ...keys.map((k) => fields[k as keyof LicenseFields] ?? null)];
    await this.store.exec(
      `INSERT INTO licenses (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      params,
    );
    return (await this.getLicense(uuid))!;
  }

  async updateLicense(uuid: string, fields: LicenseFields): Promise<LocalLicense> {
    const keys = checkFields(fields);
    const sets = ['dirty = 1', 'changed_at = ?', ...keys.map((k) => `${k} = ?`)];
    const params: SqlValue[] = [this.ts(), ...keys.map((k) => fields[k as keyof LicenseFields] ?? null), uuid];
    const r = await this.store.exec(`UPDATE licenses SET ${sets.join(', ')} WHERE uuid = ? AND deleted = 0`, params);
    if (r.changes === 0) throw new Error(`License not found: ${uuid}`);
    return (await this.getLicense(uuid))!;
  }

  /** Idempotent: an unknown or already deleted uuid is silently ignored. */
  async deleteLicense(uuid: string): Promise<void> {
    await this.store.transaction(async () => {
      const rows = await this.store.query<{ server_id: number | null; base_revision: number }>(
        'SELECT server_id, base_revision FROM licenses WHERE uuid = ? AND deleted = 0', [uuid]);
      if (rows.length === 0) return;
      const neverSynced = rows[0].server_id === null && rows[0].base_revision === 0;
      if (neverSynced) {
        await this.store.exec('DELETE FROM attachments WHERE license_uuid = ?', [uuid]);
        await this.store.exec('DELETE FROM licenses WHERE uuid = ?', [uuid]);
        return;
      }
      // Attachments that never reached the server vanish; synced ones get tombstones.
      await this.store.exec('DELETE FROM attachments WHERE license_uuid = ? AND base_revision = 0', [uuid]);
      await this.store.exec(
        'UPDATE attachments SET deleted = 1, dirty = 1, changed_at = ? WHERE license_uuid = ?', [this.ts(), uuid]);
      await this.store.exec(
        'UPDATE licenses SET deleted = 1, dirty = 1, changed_at = ? WHERE uuid = ?', [this.ts(), uuid]);
    });
  }

  async getLicense(uuid: string): Promise<LocalLicense | null> {
    const rows = await this.store.query<LocalLicense>(
      'SELECT * FROM licenses WHERE uuid = ? AND deleted = 0', [uuid]);
    return rows[0] ?? null;
  }

  /**
   * 'trash' always returns []: deleted rows are only tombstones locally and the
   * server-side trash is not mirrored. SQLite LIKE folds case for ASCII only.
   */
  async listLicenses(opts?: { search?: string; view?: 'active' | 'trash' | 'archive' }): Promise<LocalLicense[]> {
    const view = opts?.view ?? 'active';
    if (view === 'trash') return [];
    const where = ['deleted = 0', view === 'archive' ? 'COALESCE(is_archived, 0) = 1' : 'COALESCE(is_archived, 0) = 0'];
    const params: SqlValue[] = [];
    const search = opts?.search?.trim();
    if (search) {
      where.push('(' + SEARCH_FIELDS.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(' OR ') + ')');
      const pattern = `%${escapeLike(search)}%`;
      for (let i = 0; i < SEARCH_FIELDS.length; i++) params.push(pattern);
    }
    return this.store.query<LocalLicense>(
      `SELECT * FROM licenses WHERE ${where.join(' AND ')} ORDER BY description COLLATE NOCASE, uuid`, params);
  }

  /** Counter, expiry notice and costs: every entry, whatever the list shows right now. */
  async listOverview(): Promise<LicenseOverview[]> {
    return this.store.query<LicenseOverview>(
      `SELECT uuid, expiry_date, expiry_date_norm, is_archived, license_type, price_cents, currency, billing_cycle,
         purchase_date, category, vendor
       FROM licenses WHERE deleted = 0`);
  }

  /** Values in use, as suggestions for the form. */
  async listValues(field: 'category' | 'vendor'): Promise<string[]> {
    const rows = await this.store.query<{ value: string }>(
      `SELECT DISTINCT ${field} AS value FROM licenses WHERE deleted = 0 AND COALESCE(${field}, '') <> '' ORDER BY ${field} COLLATE NOCASE`);
    return rows.map((r) => r.value);
  }

  async addAttachment(
    licenseUuid: string,
    file: { name: string; mimeType?: string; bytes: Uint8Array },
  ): Promise<LocalAttachment> {
    const license = await this.getLicense(licenseUuid);
    if (!license) throw new Error(`License not found: ${licenseUuid}`);
    const uuid = newUuid();
    // license_server_id is only an interim copy; after the pull the sync must update it
    // (the license may get its server_id later).
    const sha256 = await sha256Hex(file.bytes);
    await this.store.exec(
      `INSERT INTO attachments (uuid, license_uuid, license_server_id, original_name, file_size, mime_type,
         sha256, content, content_synced, base_revision, dirty, deleted, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 0, ?)`,
      [uuid, licenseUuid, license.server_id, file.name, file.bytes.byteLength, file.mimeType ?? null,
        sha256, file.bytes, this.ts()],
    );
    const rows = await this.store.query<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM attachments WHERE uuid = ?`, [uuid]);
    return toAttachment(rows[0]);
  }

  /** Idempotent: an unknown or already deleted uuid is silently ignored. */
  async removeAttachment(uuid: string): Promise<void> {
    await this.store.transaction(async () => {
      const rows = await this.store.query<{ base_revision: number }>(
        'SELECT base_revision FROM attachments WHERE uuid = ? AND deleted = 0', [uuid]);
      if (rows.length === 0) return;
      if (rows[0].base_revision === 0) {
        await this.store.exec('DELETE FROM attachments WHERE uuid = ?', [uuid]);
      } else {
        await this.store.exec(
          'UPDATE attachments SET deleted = 1, dirty = 1, changed_at = ? WHERE uuid = ?', [this.ts(), uuid]);
      }
    });
  }

  async listAttachments(licenseUuid: string): Promise<LocalAttachment[]> {
    const rows = await this.store.query<AttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM attachments WHERE license_uuid = ? AND deleted = 0 ORDER BY changed_at, uuid`,
      [licenseUuid]);
    return rows.map(toAttachment);
  }

  async getAttachmentContent(uuid: string): Promise<Uint8Array | null> {
    const rows = await this.store.query<{ content: Uint8Array | null }>(
      'SELECT content FROM attachments WHERE uuid = ? AND deleted = 0', [uuid]);
    return rows[0]?.content ?? null;
  }

  async getAttachmentSha256(uuid: string): Promise<string | null> {
    const rows = await this.store.query<{ sha256: string | null }>(
      'SELECT sha256 FROM attachments WHERE uuid = ? AND deleted = 0', [uuid]);
    if (rows.length === 0) throw new Error(`Attachment not found: ${uuid}`);
    return rows[0].sha256;
  }
}
