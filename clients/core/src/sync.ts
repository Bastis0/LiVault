import { ApiError, NetworkError } from './http.js';
import type { PullChange, PushChange, PushResult, ServerApi } from './api.js';
import type { LocalRepository, LocalLicense } from './repository.js';
import type { SqlStore, SqlValue } from './store.js';
import { ADDED_FIELDS, LICENSE_FIELDS, type LicenseFieldName } from './types.js';
import {
  connectionId, FIELDS_BACKFILL_KEY, getState, hasValueIn, LAST_CONTACT_KEY, LATEST_TIME_KEY, OFFLINE_DAYS_KEY, SERVER_FIELDS_KEY,
  setState,
} from './connect.js';
import { wipeReasonOf, type WipeReason } from './wipe.js';
import { isServerDeletedConflictJson, SERVER_DELETED_CONFLICT_KEY } from './conflicts.js';

export interface SyncReport {
  ok: boolean;
  pushed: number;
  pulled: number;
  conflicts: number;
  rejected: { uuid: string; reason: string }[];
  error?: string;
  /** The server ordered this device to delete its data: call wipeServerData. */
  wipe?: WipeReason;
}

interface AttachmentSyncRow {
  uuid: string;
  license_uuid: string | null;
  license_server_id: number | null;
  original_name: string;
  file_size: number | null;
  mime_type: string | null;
  sha256: string | null;
  content: Uint8Array | null;
  content_synced: number;
  base_revision: number;
  dirty: number;
  deleted: number;
  changed_at: string | null;
}

const CURSOR_KEY = 'cursor';
const MAX_PAGES = 10_000;
/** What a server knows that does not say it. */
const BASE_FIELDS = LICENSE_FIELDS.filter((f) => !(ADDED_FIELDS as readonly string[]).includes(f));

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) return 'nicht autorisiert (Token widerrufen?)';
    return `Serverfehler ${err.status}: ${err.message}`;
  }
  if (err instanceof NetworkError) return `Netzwerkfehler: ${err.message}`;
  if (err instanceof SyntaxError) return 'Ungueltige Antwort des Servers';
  return err instanceof Error ? err.message : String(err);
}

/** Null and missing are equal; a number equals its text form. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return String(a) === String(b);
}

/**
 * The fields to take over from a server answer. What the server does not list as known is left
 * alone, even if the answer has it: a server that was rolled back sends the columns of the
 * newer version without maintaining them.
 */
function sentFields(payload: Record<string, unknown>, known: readonly string[]): LicenseFieldName[] {
  return LICENSE_FIELDS.filter((f) => (f in payload && known.includes(f)) || !(ADDED_FIELDS as readonly string[]).includes(f));
}

export class SyncEngine {
  private readonly store: SqlStore;
  private readonly api: ServerApi;
  private readonly pageSize: number;
  private readonly now: () => Date;
  private connection = '';
  private inflight: Promise<SyncReport> | null = null;

  constructor(deps: { store: SqlStore; repo: LocalRepository; api: ServerApi; pageSize?: number; now?: () => Date }) {
    this.store = deps.store;
    this.api = deps.api;
    this.pageSize = deps.pageSize ?? 100;
    this.now = deps.now ?? (() => new Date());
  }

