import * as fs from 'fs';
import * as path from 'path';
import bcrypt from 'bcryptjs';
import { DB_PATH, ensureDir } from './config.js';
import { DatabaseKeyError, isPlainDatabase, openDatabase, prepareDatabase } from './db-file.js';
import { migrateSyncSchema } from './sync/schema.js';

export { DB_PATH };

ensureDir(path.dirname(DB_PATH));

let encrypted = false;

/**
 * Whether the live database is encrypted. Noted while opening: reading the file
 * while it is open would drop the locks SQLite holds on it (POSIX locks).
 */
export const isDatabaseEncrypted = () => encrypted;

const openLive = () => {
  const plain = fs.existsSync(DB_PATH) && isPlainDatabase(DB_PATH);
  const handle = openDatabase(DB_PATH);
  // Enable WAL mode for better performance
  handle.pragma('journal_mode = WAL');
  // Enforce foreign keys (needed for ON DELETE CASCADE)
  handle.pragma('foreign_keys = ON');
  encrypted = !plain;
  return handle;
};

const openAtStart = () => {
  try {
    prepareDatabase(DB_PATH);
    return openLive();
  } catch (err) {
    if (!(err instanceof DatabaseKeyError)) throw err;
    // Never go on with a new key: the existing data would be lost for good.
    console.error(`LiVault startet nicht: ${err.message}`);
    console.error('Abhilfe: Administratorhandbuch, Abschnitt „Verschlüsselte Datenbank“.');
    process.exit(1);
  }
};

let db = openAtStart();

export function getDb() {
  return db;
}

export function reopenDatabase() {
  if (db && db.open) {
    db.close();
  }
  db = openLive();
  return db;
}

