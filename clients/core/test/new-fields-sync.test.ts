// Fields added later must never be lost: neither when an updated app meets a server that
// already has values, nor when the server is older than the app.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient } from '../src/http.js';
import { ServerApi, type PullResponse, type PushChange, type PushResult } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { ADDED_FIELDS } from '../src/types.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { getSyncStatus } from '../src/connect.js';
import type { SqlStore } from '../src/store.js';

const http = fetchHttpClient(10000);
let server: TestServer;
let n = 0;

/** Answers like a server before 1.7.0. */
class OldServerApi extends ServerApi {
  old = true;
  sent: PushChange[] = [];
  override async pull(cursor: number, limit?: number): Promise<PullResponse> {
    const res = await super.pull(cursor, limit);
    if (!this.old) return res;
    delete res.license_fields;
    for (const c of res.changes) for (const f of ADDED_FIELDS) if (c.payload) delete c.payload[f];
    return res;
  }
  override async push(changes: PushChange[]): Promise<PushResult[]> {
    this.sent.push(...changes);
    if (this.old) for (const c of changes) for (const f of ADDED_FIELDS) expect(c.fields ?? {}).not.toHaveProperty(f);
    const results = await super.push(changes);
    if (this.old) for (const r of results) for (const f of ADDED_FIELDS) if (r.current) delete r.current[f];
    return results;
  }
}

/** An older server on a database that 1.7.0 has already extended (after a rollback): sends the columns, but not as known. */
class RolledBackApi extends OldServerApi {
  override async pull(cursor: number, limit?: number): Promise<PullResponse> {
    const res = await super.pull(cursor, limit);
    if (this.old) for (const c of res.changes) for (const f of ADDED_FIELDS) if (c.payload) c.payload[f] = null;
    return res;
  }
  override async push(changes: PushChange[]): Promise<PushResult[]> {
    const results = await super.push(changes);
    if (this.old) for (const r of results) for (const f of ADDED_FIELDS) if (r.current) r.current[f] = null;
    return results;
  }
}

/** Fails a pull on request, counts what is pushed. */
class FlakyApi extends ServerApi {
  failPullFrom = Infinity;
  pulls = 0;
  pushes = 0;
  override async pull(cursor: number, limit?: number): Promise<PullResponse> {
    if (++this.pulls >= this.failPullFrom) throw new Error('weg');
    return super.pull(cursor, limit);
  }
  override async push(changes: PushChange[]): Promise<PushResult[]> {
    this.pushes++;
    return super.push(changes);
  }
}

async function account() {
  const u = { username: `nf${Date.now()}${n++}`, password: 'pw-test-12345' };
  await server.createUser(u);
  return u;
}

async function device<T extends ServerApi>(u: { username: string; password: string }, Api: new (...a: ConstructorParameters<typeof ServerApi>) => T, pageSize?: number) {
  const { token } = await new ServerApi(http, server.baseUrl).registerDevice({ ...u, name: `d${n++}`, platform: 'test' });
  const store = openMemoryStore();
  await migrate(store);
  const repo = new LocalRepository(store);
  const api = new Api(http, server.baseUrl, token);
  const engine = new SyncEngine({ store, repo, api, pageSize });
  const sync = async () => {
    const report = await engine.sync();
    expect(report.error).toBeUndefined();
    expect(report.rejected).toEqual([]);
    return report;
  };
  return { store, repo, api, engine, sync };
}

/** The local database as the previous app version left it. */
async function downgrade(store: SqlStore) {
  for (const f of ADDED_FIELDS) await store.exec(`ALTER TABLE licenses DROP COLUMN ${f}`);
  await store.exec("DELETE FROM sync_state WHERE key IN ('license_fields', 'fields_backfill')");
}

beforeAll(async () => { server = await startTestServer(); });
afterAll(async () => { await server?.stop(); });

const VALUES = { vendor: 'Adobe', license_type: 'subscription', price_cents: 999, currency: 'EUR', billing_cycle: 'monthly', installed_on: 'PC' };