  /** Never throws; a second call while a run is active returns that run's result. */
  sync(): Promise<SyncReport> {
    if (this.inflight) return this.inflight;
    const run = this.run().finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async run(): Promise<SyncReport> {
    const report: SyncReport = { ok: false, pushed: 0, pulled: 0, conflicts: 0, rejected: [] };
    try {
      this.connection = this.api.connection ?? (await connectionId(this.store));
      await this.assertConnection();
      // Learn about remote tombstones before pushing attachment metadata or
      // content; otherwise a pending file could be accepted just before the
      // client discovers that its parent license was deleted.
      // The same goes for the fields the server knows and for values this device has not stored yet:
      // without them a push would clear values on the server.
      const backfill = (await getState(this.store, FIELDS_BACKFILL_KEY)) !== null;
      if (backfill || (await this.serverFields()) === null || await this.hasPendingAttachmentSync()) await this.pull(report);
      if (backfill && await this.serverKnowsAll()) await this.backfillFields();
      await this.push(report);
      await this.pushAttachments(report);
      const waited = !(await this.serverKnowsAll());
      await this.pull(report);
      // The server was updated since the last sync: what was held back goes out now.
      if (waited && await this.serverKnowsAll()) {
        if ((await getState(this.store, FIELDS_BACKFILL_KEY)) !== null) await this.backfillFields();
        await this.push(report);
      }
      await this.write(async () => {
        await this.store.exec(
          'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          ['last_sync_at', this.now().toISOString()],
        );
      });
      report.ok = true;
    } catch (err) {
      report.ok = false;
      report.error = describeError(err);
      const wipe = wipeReasonOf(err);
      if (wipe) report.wipe = wipe;
    }
    return report;
  }

  /**
   * A transaction that only runs while the connection is still the one this run started with.
   * After a disconnect a late answer must not bring server data back.
   */
  private write<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.transaction(async () => {
      await this.assertConnection();
      return fn();
    });
  }

  private async assertConnection(): Promise<void> {
    if ((await connectionId(this.store)) !== this.connection) throw new Error('Die Verbindung wurde inzwischen geändert.');
  }

  // ---- fields the server knows ----

  private async serverFields(): Promise<string[] | null> {
    const stored = await getState(this.store, SERVER_FIELDS_KEY);
    return stored ? JSON.parse(stored) : null;
  }

  private async serverKnowsAll(): Promise<boolean> {
    const known = await this.serverFields();
    return known !== null && ADDED_FIELDS.every((f) => known.includes(f));
  }

  /** Call before applying a page. Entries whose values were held back become pending again. */
  private async rememberServerFields(fields: string[] | undefined): Promise<void> {
    const now = JSON.stringify(fields ?? BASE_FIELDS);
    const before = await getState(this.store, SERVER_FIELDS_KEY);
    if (now === before) return;
    const known: readonly string[] = before ? JSON.parse(before) : BASE_FIELDS;
    const learned = ADDED_FIELDS.filter((f) => fields?.includes(f) && !known.includes(f));
    if (learned.length > 0) {
      // changed_at stays: the values are as old as the edit they came with.
      await this.store.exec(
        `UPDATE licenses SET dirty = 1, changed_at = COALESCE(changed_at, ?) WHERE dirty = 0 AND ${hasValueIn(learned)}`,
        [this.now().toISOString()],
      );
      // After a rollback the server may still hold values that were not taken over until now.
      if (before) await setState(this.store, FIELDS_BACKFILL_KEY, '1');
    }
    await setState(this.store, SERVER_FIELDS_KEY, now);
  }

