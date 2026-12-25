// Fields since 1.7.0: vendor, license type, price, devices. Search, bulk edit, CSV, merge.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import * as fs from 'fs';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb, initDatabase } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { suggestMappings } from '../../src/lib/import-fields';

const { app } = await import('../app.js');
let admin: { Authorization: string };
let editor: { Authorization: string };
const token = (userId: number, username: string, isAdmin: number) =>
  ({ Authorization: `Bearer ${jwt.sign({ userId, username, isAdmin }, JWT_SECRET)}` });
const add = async (fields: object, who = admin) =>
  (await request(app).post('/api/licenses').set(who).send(fields).expect(201)).body.id as number;
const get = async (id: number) => (await request(app).get(`/api/licenses/${id}`).set(admin).expect(200)).body;
const put = (id: number, fields: object) => request(app).put(`/api/licenses/${id}`).set(admin).send(fields).expect(200);

beforeAll(() => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  const db = getDb();
  admin = token((db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id, 'admin', 1);
  const id = Number(db.prepare("INSERT INTO users (username, email, password_hash) VALUES ('edi', 'edi@test', 'x')").run().lastInsertRowid);
  db.prepare("INSERT INTO user_groups (user_id, group_id) SELECT ?, id FROM groups WHERE name = 'Benutzer'").run(id);
  editor = token(id, 'edi', 0);
});
afterAll(() => closeTestDb());

describe('stored values', () => {
  it('keeps valid values and drops what does not fit together', async () => {
    const id = await add({
      description: 'Office', vendor: ' Microsoft ', license_type: 'subscription', price_cents: 999, billing_cycle: 'monthly',
      installed_on: 'Laptop\n\n PC \nLaptop',
    });
    expect(await get(id)).toMatchObject({
      vendor: 'Microsoft', license_type: 'subscription', price_cents: 999, currency: 'EUR', billing_cycle: 'monthly',
      installed_on: 'Laptop\nPC', installations_count: null,
    });
    await put(id, { license_type: 'lifetime' });
    expect(await get(id)).toMatchObject({ license_type: 'lifetime', billing_cycle: null, price_cents: 999 });
    await put(id, { license_type: 'quatsch', price_cents: -5 });
    expect(await get(id)).toMatchObject({ license_type: null, price_cents: null, currency: null, vendor: 'Microsoft' });
  });

  it('an empty number stays empty, a free license costs 0', async () => {
    const id = await add({ description: 'Leer', installations_count: '', price_cents: 0 });
    expect(await get(id)).toMatchObject({ installations_count: null, price_cents: 0, currency: 'EUR' });
    await put(id, { version: '2' });
    expect((await get(id)).installations_count).toBeNull();
  });

  it('adds the columns to an older database and keeps its rows', async () => {
    const id = await add({ description: 'Bestand', notes: 'bleibt' });
    for (const c of ['vendor', 'license_type', 'price_cents', 'currency', 'billing_cycle', 'installed_on']) {
      getDb().exec(`ALTER TABLE licenses DROP COLUMN ${c}`);
    }
    initDatabase();
    initDatabase();
    expect(await get(id)).toMatchObject({ notes: 'bleibt', vendor: null, price_cents: null });
  });

  it('never writes the 2FA secret into the audit log', async () => {
    const id = await add({ description: 'Mit 2FA' });
    await put(id, { two_fa_secret: 'JBSWY3DPEHPK3PXP', two_fa_enabled: 1 });
    const log = JSON.stringify(getDb().prepare('SELECT * FROM audit_log').all());
    expect(log).toContain('2FA-Geheimnis');
    expect(log).not.toContain('JBSWY3DPEHPK3PXP');
  });
});

it('searches all fields and takes wildcards literally', async () => {
  const id = await add({
    description: 'S-Name', product: 'S-Produkt', vendor: 'S-Hersteller', license_key: 'S-Schluessel', additional_key: 'S-Zusatz',
    registered_name: 'S-Inhaber', category: 'S-Kategorie', notes: '100% S_Notiz', order_number: 'S-Bestellung', installed_on: 'S-Geraet',
    password: 'S-Kennwort',
  });
  const find = async (search: string) =>
    (await request(app).get('/api/licenses').query({ search }).set(admin).expect(200)).body.map((l: { id: number }) => l.id);
  for (const word of ['name', 'produkt', 'hersteller', 'schluessel', 'zusatz', 'inhaber', 'kategorie', '100%', 's_notiz', 'bestellung', ' geraet ']) {
    expect(await find(word), word).toEqual([id]);
  }
  for (const word of ['S-Kennwort', '%Name%', 'S_Name']) expect(await find(word), word).toEqual([]);
});