describe('app updated, server already has values', () => {
  async function updatedApp(pageSize?: number) {
    const u = await account();
    const A = await device(u, ServerApi);
    const l = await A.repo.createLicense({ description: 'Eintrag', ...VALUES });
    await A.sync();
    const B = await device(u, FlakyApi, pageSize);
    await B.sync();
    await downgrade(B.store);
    return { A, B, uuid: l.uuid };
  }

  it('loads the missing values before it sends anything', async () => {
    const { A, B, uuid } = await updatedApp();
    await migrate(B.store);
    expect((await B.repo.getLicense(uuid))!.vendor).toBeNull();
    await B.sync();
    expect(await B.repo.getLicense(uuid)).toMatchObject({ ...VALUES, dirty: 0 });
    await B.repo.updateLicense(uuid, { notes: 'neu' });
    await B.sync();
    await A.sync();
    expect(await A.repo.getLicense(uuid)).toMatchObject({ ...VALUES, notes: 'neu' });
  });

  it('keeps them for an entry that was changed before the update', async () => {
    const { A, B, uuid } = await updatedApp();
    await B.store.exec("UPDATE licenses SET notes = 'offline', dirty = 1, changed_at = '2099-01-01T00:00:00.000Z' WHERE uuid = ?", [uuid]);
    await migrate(B.store);
    await B.sync();
    await A.sync();
    expect(await A.repo.getLicense(uuid)).toMatchObject({ ...VALUES, notes: 'offline' });
  });

  it('keeps a value that was entered between update and first sync', async () => {
    const { A, B, uuid } = await updatedApp();
    await migrate(B.store);
    await B.repo.updateLicense(uuid, { vendor: 'Eigener' });
    await B.sync();
    await A.sync();
    expect(await A.repo.getLicense(uuid)).toMatchObject({ ...VALUES, vendor: 'Eigener' });
  });

  it('sends nothing when loading breaks off, and catches up next time', async () => {
    const { A, B, uuid } = await updatedApp(1);
    for (const d of ['x', 'y', 'z']) await A.repo.createLicense({ description: d, vendor: d });
    await A.sync();
    await B.repo.updateLicense(uuid, { notes: 'neu' });
    await migrate(B.store);
    B.api.pushes = 0;
    B.api.pulls = 0;
    B.api.failPullFrom = 6;
    expect((await B.engine.sync()).ok).toBe(false);
    expect(B.api.pushes).toBe(0);
    B.api.failPullFrom = Infinity;
    await B.sync();
    await A.sync();
    expect(await A.repo.getLicense(uuid)).toMatchObject({ ...VALUES, notes: 'neu' });
  });

  it('does not replay old deletions: a restored entry keeps its loaded attachment', async () => {
    const { A, B, uuid } = await updatedApp();
    await A.repo.addAttachment(uuid, { name: 'a.txt', bytes: new Uint8Array([1, 2, 3]) });
    await A.sync();
    const id = (await A.repo.getLicense(uuid))!.server_id!;
    await server.admin('DELETE', `/api/licenses/${id}`);
    await server.admin('POST', `/api/licenses/${id}/restore`);
    await migrate(B.store);
    await B.sync();
    const [file] = await B.repo.listAttachments(uuid);
    await B.store.exec("UPDATE attachments SET content = x'010203' WHERE uuid = ?", [file.uuid]);
    await downgrade(B.store);
    await migrate(B.store);
    await B.sync();
    expect((await B.repo.listAttachments(uuid))[0]).toMatchObject({ uuid: file.uuid, has_content: true });
    expect(await B.repo.getLicense(uuid)).toMatchObject(VALUES);
  });
});

