// Regression tests for the web API on the complete app (app.ts): leftover
// upload files, CSV export delimiters, one upload directory for all routes and
// requests without a body.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';

const { app } = await import('../app.js');
const { readAttachment } = await import('../attachment-files.js');

let admin: { Authorization: string };
let editor: { Authorization: string };
const uploads = () => fs.readdirSync(testUploadDir);
const bearer = (userId: number, username: string, isAdmin: number) =>
  ({ Authorization: `Bearer ${jwt.sign({ userId, username, isAdmin }, JWT_SECRET)}` });
const addLicense = async (fields: object) =>
  (await request(app).post('/api/licenses').set(admin).send({ status: 'active', ...fields })).body.id as number;

beforeAll(async () => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  const row = getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
  admin = bearer(row.id, 'admin', 1);
  const res = await request(app).post('/api/users').set(admin)
    .send({ username: 'edi', email: 'e@t', password: 'pw', isActive: 1, isAdmin: 0 });
  editor = bearer(res.body.id, 'edi', 0);
});
afterAll(() => closeTestDb());

describe('uploaded files do not stay behind', () => {
  const csv = Buffer.from('Name;Key\nGeheim;K1\n');

  it.each(['{', 'null', '[]', '"x"'])('CSV import with invalid mappings %s', async (mappings) => {
    const res = await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', mappings).attach('file', csv, 'i.csv');
    expect(res.status).toBe(400);
    expect(uploads()).toEqual([]);
  });

  it('CSV import and preview, also beyond the preview limit', async () => {
    const full = await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', '{"description":"Name"}').attach('file', csv, 'i.csv');
    expect(full.body.imported).toBe(1);
    // More than one 64 KB piece, with umlauts across the borders.
    const names = Array.from({ length: 1500 }, (_, i) => `Größe-${i}-${'ä'.repeat(40)}`);
    const big = await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', '{"description":"Name"}').attach('file', Buffer.from(['Name', ...names].join('\n')), 'b.csv');
    expect(big.body).toMatchObject({ imported: 1500, failed: 0 });
    expect(getDb().prepare("SELECT description FROM licenses WHERE description LIKE 'Größe-%' ORDER BY id").pluck().all()).toEqual(names);
    getDb().prepare("DELETE FROM licenses WHERE description LIKE 'Größe-%'").run();
    const long = Buffer.from('Name\n' + 'x\n'.repeat(5000));
    const preview = await request(app).post('/api/import/csv').set(admin).attach('file', long, 'l.csv');
    expect(preview.body.preview).toHaveLength(100);
    expect(uploads()).toEqual([]);
  });

  it('attachment for a missing, invisible or read-only license', async () => {
    const send = (id: number, who: object) => request(app).post(`/api/licenses/${id}/attachments`)
      .set(who).attach('file', Buffer.from('x'), 'x.txt');
    expect((await send(99999, admin)).status).toBe(404);
    const id = await addLicense({ description: 'Privat' });
    expect((await send(id, editor)).status).toBe(404);
    const edi = getDb().prepare("SELECT id FROM users WHERE username = 'edi'").get() as { id: number };
    const share = await request(app).post(`/api/licenses/${id}/shares`).set(admin)
      .send({ user_id: edi.id, can_edit: false });
    expect(share.status).toBeLessThan(300);
    expect((await send(id, editor)).status).toBe(403);
    expect(uploads()).toEqual([]);
  });

  it('exports write no temporary files', async () => {
    const before = uploads();
    await request(app).get('/api/export/csv').set(admin).expect(200);
    await request(app).get('/api/audit-log/export').set(admin).expect(200);
    expect(uploads()).toEqual(before);
  });
});

describe('CSV export delimiter', () => {
  beforeAll(async () => {
    await addLicense({ description: 'Tab\tund "Zitat"', product: 'a;b', version: 'c|d', notes: 'z1\nz2' });
  });
  const lines = async (delimiter: string) =>
    (await request(app).get('/api/export/csv').query({ delimiter }).set(admin).expect(200)).text;

  it('tab separates the columns and quotes fields containing it', async () => {
    const text = await lines('tab');
    expect(text.split('\n')[0].split('\t')).toHaveLength(23);
    expect(text).toContain('"Tab\tund ""Zitat"""\ta;b\tc|d\t');
  });

  it('other single characters work, unusable ones fall back to semicolon', async () => {
    expect((await lines('|')).split('\n')[0]).toContain('Name|Produkt');
    for (const bad of ['"', '\n', '\r', 'xx']) {
      expect((await lines(bad)).split('\n')[0]).toContain('Name;Produkt');
    }
  });
});

