// Tests for the changelog and revision helpers: monotonic revisions per
// entity, mirroring to licenses.revision, global changelog ordering.
//
// TEST-IMPORT RULE: import `./helpers.js` first -- it sets
// LIVAULT_DB_PATH before `../database.js` is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { recordChange, getChangesSince, getEntityRow } from '../sync/changelog.js';

let licId: number;
let attId: number;

describe('changelog helpers', () => {
  beforeAll(() => {
    createTestDb();

    licId = Number(getDb().prepare(
      "INSERT INTO licenses (description, status, created_at, updated_at) VALUES ('Changelog-Lizenz', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
    ).run().lastInsertRowid);

    attId = Number(getDb().prepare(
      "INSERT INTO attachments (license_id, filename, original_name, file_path, created_at) VALUES (?, 'att.txt', 'att.txt', '/tmp/att.txt', CURRENT_TIMESTAMP)"
    ).run(licId).lastInsertRowid);
  });

  afterAll(() => closeTestDb());

  it('assigns monotonically increasing revisions per entity and mirrors them', () => {
    const a = recordChange({ entityType: 'license', entityId: licId, changedBy: 1 });
    const b = recordChange({ entityType: 'license', entityId: licId, changedBy: 1 });
    expect(b.revision).toBe(a.revision + 1);
    expect(getDb().prepare('SELECT revision FROM licenses WHERE id = ?').get(licId).revision).toBe(b.revision);
    expect(a.revision).toBe(1); // fresh entity starts at revision 1
    expect(a.entity_type).toBe('license');
    expect(a.entity_id).toBe(licId);
    expect(a.entity_uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(a.deleted).toBe(0);
    expect(a.changed_by).toBe(1);
    expect(typeof a.updated_at).toBe('string');
  });

  it('assigns independent revision counters per entity (attachment vs license)', () => {
    const att = recordChange({ entityType: 'attachment', entityId: attId, deleted: true });
    expect(att.revision).toBe(1); // counter independent from the license one
    expect(att.deleted).toBe(1);
    // Mirror untouched: the license revision mirror equals the last
    // license revision recorded in the changelog.
    const lastLicenseRev = getChangesSince(0, 100)
      .filter(r => r.entity_type === 'license' && r.entity_id === licId)
      .at(-1).revision;
    expect(getDb().prepare('SELECT revision FROM licenses WHERE id = ?').get(licId).revision).toBe(lastLicenseRev);
  });

  it('keeps global changelog order (rowid) and honors getChangesSince', () => {
    const rows = getChangesSince(0, 100);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows[0].id).toBeLessThan(rows[rows.length - 1].id);
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i].id).toBeGreaterThan(rows[i - 1].id);
    }
    // Cursor cuts off earlier entries; limit bounds the page.
    const later = recordChange({ entityType: 'license', entityId: licId, changedBy: 1 });
    const afterCursor = getChangesSince(later.id - 1, 10);
    expect(afterCursor[0].id).toBe(later.id);
    expect(getChangesSince(0, 2).length).toBe(2);
  });

  it('returns the raw entity row via getEntityRow', () => {
    const row = getEntityRow('license', licId);
    expect(row.id).toBe(licId);
    expect(row.description).toBe('Changelog-Lizenz');
    expect(getEntityRow('attachment', attId).id).toBe(attId);
    expect(getEntityRow('license', 999999)).toBeUndefined();
  });
});
