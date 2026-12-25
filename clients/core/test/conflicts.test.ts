import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient } from '../src/http.js';
import { ServerApi } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { ConflictService } from '../src/conflicts.js';
import type { SqlStore } from '../src/store.js';

const http = fetchHttpClient(10000);
const HOUR = 3_600_000;

interface Device {
  store: SqlStore;
  repo: LocalRepository;
  api: ServerApi;
  engine: SyncEngine;
  conflicts: ConflictService;
  token: string;
  /** Clock offset in ms relative to real time; negative = past, positive = future. */
  clock: { offset: number };
}

let server: TestServer;
let counter = 0;

async function newUser(): Promise<{ username: string; password: string }> {
  const u = { username: `cuser${Date.now()}${counter++}`, password: 'pw-test-12345' };
  await server.createUser(u);
  return u;
}

async function device(u: { username: string; password: string }): Promise<Device> {
  const anon = new ServerApi(http, server.baseUrl);
  const reg = await anon.registerDevice({ ...u, name: `cdev${counter++}`, platform: 'test' });
  const store = openMemoryStore();
  await migrate(store);
  const clock = { offset: 0 };
  const repo = new LocalRepository(store, { now: () => new Date(Date.now() + clock.offset) });
  const api = new ServerApi(http, server.baseUrl, reg.token);
  const engine = new SyncEngine({ store, repo, api });
  return { store, repo, api, engine, conflicts: new ConflictService(store, repo), token: reg.token, clock };
}

function racingHttp(onPush: () => Promise<void>): typeof http {
  return {
    async request(req) {
      const res = await http.request(req);
      if (req.url.endsWith('/api/sync/push')) await onPush();
      return res;
    },
  };
}

async function row(d: Device, uuid: string) {
  return (await d.store.query<any>('SELECT * FROM licenses WHERE uuid = ?', [uuid]))[0];
}

/** Both devices know one license (rev 1); B then changes notes to `serverNotes` (rev 2). */
async function setup(serverNotes: string) {
  const u = await newUser();
  const A = await device(u);
  const B = await device(u);
  const l = await A.repo.createLicense({ description: 'd', notes: 'start' });
  expect((await A.engine.sync()).ok).toBe(true);
  expect((await B.engine.sync()).ok).toBe(true);
  await B.repo.updateLicense(l.uuid, { notes: serverNotes });
  expect((await B.engine.sync()).pushed).toBe(1);
  return { u, A, B, uuid: l.uuid };
}

beforeAll(async () => {
  server = await startTestServer();
});
afterAll(async () => {
  await server?.stop();
});