  /**
   * Loads the added fields of all entries once. A normal pull cannot do this: it skips entries
   * with a known revision or unsent changes. Only empty columns are filled, nothing else is
   * touched, and old deletions in the list are ignored.
   */
  private async backfillFields(): Promise<void> {
    let cursor = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      await this.assertConnection();
      const res = await this.api.pull(cursor, this.pageSize);
      await this.write(async () => {
        for (const { entity_type, entity_uuid, deleted, payload } of res.changes) {
          if (entity_type !== 'license' || deleted === 1 || !payload) continue;
          await this.store.exec(
            `UPDATE licenses SET ${ADDED_FIELDS.map((f) => `${f} = COALESCE(NULLIF(${f}, ''), ?)`).join(', ')} WHERE uuid = ?`,
            [...ADDED_FIELDS.map((f): SqlValue => payload[f] ?? null), entity_uuid],
          );
        }
        if (!res.has_more) await this.store.exec('DELETE FROM sync_state WHERE key = ?', [FIELDS_BACKFILL_KEY]);
      });
      if (!res.has_more) return;
      if (res.next_cursor <= cursor) throw new Error('Server-Cursor schreitet nicht fort');
      cursor = res.next_cursor;
    }
    throw new Error('Zu viele Pull-Seiten');
  }

  // ---- push ----

  private async push(report: SyncReport): Promise<void> {
    const allDirty = await this.store.query<LocalLicense>('SELECT * FROM licenses WHERE dirty = 1 ORDER BY changed_at, uuid');
    const blocked = await this.serverDeletedConflictLicenses();
    const dirty = allDirty.filter((row) => !blocked.has(row.uuid));
    const blockedRejected: SyncReport['rejected'] = allDirty
      .filter((row) => blocked.has(row.uuid))
      .map((row) => ({ uuid: row.uuid, reason: 'server deleted this license; restore it before syncing local changes' }));
    if (dirty.length === 0) {
      report.rejected.push(...blockedRejected);
      return;
    }
    const known = (await this.serverFields()) ?? BASE_FIELDS;
    const changes: PushChange[] = dirty.map((row) => {
      const change: PushChange = {
        entity_type: 'license',
        uuid: row.uuid,
        base_revision: row.base_revision,
        changed_at: row.changed_at ?? new Date().toISOString(),
      };
      if (row.deleted) {
        change.deleted = true;
      } else {
        const fields: Record<string, unknown> = {};
        for (const f of LICENSE_FIELDS) {
          const v = row[f];
          if (v !== undefined && known.includes(f)) fields[f] = v;
        }
        change.fields = fields;
      }
      return change;
    });
    await this.assertConnection();
    const results = await this.api.push(changes);
    const sent = new Map(dirty.map((r) => [r.uuid, r]));
    const rejected: SyncReport['rejected'] = [];
    // The server verdicts are applied together; only now do rows become clean.
    let pushed = 0;
    let conflicts = 0;
    await this.write(async () => {
      // Reset on every attempt so a rolled-back run cannot leave stale counts behind.
      pushed = 0;
      conflicts = 0;
      for (const res of results) {
        const row = sent.get(res.uuid);
        if (!row) continue;
        if (await this.applyPushResult(row, res, rejected)) pushed++;
        else if (res.status === 'merged' && (await this.applyMerged(row, res))) conflicts++;
      }
    });
    report.pushed += pushed;
    report.conflicts += conflicts;
    report.rejected.push(...blockedRejected, ...rejected);
  }

  /** Returns true when the row counts as pushed. */
  private async applyPushResult(row: LocalLicense, res: PushResult, rejected: SyncReport['rejected']): Promise<boolean> {
    if (res.status === 'created' || res.status === 'applied') {
      if (row.deleted) {
        await this.store.exec('DELETE FROM attachments WHERE license_uuid = ?', [row.uuid]);
        await this.store.exec('DELETE FROM licenses WHERE uuid = ? AND deleted = 1', [row.uuid]);
        return true;
      }
      // If the user edited the row while the push was in flight (changed_at moved), keep it dirty
      // so the newer edit goes out next time; base_revision still advances.
      await this.store.exec(
        'UPDATE licenses SET base_revision = ?, dirty = CASE WHEN changed_at IS ? THEN 0 ELSE 1 END WHERE uuid = ?',
        [res.revision ?? row.base_revision, row.changed_at, row.uuid],
      );
      return true;
    }
    if (res.status === 'rejected') {
      rejected.push({ uuid: row.uuid, reason: res.reason ?? 'rejected' });
    }
    // 'merged' is handled by applyMerged; the row does not count as pushed.
    return false;
  }

  /**
   * Server won the merge: the local row becomes the server row. Returns true when a conflict
   * record was written (only if a pushed field differs from the server value).
   */
  private async applyMerged(row: LocalLicense, res: PushResult): Promise<boolean> {
    const cur = res.current;
    if (!cur) return false;
    const server: [string, SqlValue][] = [
      ['server_id', cur.id ?? null],
      ['base_revision', cur.revision ?? row.base_revision],
      ['owner_user_id', cur.owner_user_id ?? null],
      ['visibility', cur.visibility ?? null],
      ['created_at', cur.created_at ?? null],
      ['updated_at', cur.updated_at ?? null],
    ];
    const fields = sentFields(cur, (await this.serverFields()) ?? BASE_FIELDS);
    const fieldVals = fields.map((f): [string, SqlValue] => [f, cur[f] ?? null]);
    const set = (pairs: [string, SqlValue][]) => pairs.map(([k]) => `${k} = ?`).join(', ');

    // Same guard as the applied path: replace only when the row was not edited since the push.
    const upd = await this.store.exec(
      `UPDATE licenses SET ${set(server)}, ${set(fieldVals)}, deleted = 0, dirty = 0 WHERE uuid = ? AND changed_at IS ?`,
      [...server.map(([, v]) => v), ...fieldVals.map(([, v]) => v), row.uuid, row.changed_at],
    );
    if (upd.changes === 0) {
      // Edited meanwhile: the newer local edit stays dirty and goes out on the new base next time.
      await this.store.exec(`UPDATE licenses SET ${set(server)} WHERE uuid = ?`, [...server.map(([, v]) => v), row.uuid]);
      return false;
    }
    if (row.deleted) return false; // a pushed deletion carries no field values to compare

    const dropped: Record<string, { local: unknown; server: unknown }> = {};
    for (const f of fields) {
      const local = row[f] ?? null;
      const remote = cur[f] ?? null;
      if (!sameValue(local, remote)) dropped[f] = { local, server: remote };
    }
    if (Object.keys(dropped).length === 0) return false;
    await this.store.exec(
      'INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES (?, ?, ?)',
      [row.uuid, JSON.stringify(dropped), this.now().toISOString()],
    );
    return true;
  }

  // ---- attachments ----

  private async pushAttachments(report: SyncReport): Promise<void> {
    const dirty = await this.store.query<AttachmentSyncRow>(
      'SELECT * FROM attachments WHERE dirty = 1 ORDER BY changed_at, uuid',
    );
    const blockedLicenses = await this.serverDeletedConflictLicenses();
    const acceptedForUpload = new Set<string>();
    const rejected: SyncReport['rejected'] = dirty
      .filter((row) => row.license_uuid !== null && blockedLicenses.has(row.license_uuid))
      .map((row) => ({ uuid: row.uuid, reason: 'server deleted the parent license; restore it before syncing this attachment' }));

    if (dirty.length > 0) {
      const changes: PushChange[] = [];
      const sent = new Map<string, AttachmentSyncRow>();
      for (const row of dirty) {
        if (row.license_uuid !== null && blockedLicenses.has(row.license_uuid)) continue;
        if (!row.deleted && !row.license_uuid) {
          rejected.push({ uuid: row.uuid, reason: 'attachment has no local license link' });
          continue;
        }
        const change: PushChange = {
          entity_type: 'attachment',
          uuid: row.uuid,
          base_revision: row.base_revision,
          changed_at: row.changed_at ?? this.now().toISOString(),
        };
        if (row.deleted) {
          change.deleted = true;
        } else {
          change.fields = {
            ...(row.base_revision === 0 ? { license_uuid: row.license_uuid } : {}),
            original_name: row.original_name,
            file_size: row.file_size,
            mime_type: row.mime_type,
          };
        }
        changes.push(change);
        sent.set(row.uuid, row);
      }

      if (changes.length > 0) {
        await this.assertConnection();
        const results = await this.api.push(changes);
        let pushed = 0;
        await this.write(async () => {
          pushed = 0;
          for (const result of results) {
            const row = sent.get(result.uuid);
            if (!row) continue;

            if (result.status === 'created' || result.status === 'applied') {
              if (row.deleted) {
                const removed = await this.store.exec(
                  'DELETE FROM attachments WHERE uuid = ? AND deleted = 1 AND dirty = 1 AND changed_at IS ?',
                  [row.uuid, row.changed_at],
                );
                if (removed.changes === 0) {
                  await this.store.exec(
                    'UPDATE attachments SET base_revision = ?, dirty = 1 WHERE uuid = ? AND dirty = 1',
                    [result.revision ?? row.base_revision, row.uuid],
                  );
                }
              } else {
                await this.store.exec(
                  `UPDATE attachments
                   SET base_revision = ?, dirty = CASE WHEN changed_at IS ? AND deleted = 0 THEN 0 ELSE 1 END
                   WHERE uuid = ? AND dirty = 1`,
                  [result.revision ?? row.base_revision, row.changed_at, row.uuid],
                );
                acceptedForUpload.add(row.uuid);
              }
              pushed++;
              continue;
            }

            if (result.status === 'merged') {
              const merge = await this.applyMergedAttachment(row, result.current);
              if (merge.resolved) {
                if (merge.uploadContent) acceptedForUpload.add(row.uuid);
              } else {
                rejected.push({ uuid: row.uuid, reason: merge.reason ?? 'attachment merge could not be applied' });
              }
              continue;
            }

            rejected.push({ uuid: row.uuid, reason: result.reason ?? 'rejected' });
          }
        });
        report.pushed += pushed;
      }
    }

    report.rejected.push(...rejected);
    await this.uploadPendingAttachments(report, acceptedForUpload, blockedLicenses);
  }

  /** Reconcile a server-wins metadata response; attachment conflicts have no UI record yet. */
  private async applyMergedAttachment(
    row: AttachmentSyncRow,
    current: Record<string, any> | undefined,
  ): Promise<{ resolved: boolean; uploadContent?: boolean; reason?: string }> {
    if (!current) return { resolved: false, reason: 'merged attachment response omitted current state' };

    const licenseServerId = Number.isInteger(current.license_id) ? Number(current.license_id) : null;
    const mapped = licenseServerId === null
      ? []
      : await this.store.query<{ uuid: string }>('SELECT uuid FROM licenses WHERE server_id = ?', [licenseServerId]);
    const licenseUuid = mapped[0]?.uuid ?? row.license_uuid;
    const serverHash = typeof current.sha256 === 'string' ? current.sha256.toLowerCase() : null;
    const contentAlreadyPresent = !!serverHash && (row.content === null || serverHash === row.sha256?.toLowerCase());
    const uploadContent = !current.deleted && row.content !== null && !serverHash;
    if (serverHash && row.content !== null && serverHash !== row.sha256?.toLowerCase()) {
      return { resolved: false, reason: 'server attachment content differs from local content' };
    }

    const updated = await this.store.exec(
      `UPDATE attachments
       SET license_uuid = ?, license_server_id = ?, original_name = ?, file_size = ?, mime_type = ?,
           sha256 = ?, updated_at = ?, deleted = ?, dirty = 0,
           content_synced = CASE WHEN ? = 1 THEN 1 ELSE content_synced END
       WHERE uuid = ? AND changed_at IS ? AND dirty = 1`,
      [
        licenseUuid,
        licenseServerId,
        current.original_name ?? current.filename ?? row.original_name,
        current.file_size ?? null,
        current.mime_type ?? null,
        serverHash ?? row.sha256,
        current.updated_at ?? null,
        current.deleted === 1 ? 1 : 0,
        contentAlreadyPresent ? 1 : 0,
        row.uuid,
        row.changed_at,
      ],
    );
    if (updated.changes === 0) return { resolved: false, reason: 'attachment changed while the push was in flight' };
    return { resolved: true, uploadContent };
  }

  private async uploadPendingAttachments(
    report: SyncReport,
    acceptedForUpload: Set<string>,
    blockedLicenses: Set<string>,
  ): Promise<void> {
    const pending = await this.store.query<AttachmentSyncRow>(
      `SELECT * FROM attachments
       WHERE content IS NOT NULL AND content_synced = 0 AND deleted = 0
       ORDER BY changed_at, uuid`,
    );
    for (const row of pending) {
      if (row.license_uuid !== null && blockedLicenses.has(row.license_uuid)) {
        if (!report.rejected.some((item) => item.uuid === row.uuid)) {
          report.rejected.push({ uuid: row.uuid, reason: 'server deleted the parent license; restore it before syncing this attachment' });
        }
        continue;
      }
      // A dirty row whose metadata was rejected must not create or update server content.
      if (row.dirty === 1 && !acceptedForUpload.has(row.uuid)) continue;
      if (!/^[0-9a-f]{64}$/i.test(row.sha256 ?? '')) {
        report.rejected.push({ uuid: row.uuid, reason: 'attachment has no valid SHA-256' });
        continue;
      }
      await this.assertConnection();
      try {
        await this.api.uploadAttachment(row.uuid, row.content!, {
          sha256: row.sha256!,
          originalName: row.original_name,
          ...(row.mime_type ? { mimeType: row.mime_type } : {}),
        });
        await this.store.exec(
          'UPDATE attachments SET content_synced = 1 WHERE uuid = ? AND sha256 = ? AND deleted = 0',
          [row.uuid, row.sha256],
        );
      } catch (err) {
        report.rejected.push({ uuid: row.uuid, reason: err instanceof Error ? err.message : String(err) });
        if (err instanceof NetworkError) throw err;
      }
    }
  }

  private async serverDeletedConflictLicenses(): Promise<Set<string>> {
    const rows = await this.store.query<{ license_uuid: string; dropped_json: string }>(
      'SELECT license_uuid, dropped_json FROM conflicts',
    );
    return new Set(rows.filter((row) => isServerDeletedConflictJson(row.dropped_json)).map((row) => row.license_uuid));
  }

  private async hasPendingAttachmentSync(): Promise<boolean> {
    const rows = await this.store.query<{ count: number }>(
      `SELECT COUNT(*) AS count FROM attachments
       WHERE dirty = 1 OR (content IS NOT NULL AND content_synced = 0 AND deleted = 0)`,
    );
    return Number(rows[0]?.count ?? 0) > 0;
  }

  private async hasServerDeletedConflict(licenseUuid: string): Promise<boolean> {
    const rows = await this.store.query<{ dropped_json: string }>(
      'SELECT dropped_json FROM conflicts WHERE license_uuid = ?', [licenseUuid],
    );
    return rows.some((row) => isServerDeletedConflictJson(row.dropped_json));
  }

  private async clearServerDeletedConflicts(licenseUuid: string): Promise<void> {
    const rows = await this.store.query<{ id: number; dropped_json: string }>(
      'SELECT id, dropped_json FROM conflicts WHERE license_uuid = ?', [licenseUuid],
    );
    for (const row of rows) {
      if (isServerDeletedConflictJson(row.dropped_json)) {
        await this.store.exec('DELETE FROM conflicts WHERE id = ?', [row.id]);
      }
    }
  }

  // ---- pull ----

  private async pull(report: SyncReport): Promise<void> {
    let cursor = await this.readCursor();
    for (let page = 0; page < MAX_PAGES; page++) {
      await this.assertConnection();
      const res = await this.api.pull(cursor, this.pageSize);
      // Page content and cursor commit together: a failure leaves both untouched.
      let applied = 0;
      let discoveredConflicts = 0;
      await this.write(async () => {
        applied = 0;
        discoveredConflicts = 0;
        await this.rememberServerFields(res.license_fields);
        for (const change of res.changes) {
          if (change.entity_type === 'license') {
            const result = await this.applyLicenseChange(change);
            if (result.applied) applied++;
            if (result.conflictCreated) discoveredConflicts++;
          }
          if (change.entity_type === 'attachment' && (await this.applyAttachmentChange(change))) applied++;
        }
        await this.store.exec(
          'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          [CURSOR_KEY, String(res.next_cursor)],
        );
        await setState(this.store, LAST_CONTACT_KEY, this.now().toISOString());
        await this.store.exec('DELETE FROM sync_state WHERE key = ?', [LATEST_TIME_KEY]);
        await setState(this.store, OFFLINE_DAYS_KEY, String(res.offline_wipe_days ?? 0));
      });
      report.pulled += applied;
      report.conflicts += discoveredConflicts;
      if (!res.has_more) {
        await this.resolveAttachmentLinks();
        return;
      }
      if (res.next_cursor <= cursor) throw new Error('Server-Cursor schreitet nicht fort');
      cursor = res.next_cursor;
    }
    throw new Error('Zu viele Pull-Seiten');
  }

  private async applyAttachmentChange(change: PullChange): Promise<boolean> {
    const rows = await this.store.query<Pick<AttachmentSyncRow, 'uuid' | 'license_uuid' | 'license_server_id' | 'sha256' | 'content' | 'base_revision' | 'dirty'>>(
      `SELECT uuid, license_uuid, license_server_id, sha256, content, base_revision, dirty
       FROM attachments WHERE uuid = ?`,
      [change.entity_uuid],
    );
    const local = rows[0];
    const payload = change.payload;
    const isTombstone = change.deleted === 1 || payload?.deleted === 1;
    if (isTombstone) {
      if (!local) return false;
      if (local.license_uuid && await this.hasServerDeletedConflict(local.license_uuid)) return false;
      const removed = await this.store.exec(
        'DELETE FROM attachments WHERE uuid = ? AND dirty = 0', [change.entity_uuid],
      );
      return removed.changes > 0;
    }
    if (!payload) return false;

    const serverIdValue = Number(payload.license_id);
    const licenseServerId = Number.isInteger(serverIdValue) && serverIdValue > 0 ? serverIdValue : null;
    const linkedLicense = licenseServerId === null
      ? []
      : await this.store.query<{ uuid: string }>('SELECT uuid FROM licenses WHERE server_id = ?', [licenseServerId]);
    const licenseUuid = linkedLicense[0]?.uuid ?? local?.license_uuid ?? null;
    if (licenseUuid && await this.hasServerDeletedConflict(licenseUuid)) return false;
    const remoteHash = typeof payload.sha256 === 'string' && payload.sha256 ? payload.sha256 : null;
    const originalName = typeof payload.original_name === 'string'
      ? payload.original_name
      : typeof payload.filename === 'string'
        ? payload.filename
        : 'unbenannt';
    const fileSize = Number.isFinite(Number(payload.file_size)) ? Number(payload.file_size) : null;
    const mimeType = typeof payload.mime_type === 'string' ? payload.mime_type : null;

    if (!local) {
      await this.store.exec(
        `INSERT INTO attachments (
           uuid, license_uuid, license_server_id, original_name, file_size, mime_type, sha256,
           content, content_synced, base_revision, dirty, deleted, changed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, ?, ?)`,
        [
          change.entity_uuid,
          licenseUuid,
          licenseServerId,
          originalName,
          fileSize,
          mimeType,
          remoteHash,
          remoteHash ? 1 : 0,
          change.revision,
          change.updated_at,
          change.updated_at,
        ],
      );
      return true;
    }
    if (local.dirty === 1) return false;
    const linkChanged = local.license_uuid !== licenseUuid || local.license_server_id !== licenseServerId;
    if (!(change.revision > local.base_revision || linkChanged)) return false;

    const preserveContent = local.sha256 === remoteHash;
    const updated = await this.store.exec(
      `UPDATE attachments
       SET license_uuid = ?, license_server_id = ?, original_name = ?, file_size = ?, mime_type = ?,
           sha256 = ?, content = ?, content_synced = ?, base_revision = ?, dirty = 0, deleted = 0,
           changed_at = ?, updated_at = ?
       WHERE uuid = ? AND dirty = 0`,
      [
        licenseUuid,
        licenseServerId,
        originalName,
        fileSize,
        mimeType,
        remoteHash,
        preserveContent ? local.content : null,
        remoteHash ? 1 : 0,
        change.revision,
        change.updated_at,
        change.updated_at,
        change.entity_uuid,
      ],
    );
    return updated.changes > 0;
  }

  private async resolveAttachmentLinks(): Promise<void> {
    await this.write(async () => {
      await this.store.exec(
        `UPDATE attachments
         SET license_uuid = (
           SELECT licenses.uuid FROM licenses WHERE licenses.server_id = attachments.license_server_id
         )
         WHERE license_uuid IS NULL AND license_server_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM licenses WHERE licenses.server_id = attachments.license_server_id)`,
      );
      await this.store.exec(
        `UPDATE attachments
         SET license_server_id = (
           SELECT licenses.server_id FROM licenses WHERE licenses.uuid = attachments.license_uuid
         )
         WHERE license_uuid IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM licenses
             WHERE licenses.uuid = attachments.license_uuid AND licenses.server_id IS NOT NULL
           )`,
      );
    });
  }

  private async readCursor(): Promise<number> {
    const rows = await this.store.query<{ value: string | null }>('SELECT value FROM sync_state WHERE key = ?', [CURSOR_KEY]);
    const n = Number(rows[0]?.value ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  /** Returns whether a local row changed and whether this pull created a conflict marker. */
  private async applyLicenseChange(change: PullChange): Promise<{ applied: boolean; conflictCreated: boolean }> {
    const rows = await this.store.query<{ uuid: string; dirty: number; base_revision: number; server_id: number | null }>(
      'SELECT uuid, dirty, base_revision, server_id FROM licenses WHERE uuid = ?', [change.entity_uuid]);
    const local = rows[0];
    const payload = change.payload;
    // Only an explicit deletion marker deletes; a payload-less change without it is ignored.
    const isTombstone = change.deleted === 1 || payload?.is_deleted === 1;
    if (!isTombstone && !payload) return { applied: false, conflictCreated: false };

    if (isTombstone) {
      if (!local) return { applied: false, conflictCreated: false };
      if (change.revoked === 1) {
        // Without access nothing may stay, not even changes that were never sent.
        await this.store.exec('DELETE FROM attachments WHERE license_uuid = ? OR license_server_id = ?', [local.uuid, local.server_id]);
        await this.store.exec('DELETE FROM conflicts WHERE license_uuid = ?', [local.uuid]);
        await this.store.exec('DELETE FROM licenses WHERE uuid = ?', [local.uuid]);
        return { applied: true, conflictCreated: false };
      }
      const pendingAttachments = await this.store.query<{ count: number }>(
        `SELECT COUNT(*) AS count FROM attachments
         WHERE license_uuid = ? AND (dirty = 1 OR (content IS NOT NULL AND content_synced = 0 AND deleted = 0))`,
        [change.entity_uuid],
      );
      if (Number(pendingAttachments[0]?.count ?? 0) > 0) {
        const marker = JSON.stringify({ [SERVER_DELETED_CONFLICT_KEY]: true });
        const inserted = await this.store.exec(
          `INSERT INTO conflicts (license_uuid, dropped_json, created_at)
           SELECT ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM conflicts WHERE license_uuid = ? AND dropped_json = ?
           )`,
          [change.entity_uuid, marker, this.now().toISOString(), change.entity_uuid, marker],
        );
        return { applied: false, conflictCreated: inserted.changes > 0 };
      }
      // dirty is re-checked in the statement itself: a user edit since the SELECT must survive.
      const del = await this.store.exec('DELETE FROM licenses WHERE uuid = ? AND dirty = 0', [change.entity_uuid]);
      if (del.changes === 0) return { applied: false, conflictCreated: false };
      await this.store.exec('DELETE FROM attachments WHERE license_uuid = ?', [change.entity_uuid]);
      return { applied: true, conflictCreated: false };
    }

    const p = payload!;
    // A later active server revision proves the license was restored. Clear the
    // marker even if a local license edit is still dirty; that edit can sync next run.
    await this.clearServerDeletedConflicts(change.entity_uuid);
    const known = (await this.serverFields()) ?? BASE_FIELDS;
    const values: [string, SqlValue][] = [
      ['server_id', p.id ?? null],
      ['base_revision', change.revision],
      ['owner_user_id', p.owner_user_id ?? null],
      ['visibility', p.visibility ?? null],
      ['created_at', p.created_at ?? null],
      ['updated_at', p.updated_at ?? null],
      ...sentFields(p, known).map((f): [string, SqlValue] => [f, p[f] ?? null]),
    ];

    if (!local) {
      const cols = ['uuid', 'dirty', 'deleted', ...values.map(([k]) => k)];
      await this.store.exec(
        `INSERT INTO licenses (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        [change.entity_uuid, 0, 0, ...values.map(([, v]) => v)],
      );
      return { applied: true, conflictCreated: false };
    }
    if (local.dirty === 1) return { applied: false, conflictCreated: false };
    // Own pushes come back: same revision and known server id means nothing to do.
    if (!(change.revision > local.base_revision || local.server_id === null)) return { applied: false, conflictCreated: false };
    const upd = await this.store.exec(
      `UPDATE licenses SET ${values.map(([k]) => `${k} = ?`).join(', ')}, deleted = 0 WHERE uuid = ? AND dirty = 0`,
      [...values.map(([, v]) => v), change.entity_uuid],
    );
    return { applied: upd.changes > 0, conflictCreated: false };
  }
}
