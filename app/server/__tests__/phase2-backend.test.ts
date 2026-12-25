// Tests for Phase 2, Task 1 (backend): the authenticated web attachment
// download (GET /api/attachments/:id/file), the /api/directory endpoint and
// the audit trail of the share/visibility handlers.
//
// The real index.ts starts the server at module load and must not be
// imported in tests, so the directory logic lives in sync/directory.ts and
// the routers are mounted on a small supertest app exactly as index.ts does.
//
// TEST-IMPORT RULE: import `./helpers.js` first -- it sets LIVAULT_DB_PATH
// and LIVAULT_UPLOAD_DIR (isolated temp dirs) before `../database.js` and
// every database-touching module is evaluated.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { getAclUser, canRead } from '../sync/acl.js';
import type { AclUser } from '../sync/acl.js';
import { createLicense } from '../sync/licensing.js';

// Dynamic imports of the modules under test (kept after the helpers import
// so the isolated test database is configured before they evaluate).
const { webAttachmentsRouter } = await import('../sync/routes.js');
const { directoryRouter, listDirectory } = await import('../sync/directory.js');
const { sharesRouter } = await import('../sync/shares.js');

const app = express();
app.use(express.json());
app.use('/api/directory', directoryRouter);
app.use('/api/attachments', webAttachmentsRouter);
app.use('/api/licenses', sharesRouter);

// --- Fixtures ---------------------------------------------------------------

let owner: AclUser;
let stranger: AclUser;
// A user that belongs to no group at all, hence holds no licenses.* permission.
let noRole: AclUser;

function createUserWithGroup(username: string, group: 'Benutzer' | null): AclUser {
  const db = getDb();
  const id = Number(db.prepare(
    'INSERT INTO users (username, email, password_hash, full_name, is_active, is_admin) VALUES (?, ?, ?, ?, 1, 0)'
  ).run(username, `${username}@example.com`, bcrypt.hashSync(`pw-${username}`, 10), `Vollname ${username}`).lastInsertRowid);
  if (group) {
    const gid = (db.prepare('SELECT id FROM groups WHERE name = ?').get(group) as { id: number }).id;
    db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?, ?)').run(id, gid);
  }
  return getAclUser(id);
}