describe('conflicts', () => {
  it('1: server wins: local row takes the server value and the loss is recorded', async () => {
    const { A, uuid } = await setup('from B');
    A.clock.offset = -HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A' });
    const r = await A.engine.sync();
    expect(r.ok).toBe(true);
    expect(r.conflicts).toBe(1);
    expect(r.rejected).toEqual([]);
    const l = await row(A, uuid);
    expect(l.notes).toBe('from B');
    expect(l.dirty).toBe(0);
    expect(l.base_revision).toBe(2);
    const list = await A.conflicts.list();
    expect(list.length).toBe(1);
    expect(list[0].license_uuid).toBe(uuid);
    expect(list[0].dropped.notes).toEqual({ local: 'from A', server: 'from B' });
    expect(Object.keys(list[0].dropped)).toEqual(['notes']);
  });

  it('2: client wins: applied, other device sees the value, no conflicts', async () => {
    const { A, B, uuid } = await setup('from B');
    A.clock.offset = HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A' });
    const r = await A.engine.sync();
    expect(r.conflicts).toBe(0);
    expect(r.pushed).toBe(1);
    expect((await B.engine.sync()).ok).toBe(true);
    expect((await B.repo.getLicense(uuid))!.notes).toBe('from A');
    expect(await A.conflicts.list()).toEqual([]);
  });

  it('3: no phantom conflict when the stale push carries the same values', async () => {
    const { A, uuid } = await setup('same');
    A.clock.offset = -HOUR;
    await A.repo.updateLicense(uuid, { notes: 'same' });
    const r = await A.engine.sync();
    expect(r.ok).toBe(true);
    expect(r.conflicts).toBe(0);
    expect(await A.conflicts.list()).toEqual([]);
    const l = await row(A, uuid);
    expect(l.dirty).toBe(0);
    expect(l.base_revision).toBe(2);
    expect(l.notes).toBe('same');
  });

  it('4: reapply rewrites the local value on the server base and wins on the next sync', async () => {
    const { A, B, uuid } = await setup('from B');
    A.clock.offset = -HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A' });
    await A.engine.sync();
    const [c] = await A.conflicts.list();
    A.clock.offset = HOUR;
    await A.conflicts.resolve(c.id, 'reapply');
    const l = await row(A, uuid);
    expect(l.dirty).toBe(1);
    expect(l.notes).toBe('from A');
    expect(l.base_revision).toBe(2);
    expect(await A.conflicts.list()).toEqual([]);
    const r = await A.engine.sync();
    expect(r.pushed).toBe(1);
    expect(r.conflicts).toBe(0);
    await B.engine.sync();
    expect((await B.repo.getLicense(uuid))!.notes).toBe('from A');
  });

  it('5: dismiss removes the record and leaves the license untouched', async () => {
    const { A, uuid } = await setup('from B');
    A.clock.offset = -HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A' });
    await A.engine.sync();
    const [c] = await A.conflicts.list();
    await A.conflicts.resolve(c.id, 'dismiss');
    expect(await A.conflicts.list()).toEqual([]);
    const l = await row(A, uuid);
    expect(l.notes).toBe('from B');
    expect(l.dirty).toBe(0);
    await A.conflicts.resolve(9999, 'reapply'); // unknown id: ignored
  });

  it('6: lost created: a re-push comes back merged with equal values and creates no conflict', async () => {
    const u = await newUser();
    const A = await device(u);
    const l = await A.repo.createLicense({ description: 'd', product: 'p', notes: 'n' });
    expect((await A.engine.sync()).pushed).toBe(1);
    const old = new Date(Date.now() - HOUR).toISOString();
    await A.store.exec(
      'UPDATE licenses SET base_revision = 0, dirty = 1, server_id = NULL, changed_at = ? WHERE uuid = ?', [old, l.uuid]);
    const r = await A.engine.sync();
    expect(r.ok).toBe(true);
    expect(r.conflicts).toBe(0);
    expect(r.rejected).toEqual([]);
    expect(await A.conflicts.list()).toEqual([]);
    const after = await row(A, l.uuid);
    expect(after.dirty).toBe(0);
    expect(after.base_revision).toBe(1);
    expect(after.server_id).not.toBeNull();
    expect(after.notes).toBe('n');
  });

  it('7: edit during an in-flight push with a merged result stays dirty, no conflict record', async () => {
    const { A, B, uuid } = await setup('from B');
    A.clock.offset = -HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A' });
    const engine = new SyncEngine({
      store: A.store,
      repo: A.repo,
      api: new ServerApi(racingHttp(async () => { await A.repo.updateLicense(uuid, { notes: 'from A2' }); }), server.baseUrl, A.token),
    });
    const r = await engine.sync();
    expect(r.ok).toBe(true);
    expect(r.conflicts).toBe(0);
    const l = await row(A, uuid);
    expect(l.dirty).toBe(1);
    expect(l.notes).toBe('from A2');
    expect(l.base_revision).toBe(2);
    expect(l.server_id).not.toBeNull();
    expect(await A.conflicts.list()).toEqual([]);
    A.clock.offset = HOUR;
    await A.repo.updateLicense(uuid, { notes: 'from A2' }); // newer changed_at so LWW lets it through
    expect((await A.engine.sync()).pushed).toBe(1);
    await B.engine.sync();
    expect((await B.repo.getLicense(uuid))!.notes).toBe('from A2');
  });
});
