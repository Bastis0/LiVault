// Licensing business logic for the existing REST routes and the sync
// pipeline (Task 6, Phase 1 Server-Sync).
//
// The route handlers in `index.ts` previously contained the database logic
// inline; it lives here now as reusable functions so that the routes AND
// tests share one implementation. Every function enforces the ACL rules
// from `acl.ts` itself:
// - reads (list/get): ACL visibility via visibleLicenseSql/canRead,
// - writes (update/delete): canRead->404 for invisible rows, canEdit->403
//   for rows the actor may not edit.
// Every write also records a sync changelog entry (revisions per entity).
//
// Soft delete: licenses are only ever moved to the trash here
// (is_deleted = 1 plus a tombstone changelog entry); physically removing a
// row (permanent delete from the trash) stays a route concern (see
// routes/licenses.ts, DELETE /api/licenses/:id second stage).
import { AUDIT_MASK } from '../audit.js';
import { getDb } from '../database.js';
import { recordChange, type LicenseRow, type SqlValue } from './changelog.js';
import { getAclUser, canRead, canEdit, visibleLicenseSql, type AclUser } from './acl.js';
import { hasPermission } from '../auth.js';
import { SyncError } from './devices.js';
import { DEFAULT_CURRENCY, cycleFromText, deviceList, typeFromText } from '../../src/shared/fields.js';
import { DAY_MS, SOON_DAYS } from '../../src/shared/visuals.js';

// Whitelist: exactly these fields may be written by create/update. NOT
// included: id, uuid, revision, owner_user_id, visibility (ownership and
// visibility are managed by the share endpoints / server rules only).
export const LICENSE_FIELDS = [
  'description', 'product', 'version', 'registered_name', 'email',
  'license_key', 'additional_key', 'download_url', 'username', 'password',
  'two_fa_secret', 'two_fa_enabled', 'purchase_date', 'expiry_date',
  'expiry_date_norm', 'order_number', 'category', 'notes', 'status',
  'icon', 'installations_count', 'is_archived',
  'vendor', 'license_type', 'price_cents', 'currency', 'billing_cycle', 'installed_on'
] as const;

// Untrusted field map as it reaches create/update: keys not on the
// whitelist are ignored by deriveFieldValues; missing keys read undefined.
export type LicenseFieldInput = Record<string, SqlValue | undefined>;

/**
 * Normalizes user date input (ISO 'YYYY-MM-DD' or German 'DD.MM.YYYY', a time is dropped)
 * into ISO form; returns null for anything else. Moved here from index.ts
 * (single copy, also used by the CSV import routes).
 */
export function normalizeDateString(input: unknown): string | null {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{1,2}:\d{2}\S*)?$/;
  let m = raw.match(iso);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
    return null;
  }

  const de = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})(?: \d{1,2}:\d{2}(?::\d{2})?)?$/;
  m = raw.match(de);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      const mm = String(mo).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      return `${y}-${mm}-${dd}`;
    }
    return null;
  }

  return null;
}

/** Recomputes derived expiry dates that do not match the entry; returns how many changed. */
export function repairExpiryDates(): number {
  const db = getDb();
  const rows = db.prepare('SELECT id, expiry_date, expiry_date_norm FROM licenses')
    .all() as { id: number; expiry_date: string | null; expiry_date_norm: string | null }[];
  const update = db.prepare('UPDATE licenses SET expiry_date_norm = ? WHERE id = ?');
  return db.transaction(() => {
    let repaired = 0;
    for (const row of rows) {
      const norm = normalizeDateString(row.expiry_date);
      if (norm === (row.expiry_date_norm || null)) continue;
      update.run(norm, row.id);
      repaired++;
    }
    return repaired;
  })();
}

const IMPORTED_STATUS: Record<string, string> = {
  expired: 'expired', abgelaufen: 'expired', pending: 'pending', ausstehend: 'pending'
};