const webToken = (user: AclUser): string => {
  const row = getDb().prepare('SELECT username, is_admin FROM users WHERE id = ?')
    .get(user.userId) as { username: string; is_admin: number };
  // Same payload shape as /api/auth/login (routes/auth.ts).
  return jwt.sign(
    { userId: user.userId, username: row.username, isAdmin: !!row.is_admin },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
};

const bearer = (user: AclUser) => ({ Authorization: `Bearer ${webToken(user)}` });

// Inserts an attachment row directly (the web upload path via multer is not
// part of this task) and optionally creates the physical file. The bare
// file_path variant mirrors legacy web uploads (multer filename, no uuid).
let attCounter = 0;
function fixtureAttachment(
  user: AclUser,
  options: {
    description?: string;
    original_name?: string;
    mime_type?: string | null;
    file_path?: string;
    content?: Buffer;
    is_deleted?: number;
  } = {}
): { licenseId: number; attachmentId: number; uuid: string } {
  const db = getDb();
  const { id: licenseId } = createLicense({ description: options.description || 'Testlizenz' }, user);
  attCounter++;
  const uuid = `b${String(attCounter).padStart(4, '0')}${'a'.repeat(32 - 5)}`;
  const originalName = options.original_name || 'anhang.pdf';
  const filePath = options.file_path !== undefined
    ? options.file_path
    : `${uuid}.pdf`;
  const result = db.prepare(`
    INSERT INTO attachments (license_id, filename, original_name, file_path, file_size, mime_type, uuid, updated_at, is_deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
  `).run(
    licenseId,
    filePath,
    originalName,
    filePath,
    options.content?.length ?? 0,
    options.mime_type || null,
    uuid,
    options.is_deleted ?? 0
  );
  const attachmentId = Number(result.lastInsertRowid);
  if (options.content) {
    fs.mkdirSync(testUploadDir, { recursive: true });
    fs.writeFileSync(path.join(testUploadDir, filePath), options.content);
  }
  return { licenseId, attachmentId, uuid };
}

beforeAll(() => {
  createTestDb();
  owner = createUserWithGroup('owner', 'Benutzer');
  stranger = createUserWithGroup('stranger', 'Benutzer');
  noRole = createUserWithGroup('norole', null);
});
afterAll(() => closeTestDb());

// --- GET /api/attachments/:id/file -------------------------------------------

describe('GET /api/attachments/:id/file', () => {
  it('requires a token', async () => {
    const fixture = fixtureAttachment(owner, { content: Buffer.from('x') });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`);
    expect(res.status).toBe(401);
  });

  it('serves byte-identical content with original name and mime type to the owner', async () => {
    const content = Buffer.from('anhaeng-inhalt-aeo \u00e4\u00f6\u00fc');
    const fixture = fixtureAttachment(owner, {
      original_name: 'dokument test.pdf',
      mime_type: 'application/pdf',
      content
    });

    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body)).toEqual(content);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toContain('dokument test.pdf');
  });

  it('answers 404 for a stranger without any share (no existence oracle)', async () => {
    const fixture = fixtureAttachment(owner, { content: Buffer.from('privat') });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(stranger));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Attachment not found' });
  });

  it('answers 404 for unknown ids', async () => {
    const res = await request(app).get('/api/attachments/99999999/file').set(bearer(owner));
    expect(res.status).toBe(404);
  });

  it('answers 404 for deleted attachments', async () => {
    const fixture = fixtureAttachment(owner, { content: Buffer.from('geloescht'), is_deleted: 1 });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(404);
  });

  it('answers 404 when no file path is stored', async () => {
    const fixture = fixtureAttachment(owner, { file_path: '' });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(404);
  });

  it('answers 404 when the file is missing on disk', async () => {
    const fixture = fixtureAttachment(owner, { file_path: 'nicht-vorhanden.bin' });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(404);
  });

  it('answers 404 for a file path escaping the upload directory', async () => {
    const fixture = fixtureAttachment(owner, { file_path: '../ausbruch.bin' });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(404);
  });

  it('resolves a legacy bare multer filename inside the upload directory', async () => {
    const content = Buffer.from('legacy-inhalt');
    const fixture = fixtureAttachment(owner, {
      original_name: 'legacy.pdf',
      mime_type: 'application/pdf',
      file_path: `173456789-${attCounter + 1}-legacy.pdf`,
      content
    });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body)).toEqual(content);
  });

  it('falls back to application/octet-stream when no mime type is stored', async () => {
    const fixture = fixtureAttachment(owner, {
      original_name: 'ohne-mime.bin',
      mime_type: null,
      content: Buffer.from('noemime')
    });
    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(owner));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
  });

  it('answers 403 for a user without the licenses.view permission, even on a group-visible entry', async () => {
    const fixture = fixtureAttachment(owner, { content: Buffer.from('gruppe'), mime_type: 'text/plain' });
    getDb().prepare("UPDATE licenses SET visibility = 'group' WHERE id = ?").run(fixture.licenseId);

    // Premise: the ACL alone would allow the read (group visibility, no share needed).
    expect(canRead(noRole, { id: fixture.licenseId } as any)).toBe(true);

    const res = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(noRole));
    expect(res.status).toBe(403);
    // A role with the permission keeps working on the same entry.
    const allowed = await request(app).get(`/api/attachments/${fixture.attachmentId}/file`).set(bearer(stranger));
    expect(allowed.status).toBe(200);
  });
});

// --- GET /api/directory --------------------------------------------------------

describe('GET /api/directory', () => {
  let inactiveUsername: string;
  beforeAll(() => {
    // Deactivate a second non-fixture user so "active only" is observable.
    inactiveUsername = `inaktiv-${Date.now()}`;
    const db = getDb();
    const id = Number(db.prepare(
      'INSERT INTO users (username, email, password_hash, full_name, is_active, is_admin) VALUES (?, ?, ?, ?, 0, 0)'
    ).run(inactiveUsername, `${inactiveUsername}@example.com`, bcrypt.hashSync('pw', 10), 'Inaktiv').lastInsertRowid);
    void id;
  });

  it('requires a token', async () => {
    const res = await request(app).get('/api/directory');
    expect(res.status).toBe(401);
  });

  it('lists active users and groups without private fields', async () => {
    const res = await request(app).get('/api/directory').set(bearer(owner));
    expect(res.status).toBe(200);

    expect(Object.keys(res.body).sort()).toEqual(['groups', 'users']);
    for (const user of res.body.users) {
      expect(Object.keys(user).sort()).toEqual(['full_name', 'id', 'is_active', 'username']);
      expect(user.is_active).toBe(1);
      expect(user).not.toHaveProperty('email');
      expect(user).not.toHaveProperty('password_hash');
      expect(user).not.toHaveProperty('is_admin');
    }
    for (const group of res.body.groups) {
      expect(Object.keys(group).sort()).toEqual(['id', 'name']);
    }

    const ownerEntry = res.body.users.find((u: any) => u.username === 'owner');
    expect(ownerEntry).toEqual({
      id: owner.userId,
      username: 'owner',
      full_name: 'Vollname owner',
      is_active: 1
    });
  });

  it('answers 403 for a user without the licenses.view permission', async () => {
    const res = await request(app).get('/api/directory').set(bearer(noRole));
    expect(res.status).toBe(403);
  });

  it('excludes inactive users from the directory', () => {
    const directory = listDirectory();
    expect(directory.users.some(u => u.username.startsWith('inaktiv-'))).toBe(false);
    expect(directory.users.some(u => u.username === 'owner')).toBe(true);
    // The default groups (Admin, Benutzer) exist
    expect(directory.groups.map(g => g.name)).toContain('Benutzer');
  });
});

// --- Share/visibility audit trail ------------------------------------------------

describe('share handler audit trail', () => {
  const lastAudit = (action: string): any =>
    getDb().prepare('SELECT action, entity_type, entity_id, details, details_json FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1')
      .get(action);

  it('logs share.add, share.remove and share.visibility', async () => {
    const license = createLicense({ description: 'Audit-Lizenz' }, owner);

    const targetUser = getDb().prepare('SELECT id FROM users WHERE username = ?').get('stranger') as { id: number };
    const shareRes = await request(app)
      .post(`/api/licenses/${license.id}/shares`)
      .set(bearer(owner))
      .send({ user_id: targetUser.id, can_edit: false });
    expect(shareRes.status).toBe(201);
    const addLog = lastAudit('share.add');
    expect(addLog.entity_type).toBe('license');
    expect(addLog.entity_id).toBe(license.id);
    expect(addLog.details).toContain('user:');
    expect(typeof addLog.details_json).toBe('string');

    const removeRes = await request(app)
      .delete(`/api/licenses/${license.id}/shares/${shareRes.body.id}`)
      .set(bearer(owner));
    expect(removeRes.status).toBe(200);
    const removeLog = lastAudit('share.remove');
    expect(removeLog.entity_id).toBe(license.id);
    expect(removeLog.details).toContain('target=user:stranger');
    expect(removeLog.details).toContain('can_edit=0');

    const visibilityRes = await request(app)
      .put(`/api/licenses/${license.id}/visibility`)
      .set(bearer(owner))
      .send({ visibility: 'group' });
    expect(visibilityRes.status).toBe(200);
    const visLog = lastAudit('share.visibility');
    expect(visLog.entity_type).toBe('license');
    expect(visLog.entity_id).toBe(license.id);
    expect(visLog.details).toContain('group');
  });
});
