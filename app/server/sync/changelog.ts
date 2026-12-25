// Changelog and revision helpers for the sync pipeline.
//
// Every change to a synced entity must be recorded here atomically: the
// next per-entity revision is derived from MAX(revision) within one
// transaction (the UNIQUE(entity_type, entity_uuid, revision) constraint
// guards against races anyway, since SQLite serializes writes under the
// write lock). For licenses the new revision is additionally mirrored to
// licenses.revision; attachments have no revision column and only appear
// in the changelog.
import { getDb } from '../database.js';
import { ensureUuid } from './schema.js';
import { ensureDevicesTable } from './devices.js';

export type EntityType = 'license' | 'attachment';

export interface ChangeRecord {
  id: number;
  entity_type: 'license' | 'attachment';
  entity_id: number;
  entity_uuid: string;
  revision: number;
  deleted: number;
  changed_by: number | null;
  updated_at: string;
}

// Map changelog entity type to its physical table.
const TABLES: Record<EntityType, 'licenses' | 'attachments'> = {
  license: 'licenses',
  attachment: 'attachments',
};

/** Any value of a licenses/attachments column (TEXT/INTEGER only) — also the SQLite bind-value union. */
export type SqlValue = string | number | null;

/** Narrow shape of the licenses table rows (SELECT * returns all columns). */
export interface LicenseRow {
  id: number;
  uuid: string;
  revision: number;
  is_deleted: number;
  updated_at: string;
  owner_user_id: number | null;
  visibility: string | null;
  [column: string]: SqlValue;
}

/** Narrow shape of the attachments table rows (SELECT * returns all columns). */
export interface AttachmentRow {
  id: number;
  uuid: string;
  license_id: number;
  filename: string;
  original_name: string | null;
  file_path: string;
  file_size: number | null;
  mime_type: string | null;
  sha256: string | null;
  updated_at: string;
  is_deleted: number;
}

/**
 * Records one change atomically: reads/creates the entity's UUID, selects
 * the next per-entity revision, inserts the changelog row and (for
 * licenses) mirrors the revision into licenses.revision.
 */