// Initialize database tables
export function initDatabase() {
  // Licenses table
  db.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      description TEXT NOT NULL,
      product TEXT,
      version TEXT,
      registered_name TEXT,
      email TEXT,
      license_key TEXT,
      additional_key TEXT,
      download_url TEXT,
      username TEXT,
      password TEXT,
      two_fa_secret TEXT,
      two_fa_enabled INTEGER DEFAULT 0,
      purchase_date TEXT,
      expiry_date TEXT,
      order_number TEXT,
      category TEXT,
      notes TEXT,
      status TEXT DEFAULT 'active',
      icon TEXT,
      installations_count INTEGER,
      is_deleted INTEGER DEFAULT 0,
      is_archived INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Attachments table
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      license_id INTEGER NOT NULL,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER,
      mime_type TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE CASCADE
    )
  `);

  // Users table
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT,
      is_active INTEGER DEFAULT 1,
      is_admin INTEGER DEFAULT 0,
      two_fa_secret TEXT,
      two_fa_enabled INTEGER DEFAULT 0,
      preview_width INTEGER DEFAULT 50,
      copy_enabled INTEGER DEFAULT 1,
      design TEXT DEFAULT 'classic',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Groups table
  db.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // User-Group mapping
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_groups (
      user_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, group_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
    )
  `);

  // User 2FA backup codes
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_backup_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      code_hash TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Reminders the mail server has accepted: each stage of an expiry date counts once per user.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sent_reminders (
      user_id INTEGER NOT NULL,
      license_id INTEGER NOT NULL,
      expiry_date TEXT NOT NULL,
      lead_days INTEGER NOT NULL,
      sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, license_id, expiry_date, lead_days),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE CASCADE
    )
  `);

  // The same for the central mailbox, which belongs to no user.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sent_central_reminders (
      license_id INTEGER NOT NULL,
      expiry_date TEXT NOT NULL,
      lead_days INTEGER NOT NULL,
      sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (license_id, expiry_date, lead_days),
      FOREIGN KEY (license_id) REFERENCES licenses(id) ON DELETE CASCADE
    )
  `);

  // Audit log
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      entity_type TEXT,
      entity_id INTEGER,
      details TEXT,
      details_json TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Audit settings
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);

  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('audit_retention_days', '0');

  // Permissions table
  db.exec(`
    CREATE TABLE IF NOT EXISTS permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      description TEXT
    )
  `);

  // Group-Permission mapping
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_permissions (
      group_id INTEGER NOT NULL,
      permission_id INTEGER NOT NULL,
      PRIMARY KEY (group_id, permission_id),
      FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
      FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
    )
  `);

  // Insert default permissions
  const defaultPermissions = [
    { name: 'licenses.view', description: 'View licenses' },
    { name: 'licenses.create', description: 'Create licenses' },
    { name: 'licenses.edit', description: 'Edit licenses' },
    { name: 'licenses.delete', description: 'Delete licenses' },
    { name: 'users.view', description: 'View users' },
    { name: 'users.manage', description: 'Manage users' },
    { name: 'groups.view', description: 'View groups' },
    { name: 'groups.manage', description: 'Manage groups' },
    { name: 'backup.restore', description: 'Backup and restore' },
    { name: 'admin', description: 'Full admin access' }
  ];

  const insertPermission = db.prepare('INSERT OR IGNORE INTO permissions (name, description) VALUES (?, ?)');
  defaultPermissions.forEach(p => {
    insertPermission.run(p.name, p.description);
  });

  // Migration: Add is_deleted column if it doesn't exist
  try {
    const tableInfo = db.prepare("PRAGMA table_info(licenses)").all() as { name: string }[];
    const hasIsDeleted = tableInfo.some(col => col.name === 'is_deleted');
    if (!hasIsDeleted) {
      db.exec("ALTER TABLE licenses ADD COLUMN is_deleted INTEGER DEFAULT 0");
      console.log('Added is_deleted column to licenses table');
    }
    const hasIsArchived = tableInfo.some(col => col.name === 'is_archived');
    if (!hasIsArchived) {
      db.exec("ALTER TABLE licenses ADD COLUMN is_archived INTEGER DEFAULT 0");
      console.log('Added is_archived column to licenses table');
    }
    const hasExpiryNorm = tableInfo.some(col => col.name === 'expiry_date_norm');
    if (!hasExpiryNorm) {
      db.exec("ALTER TABLE licenses ADD COLUMN expiry_date_norm TEXT");
      console.log('Added expiry_date_norm column to licenses table');
    }
    const hasIcon = tableInfo.some(col => col.name === 'icon');
    if (!hasIcon) {
      db.exec("ALTER TABLE licenses ADD COLUMN icon TEXT");
      console.log('Added icon column to licenses table');
    }
    const hasInstallationsCount = tableInfo.some(col => col.name === 'installations_count');
    if (!hasInstallationsCount) {
      db.exec("ALTER TABLE licenses ADD COLUMN installations_count INTEGER");
      console.log('Added installations_count column to licenses table');
    }
    for (const [name, type] of [
      ['vendor', 'TEXT'], ['license_type', 'TEXT'], ['price_cents', 'INTEGER'],
      ['currency', 'TEXT'], ['billing_cycle', 'TEXT'], ['installed_on', 'TEXT']
    ]) {
      if (tableInfo.some(col => col.name === name)) continue;
      db.exec(`ALTER TABLE licenses ADD COLUMN ${name} ${type}`);
      console.log(`Added ${name} column to licenses table`);
    }
  } catch (err) {
    console.error('Migration failed:', err);
  }

  // Migration: Add 2FA columns to users table if they don't exist
  try {
    const userTableInfo = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
    const hasTwoFaSecret = userTableInfo.some(col => col.name === 'two_fa_secret');
    if (!hasTwoFaSecret) {
      db.exec("ALTER TABLE users ADD COLUMN two_fa_secret TEXT");
      console.log('Added two_fa_secret column to users table');
    }
    const hasTwoFaEnabled = userTableInfo.some(col => col.name === 'two_fa_enabled');
    if (!hasTwoFaEnabled) {
      db.exec("ALTER TABLE users ADD COLUMN two_fa_enabled INTEGER DEFAULT 0");
      console.log('Added two_fa_enabled column to users table');
    }
    const hasPreviewWidth = userTableInfo.some(col => col.name === 'preview_width');
    if (!hasPreviewWidth) {
      db.exec("ALTER TABLE users ADD COLUMN preview_width INTEGER DEFAULT 50");
      console.log('Added preview_width column to users table');
    }
    const hasCopyEnabled = userTableInfo.some(col => col.name === 'copy_enabled');
    if (!hasCopyEnabled) {
      db.exec("ALTER TABLE users ADD COLUMN copy_enabled INTEGER DEFAULT 1");
      console.log('Added copy_enabled column to users table');
    }
    if (!userTableInfo.some(col => col.name === 'design')) {
      db.exec("ALTER TABLE users ADD COLUMN design TEXT DEFAULT 'classic'");
      console.log('Added design column to users table');
    }
    // Reminders by mail are off until the user turns them on.
    for (const [name, definition] of [
      ['reminder_enabled', 'INTEGER DEFAULT 0'],
      ['reminder_leads', "TEXT DEFAULT '30,7'"],
      ['reminder_shared', 'INTEGER DEFAULT 0'],
      // Unlike users.email not unique: several accounts may belong to one person.
      ['reminder_email', 'TEXT'],
    ]) {
      if (userTableInfo.some(col => col.name === name)) continue;
      db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
      console.log(`Added ${name} column to users table`);
    }
  } catch (err) {
    console.error('User migration failed:', err);
  }

  // Default admin (password: admin123) for a new, empty database only. Never
  // recreate it later: a removed or renamed admin would return with a known password.
  const userCount = db.prepare('SELECT COUNT(*) FROM users').pluck().get() as number;
  if (userCount === 0) {
    const adminHash = bcrypt.hashSync('admin123', 10);
    db.prepare(`
      INSERT INTO users (username, email, password_hash, full_name, is_admin)
      VALUES (?, ?, ?, ?, ?)
    `).run('admin', 'admin@localhost', adminHash, 'Administrator', 1);
  }

  // Create default group if not exists
  const defaultGroup = db.prepare('SELECT id FROM groups WHERE name = ?').get('Administrators');
  if (!defaultGroup) {
    db.prepare('INSERT INTO groups (name, description) VALUES (?, ?)')
      .run('Administrators', 'Full access group');
    
    const adminGroup = db.prepare('SELECT id FROM groups WHERE name = ?').get('Administrators') as { id: number };
    const adminUser = db.prepare('SELECT id FROM users WHERE username = ?').get('admin') as { id: number } | undefined;
    
    if (adminGroup) {
      if (adminUser) {
        db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)')
          .run(adminUser.id, adminGroup.id);
      }
      
      // Assign all permissions to admin group
      const allPermissions = db.prepare('SELECT id FROM permissions').all() as { id: number }[];
      allPermissions.forEach(p => {
        db.prepare('INSERT OR IGNORE INTO group_permissions (group_id, permission_id) VALUES (?, ?)')
          .run(adminGroup.id, p.id);
      });
    }
  }

  // Ensure fixed groups exist
  db.prepare('INSERT OR IGNORE INTO groups (name, description) VALUES (?, ?)').run('Admin', 'Admin role');
  db.prepare('INSERT OR IGNORE INTO groups (name, description) VALUES (?, ?)').run('Benutzer', 'Standard user role');

  // Ensure each user has exactly one role group (Admin/Benutzer)
  try {
    const adminGroup = db.prepare('SELECT id FROM groups WHERE name = ?').get('Admin') as { id: number } | undefined;
    const userGroup = db.prepare('SELECT id FROM groups WHERE name = ?').get('Benutzer') as { id: number } | undefined;
    // Sync permissions for Benutzer group (read/create/edit, no delete)
    if (userGroup) {
      const userPerms = ['licenses.view', 'licenses.create', 'licenses.edit'];
      const permIds = db.prepare('SELECT id, name FROM permissions').all() as { id: number; name: string }[];
      const allowedIds = permIds.filter(p => userPerms.includes(p.name)).map(p => p.id);
      db.prepare('DELETE FROM group_permissions WHERE group_id = ?').run(userGroup.id);
      const insertGp = db.prepare('INSERT OR IGNORE INTO group_permissions (group_id, permission_id) VALUES (?, ?)');
      allowedIds.forEach(pid => insertGp.run(userGroup.id, pid));
    }
    const users = db.prepare('SELECT id, is_admin FROM users').all() as { id: number; is_admin: number }[];
    const hasGroupStmt = db.prepare('SELECT 1 FROM user_groups WHERE user_id = ?');
    const clearGroupsStmt = db.prepare('DELETE FROM user_groups WHERE user_id = ?');
    const insertGroupStmt = db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?, ?)');
    users.forEach(u => {
      const hasGroup = hasGroupStmt.get(u.id);
      if (!hasGroup) {
        clearGroupsStmt.run(u.id);
        const target = u.is_admin === 1 ? adminGroup?.id : userGroup?.id;
        if (target) insertGroupStmt.run(u.id, target);
      }
    });
  } catch (err) {
    console.error('User group sync failed:', err);
  }

  // Sync-Schema (uuid/owner/visibility/revision, sync_changelog, devices,
  // entry_shares) idempotent migrieren — am Ende, damit Admin/Gruppen für
  // den Owner-Backfill bereits existieren. Update-Instanzen migrieren so
  // beim Start automatisch.
  migrateSyncSchema();

  console.log('Database initialized successfully');
}

export default db;
