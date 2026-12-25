-- The tables of clients/core/src/schema.ts, for backup files and restored databases.
-- test/schema.test.ts keeps both in step. "main." is replaced for an attached database.
CREATE TABLE main.schema_version (version INTEGER NOT NULL);
CREATE TABLE main.licenses (
  uuid TEXT PRIMARY KEY, server_id INTEGER, base_revision INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, changed_at TEXT,
  owner_user_id INTEGER, visibility TEXT, created_at TEXT, updated_at TEXT,
  description TEXT, product TEXT, version TEXT, registered_name TEXT, email TEXT,
  license_key TEXT, additional_key TEXT, download_url TEXT, username TEXT, password TEXT,
  two_fa_secret TEXT, two_fa_enabled INTEGER, purchase_date TEXT, expiry_date TEXT,
  expiry_date_norm TEXT, order_number TEXT, category TEXT, notes TEXT, status TEXT,
  icon TEXT, installations_count INTEGER, is_archived INTEGER,
  vendor TEXT, license_type TEXT, price_cents INTEGER, currency TEXT, billing_cycle TEXT, installed_on TEXT);
CREATE TABLE main.attachments (
  uuid TEXT PRIMARY KEY, license_uuid TEXT, license_server_id INTEGER,
  original_name TEXT NOT NULL, file_size INTEGER, mime_type TEXT, sha256 TEXT,
  content BLOB, content_synced INTEGER NOT NULL DEFAULT 0,
  base_revision INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0, changed_at TEXT, updated_at TEXT);
CREATE TABLE main.sync_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE main.conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, license_uuid TEXT NOT NULL,
  dropped_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX main.idx_attachments_license ON attachments (license_uuid);