describe('server older than the app', () => {
  it('holds the values back, says so, and sends them after the server update', async () => {
    const u = await account();
    const A = await device(u, OldServerApi);
    const l = await A.repo.createLicense({ description: 'Neu', notes: 'eins', ...VALUES });
    await A.sync();
    expect(await A.repo.getLicense(l.uuid)).toMatchObject({ ...VALUES, dirty: 0 });
    expect((await getSyncStatus(A.store)).fieldsWaiting).toBe(1);

    // Changes from elsewhere arrive without erasing them.
    const web = await device(u, OldServerApi);
    await web.sync();
    await web.repo.updateLicense(l.uuid, { notes: 'zwei' });
    await web.sync();
    await A.sync();
    expect(await A.repo.getLicense(l.uuid)).toMatchObject({ ...VALUES, notes: 'zwei' });
    expect(await A.store.query('SELECT * FROM conflicts')).toEqual([]);

    // Nothing is sent over and over.
    A.api.sent = [];
    await A.sync();
    expect(A.api.sent).toEqual([]);

    A.api.old = false;
    await A.sync();
    expect((await getSyncStatus(A.store)).fieldsWaiting).toBe(0);
    const B = await device(u, ServerApi);
    await B.sync();
    expect(await B.repo.getLicense(l.uuid)).toMatchObject({ ...VALUES, notes: 'zwei' });
    A.api.sent = [];
    await A.sync();
    expect(A.api.sent).toEqual([]);
  });

  it('a lost conflict does not touch or report fields the server does not know', async () => {
    const u = await account();
    const A = await device(u, OldServerApi);
    const l = await A.repo.createLicense({ description: 'K', notes: 'eins', ...VALUES });
    await A.sync();
    const B = await device(u, OldServerApi);
    await B.sync();
    await B.repo.updateLicense(l.uuid, { notes: 'server' });
    await B.sync();
    await A.repo.updateLicense(l.uuid, { notes: 'lokal' });
    await A.store.exec("UPDATE licenses SET changed_at = '2000-01-01T00:00:00.000Z' WHERE uuid = ?", [l.uuid]);
    await A.sync();
    expect(await A.repo.getLicense(l.uuid)).toMatchObject({ ...VALUES, notes: 'server' });
    const [c] = await A.store.query<{ dropped_json: string }>('SELECT dropped_json FROM conflicts');
    expect(Object.keys(JSON.parse(c.dropped_json))).toEqual(['notes']);
  });

  it('a server that was rolled back does not erase anything with its empty columns', async () => {
    const u = await account();
    const A = await device(u, RolledBackApi);
    const own = await A.repo.createLicense({ description: 'Eigener', ...VALUES });
    await A.sync();
    const web = await device(u, OldServerApi);
    await web.sync();
    await web.repo.updateLicense(own.uuid, { notes: 'zwei' });
    await web.sync();
    await A.sync();
    expect(await A.repo.getLicense(own.uuid)).toMatchObject({ ...VALUES, notes: 'zwei' });

    // Lost conflict: the answer carries the same empty columns.
    await web.repo.updateLicense(own.uuid, { notes: 'drei' });
    await web.sync();
    await A.repo.updateLicense(own.uuid, { notes: 'lokal' });
    await A.store.exec("UPDATE licenses SET changed_at = '2000-01-01T00:00:00.000Z' WHERE uuid = ?", [own.uuid]);
    await A.sync();
    expect(await A.repo.getLicense(own.uuid)).toMatchObject({ ...VALUES, notes: 'drei' });
    expect((await getSyncStatus(A.store)).fieldsWaiting).toBe(1);

    A.api.old = false;
    await A.sync();
    const B = await device(u, ServerApi);
    await B.sync();
    expect(await B.repo.getLicense(own.uuid)).toMatchObject({ ...VALUES, notes: 'drei' });
  });

  it('values a rolled back server still holds are loaded once it is updated again', async () => {
    const u = await account();
    const A = await device(u, ServerApi);
    const l = await A.repo.createLicense({ description: 'Alt', ...VALUES });
    await A.sync();
    const B = await device(u, RolledBackApi);
    await B.sync();
    expect((await B.repo.getLicense(l.uuid))!.vendor).toBeNull();
    await B.repo.updateLicense(l.uuid, { notes: 'offline' });
    B.api.old = false;
    await B.sync();
    await A.sync();
    for (const d of [A, B]) expect(await d.repo.getLicense(l.uuid)).toMatchObject({ ...VALUES, notes: 'offline' });
  });
});
