// Tests for the attachment sync (Task 8, Phase 1 Server-Sync): metadata via
// POST /api/sync/push, binary content upload with SHA-256 verification and
// downloads behind the parent license ACL.
//
// The real index.ts starts the server at module load and must not be
// imported in tests, so a small supertest app mounts the routers the same
// way the production server does.
//
// TEST-IMPORT RULE: import `./helpers.js` first -- it sets LIVAULT_DB_PATH
// and LIVAULT_UPLOAD_DIR (isolated temp dirs) before `../database.js` and
// the routes are evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { getAclUser } from '../sync/acl.js';
import type { AclUser } from '../sync/acl.js';
import { createLicense } from '../sync/licensing.js';
import { registerDevice } from '../sync/devices.js';
import { syncRouter } from '../sync/routes.js';
import { uploadDir } from '../config.js';
import { readAttachment } from '../attachment-files.js';

const app = express();
app.use(express.json());
app.use('/api/sync', syncRouter);

// --- Fixtures ---------------------------------------------------------------

let syncerUser: AclUser;
let otherUser: AclUser;

function createUserWithGroup(username: string, group: 'Benutzer' | null): AclUser {
  const db = getDb();
  const id = Number(db.prepare(
    'INSERT INTO users (username, email, password_hash, full_name, is_admin) VALUES (?, ?, ?, ?, 0)'
  ).run(username, `${username}@localhost`, bcrypt.hashSync(`pw-${username}`, 10), username).lastInsertRowid);
  if (group) {
    const gid = (db.prepare('SELECT id FROM groups WHERE name = ?').get(group) as { id: number }).id;
    db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(id, gid);
  }
  return getAclUser(id);
}

let deviceNameCounter = 0;
function freshDevice(user: AclUser): string {
  deviceNameCounter++;
  const username = usernameOf(user);
  const password = username === 'admin' ? 'admin123' : `pw-${username}`;
  return registerDevice(username, password, undefined, `${username}-device-${deviceNameCounter}`, 'test').token;
}

