// Sync REST routes (Task 7, Phase 1 Server-Sync).
//
// The REST contract the Tauri clients consume (spec §5):
// - POST /api/sync/pull: changelog deltas since a per-device cursor, ACL
//   filtered; invisible changes never stall the cursor.
// - POST /api/sync/push: batched changes with revision-based merge.
// - POST /api/auth/device: device-token login (registerDevice).
// - GET /api/sync/devices: own devices. DELETE /api/sync/devices/:id: a device
//   signs itself off. POST /api/sync/wipe-done: a removed device has deleted its data.
//
// Binding response semantics for clients:
// - Pull `next_cursor` is the id of the last scanned changelog row — it
//   advances even when nothing was visible (no stall). `has_more` is true
//   whenever the last scanned page was full, so a follow-up pull may
//   answer with zero changes. A drained response (has_more false)
//   persists the cursor on the device; mid-stream cursors are NOT
//   persisted.
// - Pull ACL: payload-bearing changes go out only when the requesting
//   user can read the entity (licenses via canRead, attachments via the
//   parent license). Tombstones (deleted = 1) never carry a payload. For
//   physically removed rows the ACL is unknowable and the deletion
//   itself leaks nothing sensitive (uuid + deleted flag only), so those
//   tombstones go out to every user.
// - Push: exactly one result per input change, order preserved:
//     'created'  — uuid unknown, base_revision 0 → insert (owner = device
//                  user, visibility 'private'), result carries revision.
//     'applied'  — base_revision == row.revision → whitelisted fields
//                  applied (deleted → tombstone; empty fields with
//                  deleted:false bump the revision only), OR — when the
//                  server is behind the client's changed_at
//                  (base_revision < row.revision) — the client wins the
//                  LWW merge. Result carries the new revision.
//     'merged'   — base_revision < row.revision and row.updated_at >=
//                  changed_at → server wins; result carries `current`,
//                  the full current row.
//     'rejected' — nothing applied; carries a `reason`.
//   SQLite's CURRENT_TIMESTAMP is UTC, but JS parses its unzoned format
//   as local time, hence parseDbTimestamp below.
//
// Attachment content (Task 8):
// - PUT  /api/sync/attachments/:uuid/content: binary upload (raw body).
//   The metadata row must already exist (pushed via /push or created by
//   the web UI). The required x-sha256 header is verified against the body
//   BEFORE anything is written — a mismatch leaves no file on disk.
// - GET  /api/sync/attachments/:uuid: streams the file back; ACL follows
//   the parent license (invisible/deleted/never-uploaded → 404, never 403,
//   so no existence oracle for strangers).
// - Files are read and written by attachment-files.ts only (encrypted), shared with the web routes.
import * as path from 'path';
import crypto from 'crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { getDb } from '../database.js';
import { readAttachment, writeAttachment } from '../attachment-files.js';
import { hasPermission, authenticateToken, checkPermission } from '../auth.js';
import { logAudit } from '../audit.js';
import { recordChange, getChangesSince, getEntityRow, type ChangeRecord, type LicenseRow, type AttachmentRow, type SqlValue } from './changelog.js';
import { getAclUser, canRead, canEdit, type AclUser } from './acl.js';
import { wasRevoked } from './access.js';
import { getDevicePolicy } from './device-policy.js';
import {
  SyncError,
  authenticateDevice,
  registerDevice,
  listDevices,
  revokeDevice,
  confirmWipe,
  setDeviceCursor
} from './devices.js';
import { LICENSE_FIELDS, createLicense, updateLicense, deleteLicense } from './licensing.js';

const db = () => getDb();

const PULL_DEFAULT_LIMIT = 100;
const PULL_MAX_LIMIT = 200;
const SCAN_PAGE_SIZE = 500;

// Router with all /api/sync routes (mounted by index.ts).
export const syncRouter = Router();
// Router for POST /api/auth/device (mounted at that exact path).
export const deviceAuthRouter = Router();

// Maps SyncError to status + message, malformed JSON bodies to 400 and
// everything else to a logged generic 500.
// body-parser errors carry their `type` marker on an HttpError (an Error).
const errorHandler = (err: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction): void => {
  if (err instanceof SyncError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ error: 'Malformed JSON body' });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Payload too large' });
    return;
  }
  console.error('Sync API error:', err?.message || err);
  res.status(500).json({ error: 'Internal error' });
};

// --- Device login ------------------------------------------------------------

