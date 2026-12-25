// Tests for the sync schema migration (uuid/owner/visibility/revision,
// sync_changelog, devices, entry_shares) and the UUID backfill.
//
// TEST-IMPORT RULE: import `./helpers.js` first — it sets
// LIVAULT_DB_PATH before `../database.js` is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb, initDatabase } from '../database.js';
import { migrateSyncSchema, ensureUuid } from '../sync/schema.js';

function columnsOf(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
}

function countColumns(table: string, column: string): number {
  return columnsOf(table).filter(n => n === column).length;
}

function adminId(): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get('admin') as { id: number }).id;
}

describe('sync schema migration', () => {
  beforeAll(() => {
    createTestDb();

    // Bestandszeile im VOR-Sync-Schema-Stil: NULL in uuid/owner/visibility.
    getDb().prepare(
      "INSERT INTO licenses (description, status, created_at, updated_at) VALUES ('Backfill-Lizenz', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
    ).run();

    // Bestands-Attachment ohne updated_at/is_deleted/sha256.
    getDb().prepare(
      "INSERT INTO attachments (license_id, filename, original_name, file_path, created_at) VALUES (1, 'license.txt', 'license.txt', '/tmp/license.txt', CURRENT_TIMESTAMP)"
    ).run();

    migrateSyncSchema();
  });

  afterAll(() => closeTestDb());

  it('adds the sync columns exactly once to licenses and attachments', () => {
    expect(columnsOf('licenses')).toEqual(
      expect.arrayContaining(['uuid', 'owner_user_id', 'visibility', 'revision'])
    );
    expect(countColumns('licenses', 'uuid')).toBe(1);
    expect(countColumns('licenses', 'owner_user_id')).toBe(1);
    expect(countColumns('licenses', 'visibility')).toBe(1);
    expect(countColumns('licenses', 'revision')).toBe(1);

    expect(columnsOf('attachments')).toEqual(
      expect.arrayContaining(['uuid', 'updated_at', 'is_deleted', 'sha256'])
    );
    expect(countColumns('attachments', 'uuid')).toBe(1);
    expect(countColumns('attachments', 'updated_at')).toBe(1);
    expect(countColumns('attachments', 'is_deleted')).toBe(1);
    expect(countColumns('attachments', 'sha256')).toBe(1);
  });

  it('creates sync_changelog, devices and entry_shares', () => {
    for (const table of ['sync_changelog', 'devices', 'entry_shares']) {
      expect(
        (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
      ).toBeDefined();
    }
  });

  it('creates unique indexes on licenses.uuid and attachments.uuid', () => {
    const licIdx = (getDb().prepare("PRAGMA index_list(licenses)").all() as { name: string }[]).map(i => i.name);
    const attIdx = (getDb().prepare("PRAGMA index_list(attachments)").all() as { name: string }[]).map(i => i.name);
    expect(licIdx).toContain('licenses_uuid_uq');
    expect(attIdx).toContain('attachments_uuid_uq');
  });

  it('backfills only NULL fields of pre-existing rows', () => {
    const license = getDb().prepare('SELECT * FROM licenses WHERE id = 1').get() as {
      uuid: string;
      owner_user_id: number;
      visibility: string;
      revision: number;
    };
    expect(license.uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(license.owner_user_id).toBe(adminId());
    expect(license.visibility).toBe('group');
    expect(license.revision).toBe(0);

    const attachment = getDb().prepare('SELECT * FROM attachments WHERE id = 1').get() as {
      uuid: string;
      updated_at: string | null;
      is_deleted: number;
    };
    expect(attachment.uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(attachment.updated_at).not.toBeNull();
    expect(attachment.is_deleted).toBe(0);
  });

  it('generates stable unique uuids via ensureUuid', () => {
    const uuid1 = ensureUuid('licenses', 1);
    expect(uuid1).toMatch(/^[0-9a-f]{32}$/);
    expect(ensureUuid('licenses', 1)).toBe(uuid1); // stabil, kein Neugenerieren

    const uuidAtt = ensureUuid('attachments', 1);
    expect(uuidAtt).toMatch(/^[0-9a-f]{32}$/);
    expect(ensureUuid('attachments', 1)).toBe(uuidAtt);
  });

  it('rejects duplicate uuids (unique index enforced)', () => {
    getDb().prepare(
      "INSERT INTO licenses (description, status, created_at, updated_at) VALUES ('Dup-UUID-Lizenz', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
    ).run();
    expect(() => {
      getDb().prepare('UPDATE licenses SET uuid = ? WHERE description = ?')
        .run(ensureUuid('licenses', 1), 'Dup-UUID-Lizenz');
    }).toThrow();
  });

  it('is idempotent: double migration + initDatabase do not throw and do not duplicate columns', () => {
    expect(() => {
      migrateSyncSchema();
      migrateSyncSchema();
      initDatabase();
    }).not.toThrow();

    expect(countColumns('licenses', 'uuid')).toBe(1);
    expect(countColumns('licenses', 'owner_user_id')).toBe(1);
    expect(countColumns('licenses', 'visibility')).toBe(1);
    expect(countColumns('licenses', 'revision')).toBe(1);
    expect(countColumns('attachments', 'uuid')).toBe(1);
    expect(countColumns('attachments', 'updated_at')).toBe(1);
    expect(countColumns('attachments', 'is_deleted')).toBe(1);
    expect(countColumns('attachments', 'sha256')).toBe(1);
  });
});
