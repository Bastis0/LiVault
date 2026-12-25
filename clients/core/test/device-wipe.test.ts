// When server data leaves a device without the user asking for it: the device was
// removed, the account deleted, access revoked, or there was no contact for too long.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient, NetworkError, type HttpClient, type HttpRequest } from '../src/http.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { MemorySecretStore } from '../src/secrets.js';
import type { SqlStore } from '../src/store.js';
import { connectToServer, disconnect, HIDDEN_EXPIRY_KEY, loadServerApi } from '../src/connect.js';
import { clearWipeNotice, getWipeNotice, wipeServerData } from '../src/wipe.js';
import { isOfflineExpired, wipeExpiredData } from '../src/offline.js';

const http = fetchHttpClient(10000);
const DAY = 24 * 60 * 60 * 1000;

let server: TestServer;
let counter = 0;

beforeAll(async () => { server = await startTestServer(); });
afterAll(async () => { await server?.stop(); });

async function newUser() {
  const user = { username: `wipe${counter++}`, password: 'pw-wipe-12345' };
  return { ...user, id: await server.createUser(user) };
}
type User = Awaited<ReturnType<typeof newUser>>;

async function device(user: User, name = 'handy') {
  const store = openMemoryStore();
  await migrate(store);
  const d = { store, repo: new LocalRepository(store), secrets: new MemorySecretStore(), http };
  await connect(d, user, name);
  return d;
}
type Device = Awaited<ReturnType<typeof device>>;

const connect = (d: Device, user: User, name = 'handy') =>
  connectToServer(d, { serverUrl: server.baseUrl, username: user.username, password: user.password, deviceName: name, platform: 'linux' });