deviceAuthRouter.post('/', (req: Request, res: Response, next: NextFunction) => {
  try {
    const { username, password, totp: totpRaw, name, platform } = req.body || {};
    const totp = typeof totpRaw === 'undefined' || totpRaw === null ? undefined : String(totpRaw);
    const device = registerDevice(username, password, totp, name, typeof platform === 'undefined' ? null : String(platform));
    res.json({ token: device.token, deviceId: device.deviceId, userId: device.userId });
  } catch (err) {
    next(err);
  }
}, errorHandler);

// --- Pull --------------------------------------------------------------------

interface SyncChange {
  changelog_id: number;
  entity_type: string;
  entity_id: number;
  entity_uuid: string;
  revision: number;
  deleted: number;
  updated_at: string;
  /** The user lost access: clients also drop unsynced local changes. */
  revoked?: 1;
  payload?: unknown;
}

// Attachment metadata WITHOUT file_path (clients fetch file contents from
// the web API, never from the sync payload).
function attachmentPayload(row: AttachmentRow): Record<string, unknown> {
  return {
    uuid: row.uuid,
    license_id: row.license_id,
    filename: row.filename,
    original_name: row.original_name,
    file_size: row.file_size,
    mime_type: row.mime_type,
    sha256: row.sha256,
    updated_at: row.updated_at,
    deleted: row.is_deleted ?? 0
  };
}

// ACL filter + payload assembly for one changelog row; undefined means the
// requesting user must not see the change (the cursor still advances).
function buildSyncChange(actor: AclUser, row: ChangeRecord): { change?: SyncChange; scannedId: number } {
  const entityRow = getEntityRow(row.entity_type as 'license' | 'attachment', row.entity_id);

  if (!entityRow) {
    // Row physically gone: ACL unknowable; the tombstone carries only uuid
    // + deleted flag, so it is delivered to every user without payload.
    return row.deleted === 1
      ? { change: wrapSyncChange(row), scannedId: row.id }
      : { scannedId: row.id };
  }

  if (row.entity_type === 'attachment') {
    // Attachment ACL follows the parent license.
    const parent = getEntityRow('license', (entityRow as AttachmentRow).license_id);
    if (!parent || !canRead(actor, parent as LicenseRow)) return { scannedId: row.id };
    if (row.deleted === 1) return { change: wrapSyncChange(row), scannedId: row.id };
    return { change: wrapSyncChange(row, attachmentPayload(entityRow as AttachmentRow)), scannedId: row.id };
  }

  // License
  if (!canRead(actor, entityRow as LicenseRow)) {
    // Only somebody who had access learns that the entry is gone. The
    // attachments need no message of their own, clients remove them as well.
    return wasRevoked(actor.userId, row.entity_id)
      ? { change: { ...wrapSyncChange(row), deleted: 1, revoked: 1 }, scannedId: row.id }
      : { scannedId: row.id };
  }
  if (row.deleted === 1) return { change: wrapSyncChange(row), scannedId: row.id };
  return { change: wrapSyncChange(row, entityRow as LicenseRow), scannedId: row.id };
}

function wrapSyncChange(row: ChangeRecord, payload?: Record<string, unknown>): SyncChange {
  const change: SyncChange = {
    changelog_id: row.id,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    entity_uuid: row.entity_uuid,
    revision: row.revision,
    deleted: row.deleted,
    updated_at: row.updated_at
  };
  if (typeof payload !== 'undefined') change.payload = payload;
  return change;
}

syncRouter.post('/pull', authenticateDevice, (req: Request, res: Response, next: NextFunction) => {
  try {
    const actor = getAclUser(req.device.userId);

    // Parameter sanitizing (documented choice): a wrong TYPE is answered
    // with 400; a too large limit is clamped to the 200 contract maximum.
    let cursor = 0;
    if (typeof req.body?.cursor !== 'undefined') {
      const value = Number(req.body.cursor);
      if (!Number.isInteger(value) || value < 0) {
        throw new SyncError(400, 'cursor must be a non-negative integer');
      }
      cursor = value;
    }
    let limit = PULL_DEFAULT_LIMIT;
    if (typeof req.body?.limit !== 'undefined') {
      const value = Number(req.body.limit);
      if (!Number.isInteger(value) || value < 1) {
        throw new SyncError(400, 'limit must be an integer >= 1');
      }
      limit = Math.min(value, PULL_MAX_LIMIT);
    }

    const changes: SyncChange[] = [];
    let scanCursor = cursor;
    let nextCursor = cursor;
    let hasMore = false;

    outer: while (changes.length < limit) {
      const page = getChangesSince(scanCursor, SCAN_PAGE_SIZE);
      // Two cases promise "more to fetch": (a) the page was full, (b) the
      // limit broke the scan before the page end (at least the guard row
      // stayed unscanned). When the scan ends inside a page that was not
      // full, nothing remains undelivered → has_more false.
      hasMore = page.length === SCAN_PAGE_SIZE;
      for (const row of page) {
        if (changes.length >= limit) {
          hasMore = true;
          break outer;
        }
        const { change, scannedId } = buildSyncChange(actor, row);
        if (change) {
          changes.push(change);
          // The delivered payload belongs to this row; the cursor must
          // reach at least here so a follow-up pull arrives after it.
          nextCursor = scannedId;
        }
      }
      if (page.length > 0) {
        nextCursor = page[page.length - 1].id;
        scanCursor = nextCursor;
      }
      if (page.length < SCAN_PAGE_SIZE) break;
    }

    // Persist the cursor only once the response is drained to the end.
    if (!hasMore) setDeviceCursor(req.device.deviceId, nextCursor);

    res.json({
      changes, next_cursor: nextCursor, has_more: hasMore,
      offline_wipe_days: getDevicePolicy().offline_wipe_days,
      // Apps send only fields that are listed here.
      license_fields: LICENSE_FIELDS
    });
  } catch (err) {
    next(err);
  }
}, errorHandler);

