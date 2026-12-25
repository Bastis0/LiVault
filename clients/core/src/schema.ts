import type { SqlStore } from './store.js';
import { LICENSE_FIELDS } from './types.js';
import { FIELDS_BACKFILL_KEY } from './connect.js';

const INTEGER_FIELDS: ReadonlySet<string> = new Set(['two_fa_enabled', 'installations_count', 'is_archived', 'price_cents']);

/** Column type for a license field; all TEXT except the integer ones. */
export function fieldColumnType(name: string): 'TEXT' | 'INTEGER' {
  return INTEGER_FIELDS.has(name) ? 'INTEGER' : 'TEXT';
}

const SCHEMA_VERSION = 2;

/** sync_state key: grows with every change of an own (never synced) entry. */
export const LOCAL_CHANGE_COUNT_KEY = 'local_change_count';

/**
 * Triggers instead of calls in the repository: no write path can forget them,
 * and the count belongs to the same transaction as the change.
 */
function changeTriggers(): string[] {
  const bump = `INSERT INTO sync_state (key, value) VALUES ('${LOCAL_CHANGE_COUNT_KEY}', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);`;
  const license = (row: string) => `${row}.server_id IS NULL AND ${row}.base_revision = 0`;
  const attachment = (row: string) => `${row}.base_revision = 0 AND EXISTS (
    SELECT 1 FROM licenses l WHERE l.uuid = ${row}.license_uuid AND l.server_id IS NULL AND l.base_revision = 0)`;
  return (['INSERT', 'UPDATE', 'DELETE'] as const).flatMap((event) => {
    const row = event === 'DELETE' ? 'OLD' : 'NEW';
    return [['licenses', license(row)], ['attachments', attachment(row)]].map(([table, when]) =>
      `CREATE TRIGGER IF NOT EXISTS ${table}_own_${event.toLowerCase()} AFTER ${event} ON ${table}
       WHEN ${when} BEGIN ${bump} END`);
  });
}

function statements(): string[] {
  const fieldColumns = LICENSE_FIELDS.map((f) => `${f} ${fieldColumnType(f)}`).join(', ');
  return [
    'CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)',
    `CREATE TABLE IF NOT EXISTS licenses (
      uuid TEXT PRIMARY KEY, server_id INTEGER, base_revision INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, changed_at TEXT,
      owner_user_id INTEGER, visibility TEXT, created_at TEXT, updated_at TEXT,
      ${fieldColumns})`,
    `CREATE TABLE IF NOT EXISTS attachments (
      uuid TEXT PRIMARY KEY, license_uuid TEXT, license_server_id INTEGER,
      original_name TEXT NOT NULL, file_size INTEGER, mime_type TEXT, sha256 TEXT,
      content BLOB, content_synced INTEGER NOT NULL DEFAULT 0,
      base_revision INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0, changed_at TEXT, updated_at TEXT)`,
    'CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)',
    `CREATE TABLE IF NOT EXISTS conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, license_uuid TEXT NOT NULL,
      dropped_json TEXT NOT NULL, created_at TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS idx_attachments_license ON attachments (license_uuid)',
    ...changeTriggers(),
  ];
}

/** Creates the local schema; idempotent. SqlStore.exec runs one statement per call. */
export async function migrate(store: SqlStore): Promise<void> {
  await store.transaction(async () => {
    for (const sql of statements()) await store.exec(sql);
    // By the actual columns, not by the version: a restored backup brings its own version along.
    const present = new Set((await store.query<{ name: string }>("SELECT name FROM pragma_table_info('licenses')")).map((c) => c.name));
    const missing = LICENSE_FIELDS.filter((f) => !present.has(f));
    for (const f of missing) await store.exec(`ALTER TABLE licenses ADD COLUMN ${f} ${fieldColumnType(f)}`);
    if (missing.length > 0) {
      // The entries on this device may have values on the server that it never stored.
      await store.exec("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, '1')", [FIELDS_BACKFILL_KEY]);
    }
    const rows = await store.query<{ n: number }>('SELECT COUNT(*) AS n FROM schema_version');
    if (rows[0].n === 0) await store.exec('INSERT INTO schema_version (version) VALUES (?)', [SCHEMA_VERSION]);
    else await store.exec('UPDATE schema_version SET version = ? WHERE version < ?', [SCHEMA_VERSION, SCHEMA_VERSION]);
  });
}
