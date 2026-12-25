// Sync schema migration (Phase 1 Server-Sync).
//
// Adds the columns needed for the delta exchange to the existing license
// schema (uuid/owner/visibility/revision for licenses; uuid/updated_at/
// is_deleted/sha256 for attachments), creates the sync tables
// (sync_changelog, devices, entry_shares) and backfills existing rows —
// strictly where the fields are still NULL, so stock data is not
// overwritten.
//
// The migration is fully idempotent: columns are only added after a
// `PRAGMA table_info` check, tables via CREATE TABLE IF NOT EXISTS. It
// runs at the end of initDatabase() so update instances migrate to the
// sync state automatically at startup.
import { getDb } from '../database.js';
import { createDeviceTables } from './devices.js';

// Binding SQLite UUID format: 32 lowercase hex characters without dashes.
const UUID_SQL = 'lower(hex(randomblob(16)))';

export function migrateSyncSchema(): void {
  const db = getDb();

  // --- licenses: uuid, owner_user_id, visibility, revision --------------
  const licenseColumns = new Set(
    (db.prepare('PRAGMA table_info(licenses)').all() as { name: string }[]).map(c => c.name)
  );
  if (!licenseColumns.has('uuid')) {
    db.exec('ALTER TABLE licenses ADD COLUMN uuid TEXT');
    console.log('Added uuid column to licenses table');
  }
  if (!licenseColumns.has('owner_user_id')) {
    db.exec('ALTER TABLE licenses ADD COLUMN owner_user_id INTEGER');
    console.log('Added owner_user_id column to licenses table');
  }
  if (!licenseColumns.has('visibility')) {
    db.exec("ALTER TABLE licenses ADD COLUMN visibility TEXT");
    console.log('Added visibility column to licenses table');
  }
  if (!licenseColumns.has('revision')) {
    db.exec('ALTER TABLE licenses ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    console.log('Added revision column to licenses table');
  }

  // --- attachments: uuid, updated_at, is_deleted, sha256 ----------------
  const attachmentColumns = new Set(
    (db.prepare('PRAGMA table_info(attachments)').all() as { name: string }[]).map(c => c.name)
  );
  if (!attachmentColumns.has('uuid')) {
    db.exec('ALTER TABLE attachments ADD COLUMN uuid TEXT');
    console.log('Added uuid column to attachments table');
  }
  if (!attachmentColumns.has('updated_at')) {
    db.exec('ALTER TABLE attachments ADD COLUMN updated_at TEXT');
    console.log('Added updated_at column to attachments table');
  }
  if (!attachmentColumns.has('is_deleted')) {
    db.exec('ALTER TABLE attachments ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0');
    console.log('Added is_deleted column to attachments table');
  }
  if (!attachmentColumns.has('sha256')) {
    db.exec('ALTER TABLE attachments ADD COLUMN sha256 TEXT');
    console.log('Added sha256 column to attachments table');
  }

  // --- Sync-Tabellen -----------------------------------------------------
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_changelog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,          -- 'license' | 'attachment'
      entity_id INTEGER NOT NULL,
      entity_uuid TEXT NOT NULL,
      revision INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      changed_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(entity_type, entity_uuid, revision)
    )
  `);

  createDeviceTables();

  db.exec(`
    CREATE TABLE IF NOT EXISTS entry_shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
      can_edit INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      CHECK((user_id IS NULL AND group_id IS NOT NULL) OR (user_id IS NOT NULL AND group_id IS NULL))
    )
  `);

  // Who lost read access to what (see sync/access.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_revocations (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, license_id)
    )
  `);

  // --- Backfill (NULL fields only) ---------------------------------------
  // uuid: give every stock row a random 32-hex-character UUID.
  db.exec(`UPDATE licenses SET uuid = ${UUID_SQL} WHERE uuid IS NULL`);
  db.exec(`UPDATE attachments SET uuid = ${UUID_SQL} WHERE uuid IS NULL`);

  // owner_user_id: stock license entries belong to the (first) admin.
  // Attachments inherit the owner via the parent license (no backfill).
  const admin = db
    .prepare("SELECT id FROM users WHERE username = 'admin' ORDER BY id LIMIT 1")
    .get() as { id: number } | undefined;
  if (admin) {
    db.prepare('UPDATE licenses SET owner_user_id = ? WHERE owner_user_id IS NULL').run(admin.id);
  }

  // visibility: stock data counts as group entries.
  db.exec("UPDATE licenses SET visibility = 'group' WHERE visibility IS NULL");

  // updated_at for attachments: taken over from created_at.
  db.exec('UPDATE attachments SET updated_at = CURRENT_TIMESTAMP WHERE updated_at IS NULL');

  // --- Unique indexes on uuid (after the backfill) -------------------------
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS licenses_uuid_uq ON licenses(uuid)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS attachments_uuid_uq ON attachments(uuid)');
}

/**
 * Reads the UUID of a row and generates one when missing (only when the
 * field is NULL — existing UUIDs are never changed). Throws when the row
 * does not exist or (without migration) the column is absent.
 */
export function ensureUuid(table: 'licenses' | 'attachments', id: number): string {
  const db = getDb();
  db.prepare(`UPDATE ${table} SET uuid = ${UUID_SQL} WHERE id = ? AND uuid IS NULL`).run(id);
  const row = db.prepare(`SELECT uuid FROM ${table} WHERE id = ?`).get(id) as
    | { uuid: string }
    | undefined;
  if (!row || row.uuid === null) {
    throw new Error(`ensureUuid: ${table}#${id} not found or has no uuid`);
  }
  return row.uuid;
}