// --- Push --------------------------------------------------------------------

// One pushed change as sent by the client (HTTP JSON); a wrong TYPE per
// field is answered with 400-style 'rejected' results, so the boundary
// fields are declared as the contract demands and validated before use.
interface PushChangeInput {
  uuid?: string;
  entity_type?: string;
  base_revision?: number;
  changed_at?: string;
  deleted?: boolean;
  fields?: Record<string, SqlValue | undefined>;
}

interface PushResult {
  uuid: string;
  status: 'created' | 'applied' | 'merged' | 'rejected';
  revision?: number;
  current?: unknown;
  reason?: string;
}

const reject = (uuid: string, reason: string): PushResult & { status: 'rejected'; reason: string } =>
  ({ uuid, status: 'rejected', reason });

// Audit trail for every merge decision of the push pipeline (spec: each
// merge decision must be reconstructable from audit_log):
// - 'sync.apply'     — created or applied (incl. LWW client-wins)
// - 'sync.merge'     — server wins; details carry what the client lost
// - 'sync.delete'    — known uuid soft-deleted (either entity type)
// - 'sync.tombstone' — changelog-only tombstone of an unknown uuid
// Rejected changes are NOT audited (nothing was applied). The entityId of
// an unknown-uuid tombstone is 0, matching its changelog row.
function auditSync(
  action: 'sync.apply' | 'sync.merge' | 'sync.delete' | 'sync.tombstone',
  entityType: 'license' | 'attachment',
  actor: AclUser,
  entityId: number | null,
  detailsJson: Record<string, unknown>
): void {
  logAudit({
    userId: actor.userId,
    action,
    entityType,
    entityId: entityId ?? 0,
    detailsJson
  });
}

// SQLite's CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS', UTC) parses as local
// time in JS; normalize to UTC before comparing with the client's ISO
// changed_at.
function parseDbTimestamp(value: string): Date {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return new Date(value.replace(' ', 'T') + 'Z');
  }
  return new Date(value);
}

/**
 * Processes exactly ONE push change to one defined outcome (created /
 * applied / merged / rejected). Shared structural validation runs here,
 * the entity-type specific merge lives in applyPushLicenseChange /
 * applyPushAttachmentChange.
 */
function applyPushChange(change: PushChangeInput, actor: AclUser, userId: number): PushResult {
  // 1. Structural validation --------------------------------------------------
  const uuid = typeof change?.uuid === 'string' ? change.uuid : '';
  if (!/^[0-9a-fA-F]{32}$/.test(uuid)) {
    return reject(uuid, "invalid uuid format (32 hex characters expected) for '" + uuid + "'");
  }
  const normalizedUuid = uuid.toLowerCase();
  const entityType = change?.entity_type;
  if (entityType !== 'license' && entityType !== 'attachment') {
    return reject(normalizedUuid, `unknown or unsupported entity_type '${String(entityType ?? '')}'`);
  }
  const baseRevision = change?.base_revision;
  if (!Number.isInteger(baseRevision) || (baseRevision as number) < 0) {
    return reject(normalizedUuid, 'malformed base_revision (a non-negative integer is expected)');
  }
  if (typeof change?.changed_at !== 'undefined' && isNaN(Date.parse(change.changed_at))) {
    return reject(normalizedUuid, 'malformed changed_at (an ISO timestamp is expected)');
  }
  if (typeof change?.deleted !== 'undefined' && typeof change.deleted !== 'boolean') {
    return reject(normalizedUuid, 'malformed deleted flag (a boolean is expected)');
  }
  return entityType === 'license'
    ? applyPushLicenseChange(change, normalizedUuid, actor, userId)
    : applyPushAttachmentChange(change, normalizedUuid, actor, userId);
}

