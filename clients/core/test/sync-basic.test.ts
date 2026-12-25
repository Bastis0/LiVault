import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient } from '../src/http.js';
import { ServerApi } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { LICENSE_FIELDS } from '../src/types.js';
import type { SqlStore } from '../src/store.js';

const http = fetchHttpClient(10000);

interface Device {
  store: SqlStore;
  repo: LocalRepository;
  api: ServerApi;
  engine: SyncEngine;
  token: string;
}

class NoPushApi extends ServerApi {
  override async push(): Promise<never[]> {
    return [];
  }
}

let server: TestServer;
let counter = 0;

async function newUser(): Promise<{ username: string; password: string }> {
  const u = { username: `user${Date.now()}${counter++}`, password: 'pw-test-12345' };
  await server.createUser(u);
  return u;
}

async function device(u: { username: string; password: string }, opts?: { wrap?: (s: SqlStore) => SqlStore }): Promise<Device> {
  const anon = new ServerApi(http, server.baseUrl);
  const reg = await anon.registerDevice({ ...u, name: `dev${counter++}`, platform: 'test' });
  const store = openMemoryStore();
  await migrate(store);
  const repo = new LocalRepository(store);
  const api = new ServerApi(http, server.baseUrl, reg.token);
  const engine = new SyncEngine({ store: opts?.wrap ? opts.wrap(store) : store, repo, api });
  return { store, repo, api, engine, token: reg.token };
}

async function rows(d: Device, sql = 'SELECT * FROM licenses ORDER BY uuid') {
  return d.store.query<any>(sql);
}

beforeAll(async () => {
  server = await startTestServer();
});
afterAll(async () => {
  await server?.stop();
});

