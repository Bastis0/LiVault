// Expiry date of record, secrets in the audit log, CSV import into the right fields.
//
// TEST-IMPORT RULE: import `./helpers.js` first (isolated database and uploads).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import * as fs from 'fs';
import { createTestDb, closeTestDb, testUploadDir } from './helpers.js';
import { getDb } from '../database.js';
import { JWT_SECRET } from '../auth.js';
import { maskOldAuditSecrets } from '../audit.js';
import { getAclUser } from '../sync/acl.js';
import { normalizeDateString, repairExpiryDates, updateLicense } from '../sync/licensing.js';
import { suggestMappings } from '../../src/lib/import-fields';

const { app } = await import('../app.js');
let admin: { Authorization: string };
let adminId: number;
const add = async (fields: object) =>
  (await request(app).post('/api/licenses').set(admin).send(fields).expect(201)).body.id as number;
const get = async (id: number) => (await request(app).get(`/api/licenses/${id}`).set(admin).expect(200)).body;
const list = async (view: string) =>
  (await request(app).get('/api/licenses').query({ view }).set(admin).expect(200)).body.map((l: { id: number }) => l.id);

beforeAll(() => {
  createTestDb();
  fs.mkdirSync(testUploadDir, { recursive: true });
  adminId = (getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id;
  admin = { Authorization: `Bearer ${jwt.sign({ userId: adminId, username: 'admin', isAdmin: 1 }, JWT_SECRET)}` };
});
afterAll(() => closeTestDb());

describe('expiry date', () => {
  it('a renewed license leaves the expired list, a cleared date never expires', async () => {
    const id = await add({ description: 'Abo', expiry_date: '2020-01-31' });
    expect(await list('expired')).toContain(id);
    // The web dialog sends the whole entry back, including the old derived date.
    await request(app).put(`/api/licenses/${id}`).set(admin).send({ ...(await get(id)), expiry_date: '2099-01-31' }).expect(200);
    expect((await get(id)).expiry_date_norm).toBe('2099-01-31');
    expect(await list('expired')).not.toContain(id);
    await request(app).put(`/api/licenses/${id}`).set(admin).send({ ...(await get(id)), expiry_date: '2020-02-01' }).expect(200);
    expect(await list('expired')).toContain(id);
    await request(app).put(`/api/licenses/${id}`).set(admin).send({ ...(await get(id)), expiry_date: '' }).expect(200);
    expect((await get(id)).expiry_date_norm).toBeNull();
    expect(await list('expired')).not.toContain(id);
  });

  it('ignores a stale derived date from an older app', async () => {
    const id = await add({ description: 'Alt-App', expiry_date: '2020-01-31' });
    updateLicense(id, { expiry_date: '2099-01-31', expiry_date_norm: '2020-01-31' }, getAclUser(adminId));
    expect((await get(id)).expiry_date_norm).toBe('2099-01-31');
  });

  it('reads dates that carry a time', () => {
    expect(normalizeDateString('03.12.2017 14:05:09')).toBe('2017-12-03');
    expect(normalizeDateString('2017-12-03T14:05:09Z')).toBe('2017-12-03');
    expect(normalizeDateString('31.02.2017 14:05')).toBeNull();
    expect(normalizeDateString('03.12.2017 oder später')).toBeNull();
  });

  it('repairs entries that already carry a wrong derived date', async () => {
    const id = await add({ description: 'Bestand', expiry_date: '2099-01-31' });
    getDb().prepare("UPDATE licenses SET expiry_date_norm = '2020-01-31' WHERE id = ?").run(id);
    expect(repairExpiryDates()).toBe(1);
    expect((await get(id)).expiry_date_norm).toBe('2099-01-31');
    expect(repairExpiryDates()).toBe(0);
  });
});

describe('audit log keeps no secrets', () => {
  const log = () => JSON.stringify(getDb().prepare('SELECT details, details_json FROM audit_log').all());

  it('names the changed field but not its value', async () => {
    const id = await add({ description: 'Tresor', license_key: 'ALT-KEY', additional_key: 'ALT-ZWEI', password: 'ALT-PW' });
    await request(app).put(`/api/licenses/${id}`).set(admin)
      .send({ license_key: 'NEU-KEY', additional_key: '', password: 'NEU-PW', version: '2' }).expect(200);
    expect(log()).not.toMatch(/ALT-|NEU-/);
    expect(log()).toContain('Kennwort');
    const row = getDb().prepare("SELECT details_json FROM audit_log WHERE action = 'license.update' ORDER BY id DESC").get() as { details_json: string };
    expect(JSON.parse(row.details_json)).toContainEqual({ field: 'Version', from: '', to: '2' });
    expect(JSON.parse(row.details_json)).toContainEqual({ field: 'Zusätzlicher Schlüssel', from: '••••', to: '' });
  });

  it('merging duplicates does not log the key', async () => {
    const [a, b] = [await add({ description: 'A', license_key: 'DOPPELT-1' }), await add({ description: 'B', license_key: 'DOPPELT-1' })];
    await request(app).post('/api/licenses/duplicates/merge').set(admin).send({ masterId: a, mergeIds: [b] }).expect(200);
    expect(log()).not.toContain('DOPPELT-1');
  });

  it('masks what older versions wrote', () => {
    const insert = getDb().prepare("INSERT INTO audit_log (action, details_json) VALUES (?, ?)");
    insert.run('license.update', JSON.stringify([{ field: 'Kennwort', from: 'FRUEHER', to: '' }, { field: 'Version', from: '1', to: '2' }]));
    insert.run('license.merge', JSON.stringify({ licenseKey: 'FRUEHER', mergedIds: [7] }));
    insert.run('license.update', 'kaputt');
    expect(maskOldAuditSecrets()).toBe(2);
    expect(log()).not.toContain('FRUEHER');
    expect(log()).toContain('mergedIds');
    expect(maskOldAuditSecrets()).toBe(0);
  });
});

describe('CSV import', () => {
  it('suggests no unrelated columns', () => {
    const headers = ['Beschreibung', 'Wichtigkeit', 'Kennwort', 'Zuletzt geändert', 'Gültig bis', 'Benutzername', 'URL', 'Anmerkungen', 'Kategorie', 'Tags', 'Autor', 'Ausfüllsequenz', 'UUID'];
    expect(suggestMappings(headers)).toEqual({
      description: 'Beschreibung', password: 'Kennwort', expiry_date: 'Gültig bis', username: 'Benutzername',
      download_url: 'URL', notes: 'Anmerkungen', category: 'Kategorie',
    });
  });

  it('accepts only known states and stores readable dates as ISO', async () => {
    const csv = 'N;S;K;G\nImp1;Mittel;03.12.2017 14:05:09;31.12.2099\nImp2;Abgelaufen;irgendwann;\nImp3;ausstehend;;\n';
    await request(app).post('/api/import/csv/full').set(admin)
      .field('mappings', '{"description":"N","status":"S","purchase_date":"K","expiry_date":"G"}')
      .attach('file', Buffer.from(csv), 'i.csv').expect(200);
    await request(app).post('/api/import/csv/confirm').set(admin)
      .send({ data: [{ description: 'Imp4', status: 'Hoch', purchase_date: '01.02.2020' }] }).expect(200);
    const rows = getDb().prepare("SELECT description d, status s, purchase_date k, expiry_date g FROM licenses WHERE description LIKE 'Imp_' ORDER BY d").all();
    expect(rows).toEqual([
      { d: 'Imp1', s: 'active', k: '2017-12-03', g: '2099-12-31' },
      { d: 'Imp2', s: 'expired', k: 'irgendwann', g: '' },
      { d: 'Imp3', s: 'pending', k: '', g: '' },
      { d: 'Imp4', s: 'active', k: '2020-02-01', g: '' },
    ]);
  });
});