describe('bulk edit', () => {
  const bulk = (ids: unknown, fields: unknown, who = admin) =>
    request(app).post('/api/licenses/bulk-edit').set(who).send({ ids, fields });

  it('changes only entries with write access and records each for the sync', async () => {
    const own = await add({ description: 'Eigen', category: 'Alt', notes: 'bleibt' }, editor);
    const foreign = await add({ description: 'Fremd', category: 'Alt' });
    const trashed = await add({ description: 'Weg', category: 'Alt' }, editor);
    getDb().prepare('UPDATE licenses SET is_deleted = 1 WHERE id = ?').run(trashed);
    const before = (await get(own)).revision;
    const res = await bulk([own, own, foreign, trashed, 999999], { vendor: 'Adobe', category: '' }, editor).expect(200);
    expect(res.body).toMatchObject({ count: 1, skipped: 3 });
    expect(await get(own)).toMatchObject({ vendor: 'Adobe', category: '', notes: 'bleibt', revision: before + 1 });
    expect(await get(foreign)).toMatchObject({ vendor: null, category: 'Alt' });
    expect(getDb().prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'license.update.bulk'").pluck().get()).toBe(1);
  });

  it('refuses other fields and nonsense', async () => {
    const id = await add({ description: 'Schutz' });
    for (const [ids, fields] of [
      [[id], { password: 'x' }], [[id], {}], [[id], { vendor: 1 }], [[], { vendor: 'x' }], [['1'], { vendor: 'x' }], [[id], null],
    ]) await bulk(ids, fields).expect(400);
  });

  it('suggests vendors of visible entries only', async () => {
    await add({ description: 'Geheim', vendor: 'NurAdmin' });
    const names = async (who: typeof admin) => (await request(app).get('/api/vendors').set(who).expect(200)).body;
    expect(await names(admin)).toContain('NurAdmin');
    expect(await names(editor)).not.toContain('NurAdmin');
  });
});

describe('CSV', () => {
  it('exports and imports the new fields unchanged', async () => {
    const values = {
      vendor: 'Ableton; AG', license_type: 'subscription', price_cents: 123456, currency: 'USD', billing_cycle: 'yearly',
      installed_on: 'Studio\nLaptop', installations_count: 3,
    };
    await add({ description: 'Rundreise', ...values });
    const text = (await request(app).get('/api/export/csv').set(admin).expect(200)).text;
    expect(text).toContain(';Abo;1234,56;USD;Jährlich;');
    const headers = text.split('\n')[0].split(';');
    const mappings = suggestMappings(headers);
    expect(Object.keys(mappings)).toHaveLength(headers.length);
    getDb().prepare("DELETE FROM licenses WHERE description = 'Rundreise'").run();
    await request(app).post('/api/import/csv/full').set(admin).field('mappings', JSON.stringify(mappings))
      .attach('file', Buffer.from(text), 'e.csv').expect(200);
    expect(getDb().prepare("SELECT * FROM licenses WHERE description = 'Rundreise'").get()).toMatchObject(values);
  });

  it('still recognizes the headers of older exports', () => {
    expect(suggestMappings(['Beschreibung', 'Installationen'])).toEqual({ description: 'Beschreibung', installations_count: 'Installationen' });
  });

  it('keeps an unreadable price as a note', async () => {
    await request(app).post('/api/import/csv/confirm').set(admin)
      .send({ data: [{ description: 'Gratis', price_cents: 'gratis', notes: 'Hinweis' }] }).expect(200);
    expect(getDb().prepare("SELECT notes, price_cents FROM licenses WHERE description = 'Gratis'").get())
      .toEqual({ notes: 'Hinweis\nPreis: gratis', price_cents: null });
  });
});

it('merging takes price with its currency and collects the devices', async () => {
  const master = await add({ description: 'M', license_key: 'GLEICH', license_type: 'subscription', installed_on: 'PC' });
  const other = await add({
    description: 'N', license_key: 'GLEICH', vendor: 'V', license_type: 'subscription', price_cents: 500, currency: 'CHF',
    billing_cycle: 'yearly', installed_on: 'PC\nLaptop',
  });
  await request(app).post('/api/licenses/duplicates/merge').set(admin).send({ masterId: master, mergeIds: [other] }).expect(200);
  expect(await get(master)).toMatchObject({
    vendor: 'V', price_cents: 500, currency: 'CHF', billing_cycle: 'yearly', installed_on: 'PC\nLaptop',
  });
});

describe('ending soon and overview', () => {
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  it('the view shows the next 60 days only', async () => {
    const ids = {
      soon: await add({ description: 'Bald', expiry_date: inDays(20) }),
      later: await add({ description: 'Später', expiry_date: inDays(90) }),
      over: await add({ description: 'Vorbei', expiry_date: inDays(-5) }),
      archived: await add({ description: 'Archiv', expiry_date: inDays(20) }),
      trashed: await add({ description: 'Müll', expiry_date: inDays(20) }),
    };
    await request(app).post(`/api/licenses/${ids.archived}/archive`).set(admin).expect(200);
    await request(app).delete(`/api/licenses/${ids.trashed}`).set(admin).expect(200);
    const seen = (await request(app).get('/api/licenses?view=soon').set(admin).expect(200)).body.map((l: { id: number }) => l.id);
    expect(seen).toContain(ids.soon);
    for (const id of [ids.later, ids.over, ids.archived, ids.trashed]) expect(seen).not.toContain(id);
  });

  it('the overview holds no secrets and nothing of others', async () => {
    const id = await add({ description: 'Geheim', license_key: 'KEY-GEHEIM', password: 'PW-GEHEIM', notes: 'N-GEHEIM', price_cents: 100 });
    const own = await add({ description: 'Eigene', price_cents: 5, license_type: 'purchase', purchase_date: '2026-01-02' }, editor);
    const all = (await request(app).get('/api/overview').set(admin).expect(200)).body;
    expect(all.map((l: { id: number }) => l.id)).toEqual(expect.arrayContaining([id, own]));
    expect(JSON.stringify(all)).not.toMatch(/GEHEIM|Geheim/);
    const theirs = (await request(app).get('/api/overview').set(editor).expect(200)).body as { id: number; price_cents: number }[];
    expect(theirs.map(l => l.id)).not.toContain(id);
    expect(theirs.find(l => l.id === own)).toMatchObject({ price_cents: 5, license_type: 'purchase', purchase_date: '2026-01-02' });
    await request(app).get('/api/overview').expect(401);
  });
});