describe('SyncEngine basics', () => {
  it('1: first sync pushes 3 licenses; second device pulls them with equal fields', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    for (const n of ['one', 'two', 'three']) await A.repo.createLicense({ description: n, product: `p-${n}`, notes: `n-${n}` });
    const r = await A.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.pushed).toBe(3);
    for (const row of await rows(A)) {
      expect(row.dirty).toBe(0);
      expect(row.base_revision).toBe(1);
      expect(row.server_id).not.toBeNull();
    }
    const rb = await B.engine.sync();
    expect(rb.ok).toBe(true);
    expect(rb.pulled).toBe(3);
    const a = await A.repo.listLicenses();
    const b = await B.repo.listLicenses();
    expect(b.length).toBe(3);
    for (const la of a) {
      const lb = b.find((x) => x.uuid === la.uuid)!;
      for (const f of LICENSE_FIELDS) expect(lb[f] ?? null).toBe(la[f] ?? null);
      expect(lb.server_id).toBe(la.server_id);
      expect(lb.dirty).toBe(0);
    }
  });

  it('2: delta pull picks up one change, then nothing', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const l = await A.repo.createLicense({ description: 'x', notes: 'old' });
    await A.repo.createLicense({ description: 'y' });
    await A.engine.sync();
    await B.engine.sync();
    await A.repo.updateLicense(l.uuid, { notes: 'new' });
    expect((await A.engine.sync()).ok).toBe(true);
    const rb = await B.engine.sync();
    expect(rb.pulled).toBe(1);
    expect((await B.repo.getLicense(l.uuid))!.notes).toBe('new');
    expect((await B.engine.sync()).pulled).toBe(0);
    // A's own change coming back is idempotent
    expect((await A.engine.sync()).pulled).toBe(0);
  });

  it('3: deletion propagates', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const l = await A.repo.createLicense({ description: 'gone' });
    await A.repo.createLicense({ description: 'stays' });
    await A.engine.sync();
    await B.engine.sync();
    await A.repo.deleteLicense(l.uuid);
    expect((await A.engine.sync()).ok).toBe(true);
    expect(await rows(A, 'SELECT * FROM licenses WHERE uuid = ?'.replace('?', `'${l.uuid}'`))).toEqual([]);
    expect((await B.engine.sync()).pulled).toBe(1);
    const list = await B.repo.listLicenses();
    expect(list.map((x) => x.description)).toEqual(['stays']);
  });

  it('4: dirty local row is not overwritten by pull', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const l = await A.repo.createLicense({ description: 'd', notes: 'orig' });
    await A.engine.sync();
    await B.engine.sync();
    await B.repo.updateLicense(l.uuid, { notes: 'mine' });
    await A.repo.updateLicense(l.uuid, { notes: 'theirs' });
    await A.engine.sync();
    // B's push is suppressed (the server would apply it), so the pull alone must leave the dirty row alone.
    const engine = new SyncEngine({ store: B.store, repo: B.repo, api: new NoPushApi(http, server.baseUrl, B.token) });
    const r = await engine.sync();
    expect(r.ok).toBe(true);
    expect(r.pulled).toBe(0);
    const row = (await B.store.query<any>('SELECT * FROM licenses WHERE uuid = ?', [l.uuid]))[0];
    expect(row.notes).toBe('mine');
    expect(row.dirty).toBe(1);
  });

  it('5: every license field survives a round trip', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const ints = new Set(['two_fa_enabled', 'installations_count', 'is_archived', 'price_cents']);
    const fields: Record<string, string | number> = {};
    for (const f of LICENSE_FIELDS) fields[f] = ints.has(f) ? 1 : `val-${f}`;
    fields.installations_count = 3;
    Object.assign(fields, { license_type: 'subscription', billing_cycle: 'yearly', currency: 'CHF' });
    // The server derives the second one from the first.
    fields.expiry_date = fields.expiry_date_norm = '2030-01-31';
    const l = await A.repo.createLicense(fields);
    const r = await A.engine.sync();
    expect(r.rejected).toEqual([]);
    expect(r.pushed).toBe(1);
    expect((await A.store.query<any>('SELECT dirty, base_revision FROM licenses'))[0]).toEqual({ dirty: 0, base_revision: 1 });
    await B.engine.sync();
    const got = (await B.store.query<any>('SELECT * FROM licenses WHERE uuid = ?', [l.uuid]))[0];
    for (const f of LICENSE_FIELDS) expect(got[f]).toBe(fields[f]);
  });

  it('6: another user does not see private entries', async () => {
    const u1 = await newUser();
    const u2 = await newUser();
    const A = await device(u1);
    const C = await device(u2);
    await A.repo.createLicense({ description: 'secret' });
    await A.engine.sync();
    const r = await C.engine.sync();
    expect(r.ok).toBe(true);
    expect(await C.repo.listLicenses()).toEqual([]);
  });

  it('7: offline keeps data dirty, later sync uploads everything', async () => {
    const u = await newUser();
    const A = await device(u);
    await A.repo.createLicense({ description: 'a' });
    await A.repo.createLicense({ description: 'b' });
    const offline = new SyncEngine({ store: A.store, repo: A.repo, api: new ServerApi(http, 'http://127.0.0.1:1', A.token) });
    const r = await offline.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    const after = await rows(A);
    expect(after.length).toBe(2);
    expect(after.every((x) => x.dirty === 1)).toBe(true);
    const ok = await A.engine.sync();
    expect(ok.ok).toBe(true);
    expect(ok.pushed).toBe(2);
    expect((await rows(A)).every((x) => x.dirty === 0)).toBe(true);
  });

  it('8: cursor and page are atomic; the next sync retries the page', async () => {
    const u = await newUser();
    const A = await device(u);
    for (const n of ['a', 'b', 'c']) await A.repo.createLicense({ description: n });
    await A.engine.sync();
    let armed = true;
    let writes = 0;
    const wrap = (s: SqlStore): SqlStore => ({
      ...s,
      query: (sql, p) => s.query(sql, p),
      transaction: (fn) => s.transaction(fn),
      exec: async (sql, p) => {
        if (armed && ++writes >= 2) throw new Error('disk full (test)');
        return s.exec(sql, p);
      },
    });
    const B = await device(u, { wrap });
    const r = await B.engine.sync();
    expect(r.ok).toBe(false);
    expect(await rows(B)).toEqual([]);
    expect(await B.store.query('SELECT * FROM sync_state')).toEqual([]);
    armed = false;
    const r2 = await B.engine.sync();
    expect(r2.ok).toBe(true);
    expect(r2.pulled).toBe(3);
    expect((await rows(B)).length).toBe(3);
  });

  it('401: revoked token gives a readable error and keeps rows dirty', async () => {
    const u = await newUser();
    const A = await device(u);
    await A.repo.createLicense({ description: 'a' });
    const bad = new SyncEngine({ store: A.store, repo: A.repo, api: new ServerApi(http, server.baseUrl, A.token + 'ff') });
    const r = await bad.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('nicht autorisiert');
    expect((await rows(A)).every((x) => x.dirty === 1)).toBe(true);
  });

  it('broken 2xx answer (SyntaxError) is reported, not thrown', async () => {
    const u = await newUser();
    const A = await device(u);
    await A.repo.createLicense({ description: 'a' });
    const broken = {
      request: async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('<html>') }),
    };
    const api = new ServerApi(broken, server.baseUrl, A.token);
    const r = await new SyncEngine({ store: A.store, repo: A.repo, api }).sync();
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect((await rows(A)).every((x) => x.dirty === 1)).toBe(true);
  });

  it('concurrent sync() calls share one run', async () => {
    const u = await newUser();
    const A = await device(u);
    await A.repo.createLicense({ description: 'a' });
    await A.repo.createLicense({ description: 'b' });
    const p1 = A.engine.sync();
    const p2 = A.engine.sync();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r2).toBe(r1);
    expect(r1.pushed).toBe(2);
    // a call after completion starts a fresh run
    expect((await A.engine.sync()).pushed).toBe(0);
  });

  // Wraps the HTTP client so that `onPush` runs after the server answered a push, before the engine sees it.
  function racingHttp(onPush: () => Promise<void>): typeof http {
    return {
      async request(req) {
        const res = await http.request(req);
        if (req.url.endsWith('/api/sync/push')) await onPush();
        return res;
      },
    };
  }

  it('R1: edit during an in-flight push stays dirty and goes out next time', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const l = await A.repo.createLicense({ description: 'd', notes: 'first' });
    const engine = new SyncEngine({
      store: A.store,
      repo: A.repo,
      api: new ServerApi(racingHttp(async () => { await A.repo.updateLicense(l.uuid, { notes: 'second' }); }), server.baseUrl, A.token),
    });
    const r = await engine.sync();
    expect(r.ok).toBe(true);
    const row = (await A.store.query<any>('SELECT * FROM licenses WHERE uuid = ?', [l.uuid]))[0];
    expect(row.dirty).toBe(1);
    expect(row.notes).toBe('second');
    expect(row.base_revision).toBe(1);
    // R5: the pull of our own push must not backfill server_id into a dirty row
    expect(row.server_id).toBeNull();
    const r2 = await A.engine.sync();
    expect(r2.pushed).toBe(1);
    await B.engine.sync();
    expect((await B.repo.getLicense(l.uuid))!.notes).toBe('second');
    expect((await A.store.query<any>('SELECT dirty, server_id FROM licenses WHERE uuid = ?', [l.uuid]))[0].dirty).toBe(0);
  });

  it('R2: a tombstone does not delete a dirty row', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    const l = await A.repo.createLicense({ description: 'd', notes: 'x' });
    await A.engine.sync();
    await B.engine.sync();
    await B.repo.updateLicense(l.uuid, { notes: 'local edit' });
    await A.repo.deleteLicense(l.uuid);
    await A.engine.sync();
    const r = await new SyncEngine({ store: B.store, repo: B.repo, api: new NoPushApi(http, server.baseUrl, B.token) }).sync();
    expect(r.ok).toBe(true);
    expect(r.pulled).toBe(0);
    const row = (await B.store.query<any>('SELECT notes, dirty FROM licenses WHERE uuid = ?', [l.uuid]))[0];
    expect(row).toEqual({ notes: 'local edit', dirty: 1 });
  });

  it('R3: multi-page pull with pageSize 2', async () => {
    const u = await newUser();
    const A = await device(u);
    const B = await device(u);
    for (let i = 0; i < 5; i++) await A.repo.createLicense({ description: `l${i}` });
    await A.engine.sync();
    const eng = new SyncEngine({ store: B.store, repo: B.repo, api: B.api, pageSize: 2 });
    const r = await eng.sync();
    expect(r.ok).toBe(true);
    expect(r.pulled).toBe(5);
    expect((await B.repo.listLicenses()).length).toBe(5);
    const cursor = Number((await B.store.query<any>("SELECT value FROM sync_state WHERE key = 'cursor'"))[0].value);
    expect(cursor).toBeGreaterThanOrEqual(5);
    expect((await eng.sync()).pulled).toBe(0);
  });

  it('R4: changes invisible to the device still advance the cursor', async () => {
    const u1 = await newUser();
    const u2 = await newUser();
    const A = await device(u1);
    const C = await device(u2);
    await C.engine.sync();
    const read = async () => Number((await C.store.query<any>("SELECT value FROM sync_state WHERE key = 'cursor'"))[0]?.value ?? 0);
    const before = await read();
    await A.repo.createLicense({ description: 'private of other user' });
    await A.engine.sync();
    const r = await C.engine.sync();
    expect(r.ok).toBe(true);
    expect(r.pulled).toBe(0);
    expect(await C.repo.listLicenses()).toEqual([]);
    expect(await read()).toBeGreaterThan(before);
  });
});
