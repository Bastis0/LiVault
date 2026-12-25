// Retention for sync_changelog (backlog fix, Phase 1).
//
// Old changelog rows age out, but the LATEST row of every entity always
// survives (that row carries the current server state for pulls). Any
// device whose pull cursor sits below the deleted floor is reset to 0 so
// its next pull re-reads everything that still exists instead of
// silently missing intermediate changes.
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { createTestDb, closeTestDb } from './helpers.js';
import { getDb } from '../database.js';
import { recordChange, applyChangelogRetention } from '../sync/changelog.js';
import { setDeviceCursor } from '../sync/devices.js';

const db = () => getDb();

afterAll(() => closeTestDb());
beforeEach(() => {
  createTestDb();
  // The temp DB file persists across tests in this suite: start clean.
  db().prepare('DELETE FROM sync_changelog').run();
  db().prepare('DELETE FROM licenses').run();
  db().prepare('DELETE FROM devices').run();
});

// Marks some changelog rows as `days` old (updated_at is normally "now").
const ageRows = (ids: number[], days: number) => {
  for (const id of ids) {
    db().prepare(`UPDATE sync_changelog SET updated_at = datetime('now', ?) WHERE id = ?`)
      .run(`-${days} days`, id);
  }
};

const cursorOf = (deviceId: number) =>
  (db().prepare('SELECT last_pull_cursor FROM devices WHERE id = ?').get(deviceId) as { last_pull_cursor: number }).last_pull_cursor;

const latestIds = () =>
  (db().prepare('SELECT id FROM sync_changelog ORDER BY id ASC').all() as { id: number }[]).map(r => r.id);

describe('applyChangelogRetention', () => {
  it('deletes only rows older than the retention window and keeps the newest row of each entity', () => {
    const old = recordChange({ entityType: 'license', entityId: 1, uuid: 'a'.repeat(32) }); // rev 1
    const oldToo = recordChange({ entityType: 'license', entityId: 1, uuid: 'a'.repeat(32) }); // rev 2
    const fresh = recordChange({ entityType: 'license', entityId: 1, uuid: 'a'.repeat(32) }); // rev 3, newest for entity A

    // A second entity whose only row is already old: the latest (only) row must survive.
    const onlyOld = recordChange({ entityType: 'license', entityId: 2, uuid: 'b'.repeat(32) });

    ageRows([old.id, oldToo.id, onlyOld.id], 200);

    const result = applyChangelogRetention({ days: 90 });
    expect(result.deleted).toBe(2);
    expect(latestIds()).toEqual([fresh.id, onlyOld.id].sort((x, y) => x - y));
  });

  it('resets device cursors that point below the deleted floor to 0 and keeps the others', () => {
    const oldRows = [];
    for (let i = 0; i < 3; i++) {
      oldRows.push(recordChange({ entityType: 'license', entityId: 1, uuid: 'c'.repeat(32) }).id);
    }
    db().prepare('INSERT INTO devices (user_id, name, token_hash, last_pull_cursor) VALUES (?, ?, ?, ?)')
      .run(1, 'alt', 'x'.repeat(64), 0);
    db().prepare('INSERT INTO devices (user_id, name, token_hash, last_pull_cursor) VALUES (?, ?, ?, ?)')
      .run(1, 'aktuell', 'y'.repeat(64), 999999);
    const dbRow = db().prepare("SELECT id FROM devices WHERE name = 'alt'").get() as { id: number };
    const currentRow = db().prepare("SELECT id FROM devices WHERE name = 'aktuell'").get() as { id: number };
    setDeviceCursor(dbRow.id, 1);
    setDeviceCursor(currentRow.id, 999999);

    ageRows([oldRows[0], oldRows[1]], 200);
    // Newest row (oldRows[2]) must survive the retention run.
    const result = applyChangelogRetention({ days: 90 });
    expect(result.deleted).toBe(2);
    expect(cursorOf(dbRow.id)).toBe(0); // cursor sat below the deleted floor -> full resync
    expect(cursorOf(currentRow.id)).toBe(999999); // already saw everything deleted
  });

  it('is a no-op when nothing is old enough to delete', () => {
    const row = recordChange({ entityType: 'license', entityId: 1, uuid: 'd'.repeat(32) });
    const result = applyChangelogRetention({ days: 90 });
    expect(result.deleted).toBe(0);
    expect(latestIds()).toEqual([row.id]);
  });
});