async function sync(d: Device, client: HttpClient = d.http, now?: () => Date) {
  const api = (await loadServerApi({ ...d, http: client }))!;
  const report = await new SyncEngine({ store: d.store, repo: d.repo, api, now }).sync();
  return { api, report };
}
const names = async (d: Device) => (await d.repo.listLicenses()).map((l) => l.description).sort();
const count = async (store: SqlStore, table: string) => Number((await store.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
const state = async (store: SqlStore) => (await store.query<{ key: string }>('SELECT key FROM sync_state')).map((r) => r.key);
const devicesOf = async (user: User) =>
  ((await server.admin('GET', '/api/devices')) as { id: number; name: string; username: string; state: string }[]).filter((e) => e.username === user.username);
const file = (text: string) => ({ name: `${text}.txt`, mimeType: 'text/plain', bytes: new TextEncoder().encode(text) });

/** Synced entry with file, unsynced change, conflict; plus an entry that never was on a server. */
async function filled(user: User) {
  const d = await device(user);
  const synced = await d.repo.createLicense({ description: 'Server' });
  await d.repo.addAttachment(synced.uuid, file('server'));
  expect((await sync(d)).report.ok).toBe(true);
  await d.repo.updateLicense(synced.uuid, { notes: 'offen' });
  await d.store.exec("INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES (?, '{}', '')", [synced.uuid]);
  await d.store.exec('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)', [HIDDEN_EXPIRY_KEY, JSON.stringify([`${synced.uuid}|0|30`])]);
  const own = await d.repo.createLicense({ description: 'Eigen' });
  await d.repo.addAttachment(own.uuid, file('eigen'));
  return { d, synced, own };
}

/** Answers every request with a fixed response. */
const answering = (status: number, body: string): HttpClient => ({
  request: async () => ({ status, headers: {}, body: new TextEncoder().encode(body) }),
});

describe('a removed device', () => {
  it.each(['device_removed', 'user_deleted'] as const)('deletes everything from the server: %s', async (reason) => {
    const user = await newUser();
    const { d, own } = await filled(user);
    if (reason === 'device_removed') await server.admin('DELETE', `/api/devices/${(await devicesOf(user))[0].id}`);
    else await server.admin('DELETE', `/api/users/${user.id}`);

    const { api, report } = await sync(d);
    expect(report).toMatchObject({ ok: false, wipe: reason });
    expect(await names(d)).toEqual(['Eigen', 'Server']);
    expect(await wipeServerData(d, api, report.wipe!)).toBe(true);

    expect(await names(d)).toEqual(['Eigen']);
    expect((await d.store.query<{ license_uuid: string }>('SELECT license_uuid FROM attachments')).map((r) => r.license_uuid)).toEqual([own.uuid]);
    expect(await count(d.store, 'conflicts')).toBe(0);
    expect(await d.secrets.get('device_token')).toBeNull();
    expect(await loadServerApi(d)).toBeNull();
    expect(await getWipeNotice(d.store)).toBe(reason);
    await clearWipeNotice(d.store);
    expect(await getWipeNotice(d.store)).toBeNull();
    expect((await state(d.store)).filter((k) => k !== 'local_change_count')).toEqual([]);
    expect((await devicesOf(user)).map((e) => e.state)).toEqual(['done']);
  });

  it('leaves a new connection alone when the answer for the old one comes late', async () => {
    const user = await newUser();
    const { d } = await filled(user);
    await server.admin('DELETE', `/api/devices/${(await devicesOf(user))[0].id}`);
    const { api, report } = await sync(d);
    expect(report.wipe).toBe('device_removed');
    await connect(d, user);
    expect(await wipeServerData(d, api, report.wipe!)).toBe(false);
    expect(await names(d)).toEqual(['Eigen', 'Server']);
    expect((await sync(d)).report.ok).toBe(true);
  });

  it('changes nothing when the deletion breaks off, and finishes the next time', async () => {
    const user = await newUser();
    const { d } = await filled(user);
    await server.admin('DELETE', `/api/devices/${(await devicesOf(user))[0].id}`);
    const { api, report } = await sync(d);
    await d.store.exec("CREATE TRIGGER stop BEFORE DELETE ON conflicts BEGIN SELECT RAISE(ABORT, 'stop'); END");
    await expect(wipeServerData(d, api, report.wipe!)).rejects.toThrow();
    expect(await names(d)).toEqual(['Eigen', 'Server']);
    expect(await getWipeNotice(d.store)).toBeNull();
    await d.store.exec('DROP TRIGGER stop');
    const again = await sync(d);
    expect(await wipeServerData(d, again.api, again.report.wipe!)).toBe(true);
    expect(await names(d)).toEqual(['Eigen']);
  });

  it.each([
    [401, '{"error":"x"}'], [403, '{"error":"Invalid device token"}'], [404, '{"code":"device_wipe"}'], [500, '{"code":"device_wipe"}'],
    [410, '{"error":"gone"}'], [410, '{"code":"other"}'], [410, '<html>device_wipe</html>'], [410, 'null'], [200, '{"code":"device_wipe"}'],
  ])('is not assumed for HTTP %i %s', async (status, body) => {
    const { d } = await filled(await newUser());
    const { report } = await sync(d, answering(status, body));
    expect(report.ok).toBe(false);
    expect(report.wipe).toBeUndefined();
    expect(await names(d)).toEqual(['Eigen', 'Server']);
  });

  it('is not assumed for a network failure', async () => {
    const { d } = await filled(await newUser());
    const { report } = await sync(d, { request: async () => { throw new NetworkError('down'); } });
    expect(report.wipe).toBeUndefined();
  });
});

it('revoked access removes the entry with unsynced changes and files', async () => {
  const user = await newUser();
  const d = await device(user);
  const lic = await server.admin('POST', '/api/licenses', { description: 'Geteilt', status: 'active' });
  const share = await server.admin('POST', `/api/licenses/${lic.id}/shares`, { user_id: user.id, can_edit: true });
  await sync(d);
  const [local] = await d.repo.listLicenses();
  await d.repo.updateLicense(local.uuid, { notes: 'offen' });
  await d.repo.addAttachment(local.uuid, file('offen'));
  await server.admin('DELETE', `/api/licenses/${lic.id}/shares/${share.id}`);
  expect((await sync(d)).report.ok).toBe(true);
  for (const table of ['licenses', 'attachments', 'conflicts']) expect(await count(d.store, table)).toBe(0);
  // Shared again, it comes back.
  await server.admin('POST', `/api/licenses/${lic.id}/shares`, { user_id: user.id });
  await sync(d);
  expect(await names(d)).toEqual(['Geteilt']);
});

it('taking a share from somebody else leaves the unsent changes of the others alone', async () => {
  const user = await newUser();
  const other = await newUser();
  const d = await device(user);
  const lic = await server.admin('POST', '/api/licenses', { description: 'Zu dritt', status: 'active' });
  await server.admin('POST', `/api/licenses/${lic.id}/shares`, { user_id: user.id, can_edit: true });
  const share = await server.admin('POST', `/api/licenses/${lic.id}/shares`, { user_id: other.id });
  await sync(d);
  const [local] = await d.repo.listLicenses();
  await d.repo.updateLicense(local.uuid, { notes: 'von mir' });
  await server.admin('DELETE', `/api/licenses/${lic.id}/shares/${share.id}`);
  expect((await sync(d)).report).toMatchObject({ ok: true, conflicts: 0 });
  expect((await server.admin('GET', `/api/licenses/${lic.id}`)).notes).toBe('von mir');
});

describe('signing off', () => {
  it('disconnecting removes the device from the server list', async () => {
    const user = await newUser();
    const d = await device(user);
    await disconnect(d);
    expect(await devicesOf(user)).toEqual([]);
  });

  it('disconnecting works without network', async () => {
    const user = await newUser();
    const d = await device(user);
    await disconnect({ ...d, http: { request: async () => { throw new NetworkError('down'); } } });
    expect(await loadServerApi(d)).toBeNull();
    expect(await devicesOf(user)).toHaveLength(1);
  });

  it('connecting again leaves one device, and the old token only goes to the old server', async () => {
    const user = await newUser();
    const d = await device(user, 'alt');
    const oldToken = (await d.secrets.get('device_token'))!;
    const seen: HttpRequest[] = [];
    const spy: HttpClient = { request: (req) => { seen.push(req); return http.request(req); } };
    // Same server under another address counts as another server.
    await connectToServer({ ...d, http: spy }, {
      serverUrl: server.baseUrl.replace('127.0.0.1', 'localhost'), username: user.username, password: user.password,
      deviceName: 'neu', platform: 'linux', confirmRemoval: async () => true,
    });
    expect((await devicesOf(user)).map((e) => e.name)).toEqual(['neu']);
    const withOldToken = seen.filter((r) => r.headers?.authorization === `Bearer ${oldToken}`);
    expect(withOldToken.length).toBeGreaterThan(0);
    for (const r of withOldToken) expect(r.url.startsWith(server.baseUrl)).toBe(true);
  });

  it('a declined change of servers leaves no device behind', async () => {
    const user = await newUser();
    const { d } = await filled(await newUser());
    await expect(connect(d, user)).rejects.toThrow(/abgebrochen/);
    expect(await devicesOf(user)).toEqual([]);
  });
});

describe('no contact for too long', () => {
  const policy = (days: number) => server.admin('PUT', '/api/devices/policy', { offline_wipe_days: days, device_expiry_days: 0 });
  const later = (days: number) => new Date(Date.now() + days * DAY);

  it('deletes the server data, keeps the connection and loads everything again', async () => {
    await policy(14);
    const { d } = await filled(await newUser());
    await sync(d);
    await d.repo.createLicense({ description: 'Nie gesendet' });
    expect(await isOfflineExpired(d.store, later(13))).toBe(false);
    expect(await wipeExpiredData(d.store, later(13))).toBe(false);
    expect(await isOfflineExpired(d.store, later(15))).toBe(true);
    expect(await wipeExpiredData(d.store, later(15))).toBe(true);
    expect(await names(d)).toEqual(['Nie gesendet']);
    expect(await getWipeNotice(d.store)).toBe('offline_expired');
    expect(await isOfflineExpired(d.store, later(30))).toBe(false);
    expect((await sync(d)).report.ok).toBe(true);
    expect(await names(d)).toEqual(['Eigen', 'Nie gesendet', 'Server']);
  });

  it('a sync that was running meanwhile cannot bring the data back', async () => {
    await policy(14);
    const { d } = await filled(await newUser());
    await sync(d);
    const late: HttpClient = {
      request: async (req) => {
        const res = await http.request(req);
        if (req.url.endsWith('/pull')) await wipeExpiredData(d.store, later(15));
        return res;
      },
    };
    expect((await sync(d, late)).report.ok).toBe(false);
    expect(await names(d)).toEqual([]);
  });

  it('any contact starts the period again', async () => {
    await policy(14);
    const { d } = await filled(await newUser());
    await sync(d, http, () => later(10));
    expect(await isOfflineExpired(d.store, later(20))).toBe(false);
    expect(await isOfflineExpired(d.store, later(25))).toBe(true);
  });

  it('turning the clock back does not extend the period', async () => {
    await policy(14);
    const { d } = await filled(await newUser());
    await sync(d);
    expect(await isOfflineExpired(d.store, later(13))).toBe(false);
    expect(await isOfflineExpired(d.store, later(15))).toBe(true);
    expect(await isOfflineExpired(d.store, later(1))).toBe(true);
    // Contact ends it.
    await sync(d);
    expect(await isOfflineExpired(d.store, later(1))).toBe(false);
  });

  it('never applies when switched off, or with a server that does not know the setting', async () => {
    await policy(14);
    const { d } = await filled(await newUser());
    await sync(d);
    await policy(0);
    await sync(d);
    expect(await isOfflineExpired(d.store, later(1000))).toBe(false);

    await policy(14);
    await sync(d);
    const old: HttpClient = {
      request: async (req) => {
        const res = await http.request(req);
        if (!req.url.endsWith('/pull')) return res;
        const { offline_wipe_days: _, ...body } = JSON.parse(new TextDecoder().decode(res.body));
        return { ...res, body: new TextEncoder().encode(JSON.stringify(body)) };
      },
    };
    await sync(d, old);
    expect(await isOfflineExpired(d.store, later(1000))).toBe(false);
  });
});