export function recordChange(opts: {
  entityType: EntityType;
  entityId: number;
  deleted?: boolean;
  changedBy?: number;
  /** Pre-known uuid: skips the row-based ensureUuid lookup (entity ids without a physical row, e.g. remote tombstones, use this). */
  uuid?: string;
}): ChangeRecord {
  const db = getDb();
  const table = TABLES[opts.entityType];

  const tx = db.transaction((): ChangeRecord => {
    const uuid = opts.uuid ?? ensureUuid(table, opts.entityId);
    const row = db
      .prepare(
        'SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM sync_changelog WHERE entity_type = ? AND entity_uuid = ?'
      )
      .get(opts.entityType, uuid) as { next: number };

    const result = db
      .prepare(
        'INSERT INTO sync_changelog (entity_type, entity_id, entity_uuid, revision, deleted, changed_by) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(opts.entityType, opts.entityId, uuid, row.next, opts.deleted ? 1 : 0, opts.changedBy ?? null);

    if (table === 'licenses') {
      db.prepare('UPDATE licenses SET revision = ? WHERE id = ?').run(row.next, opts.entityId);
    }

    return db
      .prepare('SELECT * FROM sync_changelog WHERE id = ?')
      .get(result.lastInsertRowid) as ChangeRecord;
  });

  return tx();
}

/**
 * Lists changelog entries after the given cursor in global rowid order,
 * at most `limit` rows. Used for incremental pulls by devices.
 */
export function getChangesSince(cursor: number, limit: number): ChangeRecord[] {
  return getDb()
    .prepare('SELECT * FROM sync_changelog WHERE id > ? ORDER BY id LIMIT ?')
    .all(cursor, limit) as ChangeRecord[];
}

/**
 * Returns the raw row of the entity from its physical table
 * (SELECT *), or undefined when it does not exist.
 */
export function getEntityRow(entityType: EntityType, entityId: number): LicenseRow | AttachmentRow | undefined {
  return getDb().prepare(`SELECT * FROM ${TABLES[entityType]} WHERE id = ?`).get(entityId) as
    | LicenseRow
    | AttachmentRow
    | undefined;
}


export interface BackfillResult {
  /** Licenses that got a changelog row now. */
  licenses: number;
  /** Attachments that got a changelog row now. */
  attachments: number;
}

/**
 * Creates changelog rows for synced entities that have none (backlogged
 * stock: the pre-sync CSV import path bypassed the changelog). Without a
 * changelog row no device can ever pull the entity. Idempotent: only
 * processes entities without a row, so re-runs are no-ops. Called once at
 * server startup.
 */
export function applyMissingChangelogBackfill(): BackfillResult {
  const db = getDb();
  const result: BackfillResult = { licenses: 0, attachments: 0 };
  const tx = db.transaction((): BackfillResult => {
    for (const type of ['license', 'attachment'] as const) {
      const table = type === 'license' ? 'licenses' : 'attachments';
      const missing = db
        .prepare(
          `SELECT id, uuid, is_deleted FROM ${table} WHERE uuid IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM sync_changelog c WHERE c.entity_type = ? AND c.entity_uuid = ${table}.uuid
           ) ORDER BY id`
        )
        .all(type) as { id: number; uuid: string; is_deleted: number }[];
      for (const row of missing) {
        // Soft-deleted stock must become a tombstone, not a live row.
        recordChange({ entityType: type, entityId: row.id, uuid: row.uuid, deleted: row.is_deleted === 1 });
        // recordChange reads the row for licenses (uuid lookup), only tombstones carry pre-known uuids.
        if (type === 'license') result.licenses += 1;
        else result.attachments += 1;
      }
    }
    return result;
  });
  return tx();
}
export interface RetentionResult {
  /** Changelog rows removed. */
  deleted: number;
  /** Highest deleted row id (0 when nothing was deleted). */
  cursorFloor: number;
  /** Device cursors reset to 0 for a full resync. */
  cursorsReset: number;
}

/**
 * Ages out old sync_changelog rows (retention backlog, Phase 1):
 * keeps the newest row of every entity (it carries the entity's current
 * state for pulls) and deletes everything older than `days` in one
 * transaction. Devices whose pull cursor lies below the deleted floor
 * are reset to 0 so their next pull re-reads all surviving rows
 * (full resync) instead of silently missing changes. Rows are only ever
 * *added* by clients syncing, so re-reading after a reset stays correct.
 */
export function applyChangelogRetention(options: { days?: number } = {}): RetentionResult {
  const days = options.days ?? 90;
  const db = getDb();

  const tx = db.transaction((): RetentionResult => {
    // Not the newest row of its entity AND older than the cutoff.
    const oldIds = db
      .prepare(
        `SELECT c.id FROM sync_changelog c
         WHERE c.updated_at < datetime('now', ?)
           AND c.id NOT IN (
             SELECT MAX(c2.id) FROM sync_changelog c2
             GROUP BY c2.entity_type, c2.entity_uuid
           )
         ORDER BY c.id`
      )
      .all(`-${days} days`) as { id: number }[];

    if (oldIds.length === 0) return { deleted: 0, cursorFloor: 0, cursorsReset: 0 };

    const floor = oldIds[oldIds.length - 1].id;
    const placeholders = oldIds.map(() => '?').join(', ');
    db.prepare(`DELETE FROM sync_changelog WHERE id IN (${placeholders})`).run(
      ...oldIds.map(r => r.id)
    );

    let cursorsReset = 0;
    try {
      // Lazy table creation: a never-used registry has no devices table.
      ensureDevicesTable();
      const reset = db
        .prepare(
          'UPDATE devices SET last_pull_cursor = 0, updated_at = CURRENT_TIMESTAMP WHERE last_pull_cursor > 0 AND last_pull_cursor < ?'
        )
        .run(floor);
      cursorsReset = reset.changes;
    } catch {
      // A missing registry must not break the retention run.
    }

    return { deleted: oldIds.length, cursorFloor: floor, cursorsReset };
  });

  return tx();
}