// --- Push: licenses ---------------------------------------------------------

function applyPushLicenseChange(change: PushChangeInput, normalizedUuid: string, actor: AclUser, userId: number): PushResult {
  const baseRevision = change?.base_revision;
  const wantsDelete = change?.deleted === true;
  const fields = change?.fields && typeof change.fields === 'object' ? change.fields : {};
  const foreignKey = Object.keys(fields).find(key => !(LICENSE_FIELDS as readonly string[]).includes(key));
  if (foreignKey) {
    return reject(normalizedUuid, `field '${foreignKey}' is not writable (not on the field whitelist)`);
  }
  if (wantsDelete && Object.keys(fields).length > 0) {
    return reject(normalizedUuid, 'a deleted change must not carry fields');
  }

  // Whitelisted copy: defense in depth so ownership/visibility columns can
  // never reach the licensing helpers even if the whitelist above changes.
  const whitelistFields: Record<string, SqlValue | undefined> = {};
  (LICENSE_FIELDS as readonly string[]).forEach(key => {
    if (typeof fields[key] !== 'undefined') whitelistFields[key] = fields[key];
  });

  try {
    const row = db().prepare('SELECT * FROM licenses WHERE uuid = ?').get(normalizedUuid) as LicenseRow | undefined;

    // 2. Unknown uuid -----------------------------------------------------------
    if (!row) {
      if (baseRevision !== 0) {
        return reject(
          normalizedUuid,
          `unknown uuid with base_revision ${baseRevision}; base_revision must be 0 to create`
        );
      }
      if (wantsDelete) {
        // Tombstone for a uuid the server has never (or no longer) seen:
        // a changelog-only record without a physical row (entity_id 0,
        // safe: sync_changelog has no foreign key on entity_id).
        if (!hasPermission(userId, 'licenses.edit')) {
          return reject(normalizedUuid, 'no licenses.edit permission');
        }
        const tombstone = recordChange({
          entityType: 'license',
          entityId: 0,
          deleted: true,
          changedBy: userId,
          uuid: normalizedUuid
        });
        auditSync('sync.tombstone', 'license', actor, null, {
          uuid: normalizedUuid,
          revision: tombstone.revision
        });
        return { uuid: normalizedUuid, status: 'applied', revision: tombstone.revision };
      }
      if (!hasPermission(userId, 'licenses.create')) {
        return reject(normalizedUuid, 'no licenses.create permission');
      }
      const created = createLicense(whitelistFields, actor, { uuid: normalizedUuid });
      const revision = Number(
        (db().prepare('SELECT revision FROM licenses WHERE id = ?').get(created.id) as { revision: number }).revision
      );
      auditSync('sync.apply', 'license', actor, created.id, {
        uuid: normalizedUuid,
        revision,
        changed: Object.keys(whitelistFields)
      });
      return { uuid: normalizedUuid, status: 'created', revision };
    }

    // 3. Known uuid --------------------------------------------------------------
    if (!hasPermission(userId, 'licenses.edit')) {
      return reject(normalizedUuid, 'no licenses.edit permission');
    }
    if (baseRevision > row.revision) {
      return reject(normalizedUuid, 'unknown base revision, pull again');
    }
    if (!canEdit(actor, row)) {
      return reject(normalizedUuid, 'not allowed to edit this license');
    }

    // LWW: the client wins only when its changed_at is strictly newer than
    // the server row's updated_at. A missing/unparseable changed_at cannot
    // be trusted and counts as older, so the server wins with 'merged'.
    const applyDirect = (() => {
      if (baseRevision === row.revision) return true;
      const serverDate = parseDbTimestamp(row.updated_at);
      const clientDate = typeof change.changed_at !== 'undefined' ? new Date(change.changed_at) : null;
      return clientDate !== null && !isNaN(clientDate.getTime()) && clientDate.getTime() > serverDate.getTime();
    })();

    if (!applyDirect) {
      // Server wins: the client's attempt is dropped. The log records which
      // keys the client sent (the loss) plus both timestamps so a later look
      // can tell what was dropped and when.
      const droppedKeys = Object.keys(whitelistFields);
      if (wantsDelete) droppedKeys.push('deleted');
      auditSync('sync.merge', 'license', actor, row.id, {
        uuid: normalizedUuid,
        droppedKeys,
        changedAt: typeof change.changed_at !== 'undefined' ? change.changed_at : null,
        serverUpdatedAt: row.updated_at
      });
      return { uuid: normalizedUuid, status: 'merged', current: row };
    }

    if (wantsDelete) {
      const { revision } = deleteLicense(row.id, actor);
      auditSync('sync.delete', 'license', actor, row.id, {
        uuid: normalizedUuid,
        revision
      });
      return { uuid: normalizedUuid, status: 'applied', revision };
    }
    const { revision } = updateLicense(row.id, whitelistFields, actor);
    auditSync('sync.apply', 'license', actor, row.id, {
      uuid: normalizedUuid,
      revision,
      changed: Object.keys(whitelistFields)
    });
    return { uuid: normalizedUuid, status: 'applied', revision };
  } catch (err) {
    // Concurrency (recordChange UNIQUE defense) and ACL races surface as
    // errors and are translated to 'rejected' — every input change gets
    // exactly one defined result.
    if (err instanceof SyncError) {
      const reason = err.status === 404
        ? 'license not found (not visible to this user)'
        : err.status === 403
          ? 'not allowed to edit this license'
          : err.message;
      return reject(normalizedUuid, reason);
    }
    return reject(normalizedUuid, 'internal error: ' + (err?.message || String(err)));
  }
}