function usernameOf(user: AclUser): string {
  return (getDb().prepare('SELECT username FROM users WHERE id = ?').get(user.userId) as { username: string }).username;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// Used by tests that explicitly exercise an upload with a content type.
const octetStream = { 'Content-Type': 'application/octet-stream' };

// 32-hex test uuid, unique per call.
let uuidCounter = 0;
const testUuid = (prefix: string): string =>
  `${prefix}${String(uuidCounter++).padStart(4, '0')}${'a'.repeat(32 - prefix.length - 4)}`;

const pushOne = (token: string, change: unknown) =>
  request(app).post('/api/sync/push').set(bearer(token)).send({ changes: [change] });

function attachmentRow(uuid: string): any {
  return getDb().prepare('SELECT * FROM attachments WHERE uuid = ?').get(uuid) as any;
}

function attachmentRevision(uuid: string): number {
  return Number((getDb().prepare(
    "SELECT COALESCE(MAX(revision), 0) AS m FROM sync_changelog WHERE entity_type = 'attachment' AND entity_uuid = ?"
  ).get(uuid) as { m: number }).m);
}

const sha256Of = (buffer: Buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// Regression pin: without LIVAULT_UPLOAD_DIR the default must resolve to the
// app/server/uploads, the directory install and update scripts preserve.
it('default upload dir is app/server/uploads', () => {
  const previous = process.env.LIVAULT_UPLOAD_DIR;
  delete process.env.LIVAULT_UPLOAD_DIR;
  try {
    // this file is app/server/__tests__/... -> one level up is app/server/
    const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const expected = path.resolve(serverDir, '..', 'server', 'uploads');
    expect(uploadDir()).toBe(expected);
  } finally {
    process.env.LIVAULT_UPLOAD_DIR = previous;
  }
});

// Creates a private license for the user and pushes attachment metadata for
// it; returns { licenseUuid, attUuid }.
async function fixtureAttachment(user: AclUser, description: string, fields: Record<string, any> = {}): Promise<{ licenseUuid: string; attUuid: string; token: string }> {
  const token = freshDevice(user);
  const { uuid: licenseUuid } = createLicense({ description }, user);
  const attUuid = testUuid('a');
  const res = await pushOne(token, {
    entity_type: 'attachment',
    uuid: attUuid,
    base_revision: 0,
    fields: { license_uuid: licenseUuid, original_name: 'foto.txt', file_size: 10, mime_type: 'text/plain', ...fields },
    changed_at: new Date().toISOString()
  });
  expect(res.status).toBe(200);
  return { licenseUuid, attUuid, token };
}

beforeAll(() => {
  createTestDb();
  syncerUser = createUserWithGroup('syncer', 'Benutzer');
  otherUser = createUserWithGroup('other', 'Benutzer');
});
afterAll(() => closeTestDb());

describe('sync attachment metadata push', () => {
  it('push creates attachment metadata for an own license', async () => {
    const token = freshDevice(syncerUser);
    const { uuid: licenseUuid } = createLicense({ description: 'Mit Anhang' }, syncerUser);
    const attUuid = testUuid('a');

    const res = await pushOne(token, {
      entity_type: 'attachment',
      uuid: attUuid,
      base_revision: 0,
      fields: { license_uuid: licenseUuid, original_name: 'foto.txt', file_size: 12, mime_type: 'text/plain' },
      changed_at: new Date().toISOString()
    });
    expect(res.status).toBe(200);
    expect(res.body.results[0].status).toBe('created');

    const row = attachmentRow(attUuid);
    expect(row.license_id).toBe((getDb().prepare('SELECT id FROM licenses WHERE uuid = ?').get(licenseUuid) as any).id);
    expect(row.original_name).toBe('foto.txt');
    expect(row.file_size).toBe(12);
    expect(row.mime_type).toBe('text/plain');
    expect(row.is_deleted).toBe(0);
    expect(attachmentRevision(attUuid)).toBe(1);
  });

  it('accepts an idempotent base_revision 0 retry for the same attachment parent', async () => {
    const token = freshDevice(syncerUser);
    const licenseUuid = createLicense({ description: 'Retry-Anhang' }, syncerUser).uuid;
    const attUuid = testUuid('a');
    const changedAt = new Date(Date.now() - 60_000).toISOString();
    const change = {
      entity_type: 'attachment', uuid: attUuid, base_revision: 0,
      fields: { license_uuid: licenseUuid, original_name: 'retry.txt', file_size: 4, mime_type: 'text/plain' },
      changed_at: changedAt,
    };

    const created = await pushOne(token, change);
    expect(created.body.results[0].status).toBe('created');
    const retried = await pushOne(token, change);
    expect(retried.body.results[0].status).toBe('merged');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM attachments WHERE uuid = ?').get(attUuid)).toEqual({ count: 1 });

    const otherLicenseUuid = createLicense({ description: 'Other parent' }, syncerUser).uuid;
    const moved = await pushOne(token, {
      ...change,
      fields: { ...change.fields, license_uuid: otherLicenseUuid },
    });
    expect(moved.body.results[0].status).toBe('rejected');
    expect(attachmentRow(attUuid).license_id).toBe(
      (getDb().prepare('SELECT id FROM licenses WHERE uuid = ?').get(licenseUuid) as { id: number }).id,
    );
  });

  it('push rejects metadata for a foreign or unknown parent license', async () => {
    const foreignToken = freshDevice(syncerUser);
    const { uuid: foreignLicense } = createLicense({ description: 'Privat' }, otherUser);

    // unknown parent license
    const unknown = await pushOne(foreignToken, {
      entity_type: 'attachment', uuid: testUuid('a'), base_revision: 0,
      fields: { license_uuid: testUuid('f'), original_name: 'x.txt' }, changed_at: new Date().toISOString()
    });
    expect(unknown.body.results[0].status).toBe('rejected');
    expect(unknown.body.results[0].reason).toContain('visible to this user');

    // existing but invisible parent (existence oracle avoided)
    const foreign = await pushOne(foreignToken, {
      entity_type: 'attachment', uuid: testUuid('a'), base_revision: 0,
      fields: { license_uuid: foreignLicense, original_name: 'x.txt' }, changed_at: new Date().toISOString()
    });
    expect(foreign.body.results[0].status).toBe('rejected');
    expect(foreign.body.results[0].reason).toContain('visible to this user');

    // foreign but VISIBLE parent still must not be writable
    const shared = createLicense({ description: 'Gruppe', visibility: 'group' }, otherUser).uuid;
    const group = await pushOne(foreignToken, {
      entity_type: 'attachment', uuid: testUuid('a'), base_revision: 0,
      fields: { license_uuid: shared, original_name: 'x.txt' }, changed_at: new Date().toISOString()
    });
    expect(group.body.results[0].status).toBe('rejected');
    expect(group.body.results[0].reason).toContain('not allowed to edit this license');
  });

  it('push applies metadata updates and tombstones via deleted flag', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Update-Anhang');

    const applied = await pushOne(token, {
      entity_type: 'attachment', uuid: attUuid, base_revision: 1,
      fields: { original_name: 'foto-v2.txt' }, changed_at: new Date().toISOString()
    });
    expect(applied.body.results[0].status).toBe('applied');
    const row = attachmentRow(attUuid);
    expect(row.original_name).toBe('foto-v2.txt');
    expect(row.is_deleted).toBe(0);
    const revisionAfterUpdate = attachmentRevision(attUuid);
    expect(revisionAfterUpdate).toBe(2);

    const tombstone = await pushOne(token, {
      entity_type: 'attachment', uuid: attUuid, base_revision: revisionAfterUpdate,
      deleted: true, changed_at: new Date().toISOString()
    });
    expect(tombstone.body.results[0].status).toBe('applied');
    expect(attachmentRow(attUuid).is_deleted).toBe(1);
    const tombstoneLog = getDb().prepare(
      "SELECT deleted FROM sync_changelog WHERE entity_type = 'attachment' AND entity_uuid = ? ORDER BY id DESC LIMIT 1"
    ).get(attUuid) as { deleted: number };
    expect(tombstoneLog.deleted).toBe(1);
  });

  it('push rejects license_uuid on attachment updates', async () => {
    const { attUuid, licenseUuid, token } = await fixtureAttachment(syncerUser, 'Umzug-Anhang');

    const res = await pushOne(token, {
      entity_type: 'attachment', uuid: attUuid, base_revision: 1,
      fields: { license_uuid: licenseUuid, original_name: 'versetzt.txt' }, changed_at: new Date().toISOString()
    });
    expect(res.body.results[0].status).toBe('rejected');
    expect(res.body.results[0].reason).toContain('license_uuid');
    expect(attachmentRow(attUuid).original_name).toBe('foto.txt');
  });

  it('push rejects unknown fields and non-zero base_revision for creation', async () => {
    const token = freshDevice(syncerUser);
    const foreign = await pushOne(token, {
      entity_type: 'attachment', uuid: testUuid('a'), base_revision: 3,
      fields: { license_uuid: testUuid('f'), original_name: 'x.txt' }, changed_at: new Date().toISOString()
    });
    expect(foreign.body.results[0].status).toBe('rejected');
    expect(foreign.body.results[0].reason).toContain('base_revision');

    const noteField = await pushOne(token, {
      entity_type: 'attachment', uuid: testUuid('a'), base_revision: 0,
      fields: { license_uuid: testUuid('f'), evil_field: 'x' }, changed_at: new Date().toISOString()
    });
    expect(noteField.body.results[0].status).toBe('rejected');
    expect(noteField.body.results[0].reason).toContain('whitelist');
  });
});

describe('sync attachment content endpoints', () => {
  it('upload writes the file, records sha256/file_size and bumps the revision', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Upload-Anhang');
    const content = Buffer.from('livault test content');
    const hash = sha256Of(content);

    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', hash).set('x-original-name', 'foto test.txt')
      .send(content);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ uuid: attUuid, sha256: hash });

    const file = path.join(testUploadDir, `${attUuid}.txt`);
    expect(fs.existsSync(file)).toBe(true);
    expect(readAttachment(`${attUuid}.txt`)).toEqual(content);

    const row = attachmentRow(attUuid);
    expect(row.sha256).toBe(hash);
    expect(row.file_size).toBe(content.length);
    expect(row.original_name).toBe('foto_test.txt');
    expect(row.file_path).toBe(`${attUuid}.txt`);
    expect(row.mime_type).toBe('application/octet-stream');
    expect(attachmentRevision(attUuid)).toBe(2);
  });

  it('accepts a binary upload without Content-Type and preserves metadata MIME type', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Upload-ohne-MIME', { mime_type: 'application/pdf' });
    const content = Buffer.from([0, 1, 2, 255]);
    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set('x-sha256', sha256Of(content)).send(content);

    expect(res.status).toBe(200);
    expect(attachmentRow(attUuid).mime_type).toBe('application/pdf');
    expect(readAttachment(`${attUuid}.bin`)).toEqual(content);
  });

  it('rejects a mismatched hash with 400 and writes nothing', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Mismatch-Anhang');
    const content = Buffer.from('richtiger Inhalt');
    const wrongHash = sha256Of(Buffer.from('ein anderer Inhalt'));

    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', wrongHash).send(content);
    expect(res.status).toBe(400);

    const revisionBefore = attachmentRevision(attUuid);
    // neither the default extension nor an attacker variant leaves a file behind
    expect(fs.existsSync(path.join(testUploadDir, `${attUuid}.bin`))).toBe(false);
    expect(fs.existsSync(path.join(testUploadDir, `${attUuid}.txt`))).toBe(false);
    const row = attachmentRow(attUuid);
    expect(row.sha256).toBeNull();
    expect(row.file_size).toBe(10);
    expect(row.file_path).toBe('');
    expect(attachmentRevision(attUuid)).toBe(revisionBefore);
  });

  it('rejects an upload without a valid x-sha256 header', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Header-Anhang');
    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).send(Buffer.from('kein header'));
    expect(res.status).toBe(400);
  });

  it('answers 404 for uploads and downloads of unknown attachments', async () => {
    const token = freshDevice(syncerUser);
    const hash = sha256Of(Buffer.from('unbekannt'));
    const put = await request(app).put(`/api/sync/attachments/${testUuid('a')}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', hash).send(Buffer.from('unbekannt'));
    expect(put.status).toBe(404);

    const get = await request(app).get(`/api/sync/attachments/${testUuid('a')}`).set(bearer(token));
    expect(get.status).toBe(404);
  });

  it('answers 404 for uploads to a license the user cannot read', async () => {
    const { attUuid } = await fixtureAttachment(syncerUser, 'Fremder Anhang');
    const strangerToken = freshDevice(otherUser);

    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(strangerToken)).set(octetStream).set('x-sha256', sha256Of(Buffer.from('fremd'))).send(Buffer.from('fremd'));
    expect(res.status).toBe(404);
  });

  it('download roundtrips identical bytes for the owner', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Download-Anhang');
    const content = Buffer.from('anhaeng-inhalt-binary \u00e4\u00f6\u00fc');
    const upload = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', sha256Of(content)).set('x-original-name', 'beleg.jpg')
      .send(content);
    expect(upload.status).toBe(200);

    const res = await request(app).get(`/api/sync/attachments/${attUuid}`).set(bearer(token));
    expect(res.status).toBe(200);
    // res.download derives the content-type from the file extension
    expect(res.headers['content-type']).toContain('image/jpeg');
    expect(Buffer.from(res.body)).toEqual(content);
  });

  it('download works for a group member of the parent license', async () => {
    const groupToken = freshDevice(syncerUser);
    const license = createLicense({ description: 'Gruppen-Lizenz', visibility: 'group' }, syncerUser);
    const attUuid = testUuid('a');
    await pushOne(groupToken, {
      entity_type: 'attachment', uuid: attUuid, base_revision: 0,
      fields: { license_uuid: license.uuid, original_name: 'gruppe.txt', file_size: 0 }, changed_at: new Date().toISOString()
    });
    const content = Buffer.from('gruppen-anhang');
    await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(groupToken)).set(octetStream).set('x-sha256', sha256Of(content)).send(content);

    const res = await request(app).get(`/api/sync/attachments/${attUuid}`).set(bearer(freshDevice(otherUser)));
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body)).toEqual(content);
  });

  it('download is 404 for a stranger without any share', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Privater Download');
    const content = Buffer.from('privat');
    expect((await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', sha256Of(content)).send(content)).status).toBe(200);

    const res = await request(app).get(`/api/sync/attachments/${attUuid}`).set(bearer(freshDevice(otherUser)));
    expect(res.status).toBe(404);
  });

  it('keeps hostile original names inside the upload dir and preserves stored names', async () => {
    const { attUuid, token } = await fixtureAttachment(syncerUser, 'Traversal-Anhang');
    const content = Buffer.from('traversal');
    const res = await request(app).put(`/api/sync/attachments/${attUuid}/content`)
      .set(bearer(token)).set(octetStream).set('x-sha256', sha256Of(content))
      .set('x-original-name', '../../etc/shadow').send(content);
    expect(res.status).toBe(200);

    // single-segment uuid file inside the upload dir, no traversed directory
    const row = attachmentRow(attUuid);
    expect(row.file_path).toBe(`${attUuid}.bin`);
    expect(fs.existsSync(path.join(testUploadDir, `${attUuid}.bin`))).toBe(true);
    expect(fs.existsSync(path.join(testUploadDir, 'etc'))).toBe(false);
    for (const entry of fs.readdirSync(testUploadDir, { withFileTypes: true })) {
      expect(entry.isDirectory()).toBe(false);
      expect(entry.name.includes('..')).toBe(false);
      expect(entry.name.startsWith('..')).toBe(false);
    }

    // without x-original-name the stored original_name survives (COALESCE)
    const unnamed = await fixtureAttachment(syncerUser, 'Ohne-Namen-Anhang');
    const up = await request(app).put(`/api/sync/attachments/${unnamed.attUuid}/content`)
      .set(bearer(unnamed.token)).set(octetStream).set('x-sha256', sha256Of(content)).send(content);
    expect(up.status).toBe(200);
    const row2 = attachmentRow(unnamed.attUuid);
    expect(row2.original_name).toBe('foto.txt');
    expect(row2.file_path).toBe(`${unnamed.attUuid}.bin`);
  });

  it('download is 404 for deleted attachments and before any upload', async () => {
    // never uploaded: only metadata exists (file_path empty)
    const metadata = await fixtureAttachment(syncerUser, 'Nur Metadaten');
    const noContent = await request(app).get(`/api/sync/attachments/${metadata.attUuid}`).set(bearer(metadata.token));
    expect(noContent.status).toBe(404);

    // uploaded, then tomstoned via attachment delete push
    const uploaded = await fixtureAttachment(syncerUser, 'Geloeschter Anhang');
    const content = Buffer.from('geloescht');
    await request(app).put(`/api/sync/attachments/${uploaded.attUuid}/content`)
      .set(bearer(uploaded.token)).set(octetStream).set('x-sha256', sha256Of(content)).send(content);
    const revision = attachmentRevision(uploaded.attUuid);
    await pushOne(uploaded.token, {
      entity_type: 'attachment', uuid: uploaded.attUuid, base_revision: revision,
      deleted: true, changed_at: new Date().toISOString()
    });
    const res = await request(app).get(`/api/sync/attachments/${uploaded.attUuid}`).set(bearer(uploaded.token));
    expect(res.status).toBe(404);
  });
});