/** Status of an imported row; columns with other meanings (priority etc.) count as active. */
export function importedStatus(value: unknown): string {
  return IMPORTED_STATUS[String(value ?? '').trim().toLowerCase()] ?? 'active';
}

/** Imported date as ISO; unreadable text stays as it is. */
export function importedDate(value: unknown): string {
  return normalizeDateString(value) ?? String(value ?? '').trim();
}

/** Fields whose values never go into the audit log. */
const SECRET_FIELDS = new Set(['license_key', 'additional_key', 'password', 'two_fa_secret']);

/** Whole number or null. Empty stays empty instead of becoming 0. */
function wholeNumber(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

// Values that need derivation/defaulting beyond the whitelist copy.
export function deriveFieldValues(fields: LicenseFieldInput): Record<string, SqlValue | undefined> {
  const values: Record<string, SqlValue | undefined> = {};
  LICENSE_FIELDS.forEach(name => {
    values[name] = fields[name];
  });

  // Always derived: a value sent along is the one from before the change.
  values.expiry_date_norm = normalizeDateString(values.expiry_date);
  values.two_fa_enabled = values.two_fa_enabled ? 1 : 0;
  values.is_archived = values.is_archived ? 1 : 0;
  values.status = values.status || 'active';
  values.icon = values.icon || null;
  values.installations_count = wholeNumber(values.installations_count);
  values.vendor = String(values.vendor ?? '').trim() || null;
  values.license_type = typeFromText(values.license_type);
  const price = wholeNumber(values.price_cents);
  values.price_cents = price !== null && price >= 0 ? price : null;
  const currency = String(values.currency ?? '').trim().toUpperCase();
  values.currency = values.price_cents === null ? null : /^[A-Z]{3}$/.test(currency) ? currency : DEFAULT_CURRENCY;
  values.billing_cycle = values.license_type === 'subscription' ? cycleFromText(values.billing_cycle) : null;
  values.installed_on = deviceList(values.installed_on).join('\n') || null;
  return values;
}

/**
 * Creates a license entry: owner = actor, visibility 'private' by default
 * (an explicit 'private' | 'group' in the fields is honored), revision 1
 * and a changelog entry. Returns the row id and its uuid.
 *
 * An optional `opts.uuid` (sync push path) stores the CLIENT-provided
 * identity instead of generating one, so the creating device recognizes
 * the row under the uuid it pushed.
 */
export function createLicense(
  fields: LicenseFieldInput,
  owner: AclUser,
  opts?: { uuid?: string }
): { id: number; uuid: string } {
  const db = getDb();
  const values = deriveFieldValues(fields);
  const visibility = fields.visibility === 'group' ? 'group' : 'private';

  const insertTx = db.transaction(() => {
    const row: [string, SqlValue | undefined][] = [
      ...LICENSE_FIELDS.map((name): [string, SqlValue | undefined] => [name, values[name]]),
      ['owner_user_id', owner.userId],
      ['visibility', visibility],
    ];
    if (opts?.uuid) row.push(['uuid', opts.uuid]);
    const result = db
      .prepare(`INSERT INTO licenses (${row.map(([name]) => name).join(', ')}) VALUES (${row.map(() => '?').join(', ')})`)
      .run(...row.map(([, value]) => value));
    const id = Number(result.lastInsertRowid);
    // ensureUuid + changelog entry (revision 1 for a fresh entity); with a
    // pre-provided uuid the changelog reuses it instead of looking it up.
    const change = recordChange({ entityType: 'license', entityId: id, changedBy: owner.userId, ...(opts?.uuid ? { uuid: opts.uuid } : {}) });
    return { id, uuid: change.entity_uuid };
  });

  return insertTx();
}

/**
 * Updates a license entry (whitelist only; fields NOT provided keep their
 * previous value - a partial merge, so sparse pushes cannot null out NOT
 * NULL columns). The actor needs access: invisible rows yield 404,
 * visible-but-not-editable rows yield 403. Returns the new revision and
 * the audit diff (same field labels as the previous PUT handler) so the
 * route can keep its logAudit behavior.
 */
export function updateLicense(
  id: number,
  fields: LicenseFieldInput,
  actor: AclUser
): { revision: number; changes: Array<{ field: string; from: SqlValue; to: SqlValue }> } {
  const db = getDb();

  const tx = db.transaction((): { revision: number; changes: Array<{ field: string; from: SqlValue; to: SqlValue }> } => {
    const previous = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
    if (!previous || !canRead(actor, previous)) {
      throw new SyncError(404, 'License not found');
    }
    if (!canEdit(actor, previous)) {
      throw new SyncError(403, 'Not allowed to edit this license');
    }

    // Merge: fields absent from the payload keep their stored value.
    const effective: LicenseFieldInput = { ...fields };
    LICENSE_FIELDS.forEach(name => {
      if (typeof effective[name] === 'undefined') {
        effective[name] = previous[name] ?? null;
      }
    });
    const values = deriveFieldValues(effective);

    db.prepare(`
      UPDATE licenses SET ${LICENSE_FIELDS.map(name => `${name} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(...LICENSE_FIELDS.map(name => values[name]), id);

    const changes: Array<{ field: string; from: SqlValue; to: SqlValue }> = [];
    const auditFields: Array<[string, string]> = [
      ['description', 'Name'],
      ['product', 'Produkt'],
      ['version', 'Version'],
      ['registered_name', 'Registrierter Name'],
      ['email', 'E-Mail'],
      ['license_key', 'Lizenzschlüssel'],
      ['additional_key', 'Zusätzlicher Schlüssel'],
      ['download_url', 'Download-URL'],
      ['username', 'Benutzername'],
      ['password', 'Kennwort'],
      ['purchase_date', 'Kaufdatum'],
      ['expiry_date', 'Gültig bis'],
      ['order_number', 'Bestellnummer'],
      ['category', 'Kategorie'],
      ['notes', 'Anmerkungen'],
      ['status', 'Status'],
      ['icon', 'Icon'],
      ['is_archived', 'Archiviert'],
      ['two_fa_secret', '2FA-Geheimnis'],
      ['installations_count', 'Erlaubte Installationen'],
      ['vendor', 'Hersteller'],
      ['license_type', 'Lizenzart'],
      ['price_cents', 'Preis (Cent)'],
      ['currency', 'Währung'],
      ['billing_cycle', 'Zahlweise'],
      ['installed_on', 'Installiert auf']
    ];
    auditFields.forEach(([key, label]) => {
      const provided = typeof fields[key] !== 'undefined';
      const nextVal = fields[key];
      if (provided && String(previous[key] ?? '') !== String(nextVal ?? '')) {
        const shown = (value: SqlValue | undefined) =>
          SECRET_FIELDS.has(key) && String(value ?? '') !== '' ? AUDIT_MASK : value ?? '';
        changes.push({ field: label, from: shown(previous[key]), to: shown(nextVal) });
      }
    });

    const change = recordChange({ entityType: 'license', entityId: id, changedBy: actor.userId });
    return { revision: change.revision, changes };
  });

  return tx();
}

/**
 * SOFT delete: sets is_deleted = 1 and records a tombstone changelog
 * entry; the row itself stays in place (restore remains possible). ACL
 * rules identical to updateLicense (404 invisible / 403 not editable).
 */

/**
 * Delete gate for the WEB delete route. The sync push path already allows
 * owners (ACL only); a regular user with the licenses.delete role is fine,
 * but an owner without that role must not be blocked by it — owner
 * self-actions stay above the role gate (spec §11, same as self-edit).
 * Admins pass via hasPermission's admin bypass.
 */
export function mayDeleteLicense(actor: AclUser, licenseId: number): boolean {
  if (hasPermission(actor.userId, 'licenses.delete')) return true;
  const row = getDb()
    .prepare('SELECT owner_user_id FROM licenses WHERE id = ?')
    .get(licenseId) as { owner_user_id: number | null } | undefined;
  return row !== undefined && row.owner_user_id === actor.userId;
}
export function deleteLicense(id: number, actor: AclUser): { revision: number } {
  const db = getDb();

  const tx = db.transaction((): { revision: number } => {
    const existing = db.prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
    if (!existing || !canRead(actor, existing)) {
      throw new SyncError(404, 'License not found');
    }
    if (!canEdit(actor, existing)) {
      throw new SyncError(403, 'Not allowed to edit this license');
    }

    db.prepare('UPDATE licenses SET is_deleted = 1 WHERE id = ?').run(id);
    const change = recordChange({
      entityType: 'license',
      entityId: id,
      deleted: true,
      changedBy: actor.userId
    });
    return { revision: change.revision };
  });

  return tx();
}

/** Same fields as in the apps, see SEARCH_FIELDS in clients/core/src/repository.ts. */
const SEARCH_FIELDS = [
  'description', 'product', 'vendor', 'license_key', 'additional_key', 'registered_name', 'category', 'notes',
  'order_number', 'installed_on'
] as const;

// One shared view/ordering convention for the list route.
const LIST_ORDER = ' ORDER BY description';

/**
 * Inserts one CSV-imported license. Controller ruling: imported stock keeps the
 * everyone-visible behavior (owner = the importing user, visibility 'group')
 * and stays correctable per entry later.
 */
export function importCsvLicense(fields: LicenseFieldInput, actor: AclUser): { id: number; uuid: string } {
  return createLicense({ ...fields, visibility: 'group' }, actor);
}

/**
 * Lists the licenses visible to the user (admin sees everything),
 * applying the same view/search/category/status filters as before. The
 * ACL fragment is appended UNALIASED to the 'WHERE 1=1' chain (it must
 * stay `FROM licenses` without an alias - see acl.ts).
 */
export function listVisibleLicenses(
  user: AclUser,
  filters: { search?: string; category?: string; status?: string; view?: string }
): LicenseRow[] {
  const db = getDb();
  let query = 'SELECT * FROM licenses WHERE 1=1';
  const params: SqlValue[] = [];

  const today = new Date().toISOString().split('T')[0];

  if (filters.view === 'trash') {
    query += ' AND is_deleted = 1';
  } else if (filters.view === 'archive') {
    query += ' AND is_deleted = 0 AND is_archived = 1';
  } else if (filters.view === 'expired') {
    query += " AND is_deleted = 0 AND is_archived = 0 AND expiry_date_norm IS NOT NULL AND expiry_date_norm != '' AND expiry_date_norm < ?";
    params.push(today);
  } else if (filters.view === 'soon') {
    // A day more on both sides: the browser decides by its own calendar day (src/shared/expiry.ts).
    const day = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().split('T')[0];
    query += ' AND is_deleted = 0 AND is_archived = 0 AND expiry_date_norm >= ? AND expiry_date_norm <= ?';
    params.push(day(-1), day(SOON_DAYS + 1));
  } else {
    // Default view: not deleted and not expired
    query += " AND is_deleted = 0 AND is_archived = 0 AND (expiry_date_norm IS NULL OR expiry_date_norm = '' OR expiry_date_norm >= ?)";
    params.push(today);
  }

  // Visibility fragment (AND-wrapped, admin: ' AND (1=1)').
  const visibility = visibleLicenseSql(user);
  query += visibility.sql;
  params.push(...visibility.params);

  if (filters.search) {
    // % and _ are searched for literally.
    const pattern = `%${filters.search.trim().replace(/[\\%_]/g, c => `\\${c}`)}%`;
    query += ` AND (${SEARCH_FIELDS.map(name => `${name} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
    params.push(...SEARCH_FIELDS.map(() => pattern));
  }

  if (filters.category) {
    query += ' AND category = ?';
    params.push(filters.category);
  }

  if (filters.status) {
    query += ' AND status = ?';
    params.push(filters.status);
  }

  query += LIST_ORDER;

  return db.prepare(query).all(...params) as LicenseRow[];
}

/**
 * Returns one license row if (and only if) the user may read it.
 * Missing or invisible rows throw SyncError(404) so routes and tests can
 * answer with a clean 404.
 */
export function getVisibleLicense(user: AclUser, id: number): LicenseRow {
  const row = getDb().prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
  if (!row || !canRead(user, row)) {
    throw new SyncError(404, 'License not found');
  }
  return row;
}

/**
 * Lists EVERY visible license row (including trashed, archived and
 * expired ones) — this is the full-data export view, not the default
 * list view. Used by the export routes; without ACL this would leak
 * private foreign entries (license keys, passwords, 2FA secrets).
 */
export function listAllVisibleLicenses(user: AclUser): LicenseRow[] {
  const visibility = visibleLicenseSql(user);
  return getDb().prepare(`SELECT * FROM licenses WHERE 1=1${visibility.sql}`)
    .all(...visibility.params) as LicenseRow[];
}

/**
 * What the counter, the expiry notice and the cost overview need, for every visible entry
 * outside the trash. No names, no notes, no secrets.
 */
export function listOverview(user: AclUser) {
  const visibility = visibleLicenseSql(user);
  return getDb().prepare(`
    SELECT id, expiry_date, expiry_date_norm, is_archived, license_type, price_cents, currency, billing_cycle,
      purchase_date, category, vendor
    FROM licenses WHERE is_deleted = 0${visibility.sql}
  `).all(...visibility.params);
}

/**
 * Distinct categories or vendors of the licenses visible to the user (admin: all).
 * Same leak pattern as the export view, so the suggestion routes use this.
 */
export function listVisibleValues(user: AclUser, field: 'category' | 'vendor'): string[] {
  const visibility = visibleLicenseSql(user);
  const rows = getDb().prepare(
    `SELECT DISTINCT ${field} AS value FROM licenses WHERE ${field} IS NOT NULL AND ${field} != ''${visibility.sql}`
  ).all(...visibility.params) as { value: string }[];
  return rows.map(r => r.value);
}

/** Fields that several entries can get at once. */
export const BULK_FIELDS = ['vendor', 'category', 'license_type'] as const;

/** Sets the given fields for all entries; trashed ones and those the actor may not edit are skipped. */
export function updateLicensesBulk(ids: number[], fields: LicenseFieldInput, actor: AclUser): number {
  const db = getDb();
  const find = db.prepare('SELECT * FROM licenses WHERE id = ? AND is_deleted = 0');
  return db.transaction(() => {
    let changed = 0;
    for (const id of new Set(ids)) {
      const row = find.get(id) as LicenseRow | undefined;
      if (!row || !canRead(actor, row) || !canEdit(actor, row)) continue;
      updateLicense(id, fields, actor);
      changed++;
    }
    return changed;
  })();
}

/**
 * Edit gate for single-entry routes other than update/delete
 * (restore/archive/attach/2FA): the row must exist AND be readable
 * (else 404) AND editable by the actor (else 403).
 */
export function requireEditableLicense(id: number, actor: AclUser): { license: LicenseRow } {
  const license = getDb().prepare('SELECT * FROM licenses WHERE id = ?').get(id) as LicenseRow | undefined;
  if (!license || !canRead(actor, license)) {
    throw new SyncError(404, 'License not found');
  }
  if (!canEdit(actor, license)) {
    throw new SyncError(403, 'Not allowed to edit this license');
  }
  return { license };
}

// Convenience for route handlers that want the ACL actor from the JWT
// payload (getAclUser re-exports the same contract as acl.ts).
export { getAclUser };