// --- Push: attachments -------------------------------------------------------

// Whitelist for attachment metadata pushes; 'license_uuid' is only accepted
// on creation (it must name the parent license the device user may edit).
const ATTACHMENT_FIELDS = ['original_name', 'file_size', 'mime_type'] as const;

function applyPushAttachmentChange(change: PushChangeInput, normalizedUuid: string, actor: AclUser, userId: number): PushResult {
  const baseRevision = Number(change?.base_revision);
  const wantsDelete = change?.deleted === true;
  const fields = change?.fields && typeof change.fields === 'object' ? change.fields : {};
  if (wantsDelete && Object.keys(fields).length > 0) {
    return reject(normalizedUuid, 'a deleted change must not carry fields');
  }
  const updateField = ATTACHMENT_FIELDS as readonly string[];
  const foreignKey = Object.keys(fields).find(key => key !== 'license_uuid' && !updateField.includes(key));
  if (foreignKey) {
    return reject(normalizedUuid, `field '${foreignKey}' is not writable (not on the field whitelist)`);
  }

  try {
    const row = db().prepare('SELECT * FROM attachments WHERE uuid = ?').get(normalizedUuid) as AttachmentRow | undefined;

    // 1. Unknown uuid: create (metadata only, empty file_path) or tombstone ---
    if (!row) {
      if (baseRevision !== 0) {
        return reject(normalizedUuid, `unknown uuid with base_revision ${baseRevision}; base_revision must be 0 to create`);
      }
      if (wantsDelete) {
        // Changelog-only tombstone like the license path (entity_id 0).
        // Same permission gate as the license tombstone: deleting needs the
        // licenses.edit role right (admin bypass).
        if (!hasPermission(userId, 'licenses.edit')) {
          return reject(normalizedUuid, 'no licenses.edit permission');
        }
        const tombstone = recordChange({
          entityType: 'attachment',
          entityId: 0,
          deleted: true,
          changedBy: userId,
          uuid: normalizedUuid
        });
        auditSync('sync.tombstone', 'attachment', actor, null, {
          uuid: normalizedUuid,
          revision: tombstone.revision
        });
        return { uuid: normalizedUuid, status: 'applied', revision: tombstone.revision };
      }
      const licenseUuid = typeof fields.license_uuid === 'string' ? fields.license_uuid.trim().toLowerCase() : '';
      if (!/^[0-9a-fA-F]{32}$/.test(licenseUuid)) {
        return reject(normalizedUuid, "field 'license_uuid' is required (32 hex characters)");
      }
      const parent = db().prepare('SELECT * FROM licenses WHERE uuid = ?').get(licenseUuid) as LicenseRow | undefined;
      if (!parent || !canRead(actor, parent)) {
        return reject(normalizedUuid, 'license not found (not visible to this user)');
      }
      if (!canEdit(actor, parent)) {
        return reject(normalizedUuid, 'not allowed to edit this license');
      }
      const createTx = db().transaction((): { id: number; revision: number } => {
        const originalName = typeof fields.original_name === 'string' && fields.original_name.trim()
          ? fields.original_name.trim()
          : 'unbenannt';
        const fileSize = Number.isFinite(Number(fields.file_size)) ? Number(fields.file_size) : null;
        const mimeType = typeof fields.mime_type === 'string' && fields.mime_type.trim()
          ? fields.mime_type.trim()
          : null;
        const result = db().prepare(`
          INSERT INTO attachments (license_id, filename, original_name, file_path, file_size, mime_type, uuid, updated_at, is_deleted)
          VALUES (?, ?, ?, '', ?, ?, ?, CURRENT_TIMESTAMP, 0)
        `).run(parent.id, safeOriginalName(originalName), originalName, fileSize, mimeType, normalizedUuid);
        const change = recordChange({
          entityType: 'attachment',
          entityId: Number(result.lastInsertRowid),
          changedBy: userId,
          uuid: normalizedUuid
        });
        return { id: Number(result.lastInsertRowid), revision: change.revision };
      });
      const created = createTx();
      auditSync('sync.apply', 'attachment', actor, created.id, {
        uuid: normalizedUuid,
        revision: created.revision,
        changed: Object.keys(fields)
      });
      return { uuid: normalizedUuid, status: 'created', revision: created.revision };
    }

    // 2. Known uuid: edit rights follow the parent license ---------------------
    const parent = db().prepare('SELECT * FROM licenses WHERE id = ?').get(row.license_id) as LicenseRow | undefined;
    if (!parent || !canRead(actor, parent)) {
      return reject(normalizedUuid, 'license not found (not visible to this user)');
    }
    if (!canEdit(actor, parent)) {
      return reject(normalizedUuid, 'not allowed to edit this license');
    }
    // Relocation via fields.license_uuid is not supported. A base_revision 0
    // replay is allowed only when it names the attachment's existing parent;
    // this makes a lost metadata-create response safe to retry.
    if (typeof fields.license_uuid !== 'undefined') {
      const replayParentUuid = typeof fields.license_uuid === 'string'
        ? fields.license_uuid.trim().toLowerCase()
        : '';
      if (baseRevision !== 0 || replayParentUuid !== String(parent.uuid).toLowerCase()) {
        return reject(normalizedUuid, "field 'license_uuid' is not writable on updates (only the original parent is accepted on a base_revision 0 retry)");
      }
    }
    if (baseRevision > attachmentRevisionOf(normalizedUuid)) {
      return reject(normalizedUuid, 'unknown base revision, pull again');
    }

    // LWW like the license path, keyed by the changelog revision (attach-
    // ments carry no revision column of their own).
    const applyDirect = (() => {
      if (baseRevision === attachmentRevisionOf(normalizedUuid)) return true;
      const serverDate = parseDbTimestamp(row.updated_at);
      const clientDate = typeof change.changed_at !== 'undefined' ? new Date(change.changed_at) : null;
      return clientDate !== null && !isNaN(clientDate.getTime()) && clientDate.getTime() > serverDate.getTime();
    })();
    if (!applyDirect) {
      // Server wins: same audit evidence as the license path.
      const droppedKeys = Object.keys(fields);
      if (wantsDelete) droppedKeys.push('deleted');
      auditSync('sync.merge', 'attachment', actor, row.id, {
        uuid: normalizedUuid,
        droppedKeys,
        changedAt: typeof change.changed_at !== 'undefined' ? change.changed_at : null,
        serverUpdatedAt: row.updated_at
      });
      return { uuid: normalizedUuid, status: 'merged', current: attachmentPayload(row) };
    }

    if (wantsDelete) {
      db().prepare('UPDATE attachments SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
      const change = recordChange({ entityType: 'attachment', entityId: row.id, deleted: true, changedBy: userId });
      auditSync('sync.delete', 'attachment', actor, row.id, {
        uuid: normalizedUuid,
        revision: change.revision
      });
      return { uuid: normalizedUuid, status: 'applied', revision: change.revision };
    }

    // Audit keys: the provided field keys, plus an 'undelete' marker when
    // this update revives a tombstoned attachment.
    const undelete = row.is_deleted === 1 && change?.deleted === false;
    const applyKeys = Object.keys(fields);
    if (undelete) applyKeys.push('undelete');

    const updateTx = db().transaction((): { revision: number } => {
      if (undelete) {
        // Client explicitly un-deletes a tombstoned attachment.
        db().prepare('UPDATE attachments SET is_deleted = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
      }
      const sets: string[] = [];
      const params: SqlValue[] = [];
      if (typeof fields.original_name === 'string' && fields.original_name.trim()) {
        sets.push('filename = ?', 'original_name = ?');
        params.push(safeOriginalName(fields.original_name.trim()), fields.original_name.trim());
      }
      if (typeof fields.file_size !== 'undefined') {
        const size = Number(fields.file_size);
        sets.push('file_size = ?');
        params.push(Number.isFinite(size) ? size : null);
      }
      if (typeof fields.mime_type !== 'undefined') {
        sets.push('mime_type = ?');
        params.push(typeof fields.mime_type === 'string' && fields.mime_type.trim() ? fields.mime_type.trim() : null);
      }
      if (sets.length > 0) {
        db().prepare(`UPDATE attachments SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
          .run(...params, row.id);
      }
      const change = recordChange({ entityType: 'attachment', entityId: row.id, changedBy: userId });
      return { revision: change.revision };
    });
    const { revision } = updateTx();
    auditSync('sync.apply', 'attachment', actor, row.id, {
      uuid: normalizedUuid,
      revision,
      changed: applyKeys
    });
    return { uuid: normalizedUuid, status: 'applied', revision };
  } catch (err) {
    if (err instanceof SyncError) {
      const reason = err.status === 404
        ? 'license not found (not visible to this user)'
        : err.status === 403
          ? 'not allowed to edit this license'
          : err.message;
      return reject(normalizedUuid, reason);
    }
    return reject(normalizedUuid, 'internal error: ' + (err?.message || String(err)));
  }
}

syncRouter.post('/push', authenticateDevice, (req: Request, res: Response, next: NextFunction) => {
  try {
    const changes = req.body?.changes;
    if (!Array.isArray(changes)) {
      throw new SyncError(400, 'body.changes must be an array');
    }
    const actor = getAclUser(req.device.userId);
    const userId = req.device.userId;
    res.json({ results: changes.map(change => applyPushChange(change, actor, userId)) });
  } catch (err) {
    next(err);
  }
}, errorHandler);

// --- Attachment content (Task 8) ----------------------------------------------

/** Current changelog top revision of one attachment (attachments carry no revision column). */
function attachmentRevisionOf(uuid: string): number {
  const row = db().prepare(
    'SELECT COALESCE(MAX(revision), 0) AS m FROM sync_changelog WHERE entity_type = ? AND entity_uuid = ?'
  ).get('attachment', uuid) as { m: number };
  return Number(row.m);
}

// Same rule as safeOriginalName in upload.ts, but tolerates non-string input.
const safeOriginalName = (name: string) => path.basename(String(name)).replace(/[^\w.-]+/g, '_');

// Extension (with leading dot) from the header-provided original name;
// '.bin' when the name is missing or has no parseable extension.
function extensionOf(originalName: string): string {
  const match = safeOriginalName(originalName).match(/\.[\w.-]+$/);
  return match ? match[0] : '.bin';
}

// Loads the attachment row behind the shared 404 gates: row must exist and
// the parent license must be readable by the actor (404 in both cases, so
// strangers cannot probe uuids). 403 only for write access.
function loadVisibleAttachment(uuidParam: string, actor: AclUser, requiredWrite: boolean): AttachmentRow {
  const uuid = String(uuidParam || '').trim().toLowerCase();
  const row = db().prepare('SELECT * FROM attachments WHERE uuid = ?').get(uuid) as AttachmentRow | undefined;
  if (!row) throw new SyncError(404, 'Attachment not found');
  const parent = db().prepare('SELECT * FROM licenses WHERE id = ?').get(row.license_id) as LicenseRow | undefined;
  if (!parent || !canRead(actor, parent)) throw new SyncError(404, 'Attachment not found');
  if (requiredWrite && !canEdit(actor, parent)) {
    throw new SyncError(403, 'Not allowed to edit this attachment');
  }
  return row;
}

// Upload: binary body, hash checked BEFORE any write so a mismatch leaves
// no file behind. The metadata row must already exist.
// The parser accepts a missing Content-Type because clients without MIME
// metadata must not send application/octet-stream (it would overwrite the
// MIME type already stored on the attachment row).
syncRouter.put('/attachments/:uuid/content', authenticateDevice, express.raw({ type: () => true, limit: '100mb' }), (req: Request, res: Response, next: NextFunction) => {
  try {
    const actor = getAclUser(req.device.userId);
    const headerHash = typeof req.headers['x-sha256'] === 'string' ? (req.headers['x-sha256'] as string).trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(headerHash)) {
      throw new SyncError(400, 'x-sha256 header required (64 hex characters)');
    }
    const row = loadVisibleAttachment(req.params.uuid as string, actor, true);

    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    if (sha256 !== headerHash) {
      throw new SyncError(400, 'SHA-256 mismatch: body hash does not match x-sha256 header');
    }

    // Verified: only now is anything written to disk.
    const headerName = typeof req.headers['x-original-name'] === 'string' ? (req.headers['x-original-name'] as string) : '';
    // COALESCE semantics like mime_type: absent header keeps the stored name.
    const originalName = headerName ? (safeOriginalName(headerName) || 'unbenannt') : null;
    const filePath = String(row.uuid) + extensionOf(headerName);
    writeAttachment(filePath, body);

    const mimeType = typeof req.headers['content-type'] === 'string' ? (req.headers['content-type'] as string) : null;
    const storeTx = db().transaction(() => {
      db().prepare(`
        UPDATE attachments
        SET file_path = ?, sha256 = ?, file_size = ?, updated_at = CURRENT_TIMESTAMP,
            original_name = COALESCE(?, original_name), mime_type = COALESCE(?, mime_type)
        WHERE id = ?
      `).run(filePath, sha256, body.length, originalName, mimeType, row.id);
      recordChange({ entityType: 'attachment', entityId: row.id, changedBy: req.device.userId });
    });
    storeTx();

    res.json({ uuid: String(row.uuid), sha256 });
  } catch (err) {
    next(err);
  }
}, errorHandler);

// Always as a download, never displayed: an attachment may be an HTML file. A
// damaged file throws (500), only a missing one is "not found".
function sendAttachment(res: Response, row: AttachmentRow, mimeType?: string): void {
  const content = readAttachment(row.file_path);
  if (!content) throw new SyncError(404, 'Attachment not found');
  res.attachment(row.original_name || path.basename(row.file_path));
  // After attachment(), which derives the type from the original name.
  if (mimeType) res.setHeader('Content-Type', mimeType);
  else res.type(path.extname(row.file_path) || 'bin');
  // The browser would keep the decrypted content on its disk.
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(content);
}

// Download: parent license must be readable, tombstoned or never-uploaded
// attachments answer 404 (no existence oracle for strangers).
syncRouter.get('/attachments/:uuid', authenticateDevice, (req: Request, res: Response, next: NextFunction) => {
  try {
    const actor = getAclUser(req.device.userId);
    const row = loadVisibleAttachment(req.params.uuid as string, actor, false);
    if (row.is_deleted === 1 || !row.file_path) throw new SyncError(404, 'Attachment not found');

    sendAttachment(res, row);
  } catch (err) {
    next(err);
  }
}, errorHandler);

// --- Web attachment download (Phase 2, Task 1) --------------------------------

// Router for the authenticated web download, mounted by index.ts at
// /api/attachments (the unauthenticated static /uploads mount is closed in
// the same task). The gates mirror the Phase-1 GET above, keyed by numeric
// id instead of uuid: missing row, invisible parent, tombstone, empty
// file_path, path escape or missing file all answer a plain 404, so a
// stranger cannot probe ids for existing attachments.
export const webAttachmentsRouter = Router();

// The role gate (licenses.view) mirrors GET /api/licenses/:id: the ACL decides
// which entries a user may read, the role decides whether the user may use the
// license API at all.
webAttachmentsRouter.get('/:id/file', authenticateToken, checkPermission('licenses.view'), (req: Request, res: Response, next: NextFunction) => {
  try {
    const actor = getAclUser(req.user.userId);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) throw new SyncError(404, 'Attachment not found');

    const row = db().prepare('SELECT * FROM attachments WHERE id = ?').get(id) as AttachmentRow | undefined;
    if (!row) throw new SyncError(404, 'Attachment not found');
    const parent = db().prepare('SELECT * FROM licenses WHERE id = ?').get(row.license_id) as LicenseRow | undefined;
    if (!parent || !canRead(actor, parent)) throw new SyncError(404, 'Attachment not found');
    if (row.is_deleted === 1 || !row.file_path) throw new SyncError(404, 'Attachment not found');

    // The stored mime type wins over the file extension.
    const mimeType = typeof row.mime_type === 'string' && row.mime_type.trim()
      ? row.mime_type.trim()
      : 'application/octet-stream';
    sendAttachment(res, row, mimeType);
  } catch (err) {
    next(err);
  }
}, errorHandler);

// Without authenticateDevice, which answers 410 to exactly these devices.
syncRouter.post('/wipe-done', (req: Request, res: Response) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Device token required' });
  if (!confirmWipe(token)) return res.status(403).json({ error: 'Invalid device token' });
  res.json({ success: true });
});

syncRouter.get('/devices', authenticateDevice, (req: Request, res: Response) => {
  res.json(listDevices(req.device.userId));
});

syncRouter.delete('/devices/:deviceId', authenticateDevice, (req: Request, res: Response, next: NextFunction) => {
  try {
    const deviceId = Number(req.params.deviceId);
    if (!Number.isInteger(deviceId) || deviceId < 1) {
      throw new SyncError(400, 'Invalid device id');
    }
    const row = db().prepare('SELECT user_id FROM devices WHERE id = ?').get(deviceId) as
      | { user_id: number }
      | undefined;
    if (!row) throw new SyncError(404, 'Device not found');
    if (row.user_id !== req.device.userId) throw new SyncError(403, 'Not allowed to revoke this device');
    // Only itself: a stolen device must not sign off the others.
    if (deviceId !== req.device.deviceId) throw new SyncError(403, 'A device can only sign off itself');
    revokeDevice(req.device.userId, deviceId);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}, errorHandler);