it('web upload, download and delete use LIVAULT_UPLOAD_DIR', async () => {
  const id = await addLicense({ description: 'Anhang' });
  const up = await request(app).post(`/api/licenses/${id}/attachments`).set(admin)
    .attach('file', Buffer.from('hallo'), 'a.txt').expect(201);
  expect(uploads()).toHaveLength(1);
  expect(readAttachment(uploads()[0])?.toString()).toBe('hallo');
  await request(app).get(`/api/attachments/${up.body.id}/file`).set(admin).expect(200);
  await request(app).delete(`/api/attachments/${up.body.id}`).set(admin).expect(200);
  expect(uploads()).toEqual([]);
});

describe('requests without a body answer 400', () => {
  it.each([
    ['post', '/api/auth/login'], ['post', '/api/auth/device'],
    ['post', '/api/licenses'], ['post', '/api/licenses/archive'], ['post', '/api/licenses/bulk-delete'],
    ['post', '/api/licenses/duplicates/merge'], ['post', '/api/licenses/bulk-edit'],
    ['post', '/api/import/csv'], ['post', '/api/import/csv/full'], ['post', '/api/import/csv/confirm'],
    ['post', '/api/users'], ['put', '/api/users/:user'], ['post', '/api/users/:user/groups'],
    ['post', '/api/groups'], ['put', '/api/groups/:group'], ['post', '/api/groups/:group/permissions'],
    ['post', '/api/user/settings'], ['post', '/api/user/password'], ['post', '/api/user/2fa/verify'],
    ['post', '/api/audit-log/retention'], ['post', '/api/restore'],
  ] as Array<['post' | 'put', string]>)('%s %s', async (method, url) => {
    const id = await addLicense({ description: 'Body' });
    const one = (sql: string) => String((getDb().prepare(sql).get() as { id: number }).id);
    const target = url.replace(':id', String(id))
      .replace(':user', one("SELECT id FROM users WHERE username = 'edi'"))
      .replace(':group', one("SELECT id FROM groups WHERE name = 'Benutzer'"));
    const user = () => getDb().prepare("SELECT * FROM users WHERE username = 'edi'").get();
    const before = user();
    const res = await request(app)[method](target).set(admin);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    // An empty update must not deactivate or blank the account.
    expect(user()).toEqual(before);
  });
});

describe('design per user', () => {
  const me = async (who: { Authorization: string }) => (await request(app).get('/api/auth/me').set(who)).body.design;
  const save = (design: unknown) => request(app).post('/api/user/settings').set(editor).send({ design });

  it('starts with the default, stores the choice for this user only and rejects anything else', async () => {
    expect(await me(editor)).toBe('classic');
    expect((await save('timeline')).status).toBe(200);
    expect(await me(editor)).toBe('timeline');
    expect(await me(admin)).toBe('classic');
    for (const bad of ['neon', '', null, 1, ['classic']]) expect((await save(bad)).status).toBe(400);
    expect(await me(editor)).toBe('timeline');
  });
});

describe('CSV fields that a spreadsheet would run as a formula', () => {
  const secrets = ['=1+1', '+a', '-b', '@c', "'=d", "''=e", "'f", 'g=h'];
  const exported = ["'=1+1", "'+a", "'-b", "'@c", "''=d", "'''=e", "'f", 'g=h'];

  it('are exported as text and imported unchanged', async () => {
    for (const s of secrets) await addLicense({ description: `Formel ${s}`, password: s, installations_count: -1 });
    const text = (await request(app).get('/api/export/csv').set(admin).expect(200)).text;
    const rows = text.split('\n').filter(l => l.startsWith('Formel ')).map(l => l.split(';'));
    expect(rows.map(r => r[9]).sort()).toEqual([...exported].sort());
    expect(rows.every(r => r[15] === '-1')).toBe(true); // numbers stay numbers

    const preview = await request(app).post('/api/import/csv').set(admin).attach('file', Buffer.from(text), 'e.csv');
    const shown = (preview.body.preview as Record<string, string>[]).filter(r => r.Name.startsWith('Formel '));
    expect(shown.map(r => r.Kennwort).sort()).toEqual([...secrets].sort());

    getDb().prepare("DELETE FROM licenses WHERE description LIKE 'Formel %'").run();
    await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', '{"description":"Name","password":"Kennwort"}')
      .attach('file', Buffer.from(text), 'e.csv').expect(200);
    const back = getDb().prepare("SELECT password FROM licenses WHERE description LIKE 'Formel %'").all() as { password: string }[];
    expect(back.map(r => r.password).sort()).toEqual([...secrets].sort());
  });
});
