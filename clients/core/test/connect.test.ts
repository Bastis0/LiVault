import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient } from '../src/http.js';
import { ServerApi } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { LocalRepository, type LocalLicense } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { MemorySecretStore } from '../src/secrets.js';
import type { SqlStore } from '../src/store.js';
import { connectToServer, countServerData, disconnect, RemovalDeclinedError, getSyncStatus, loadServerApi } from '../src/connect.js';

const http = fetchHttpClient(10000);

interface LocalDevice {
  store: SqlStore;
  repo: LocalRepository;
  secrets: MemorySecretStore;
}

let server: TestServer;
let counter = 0;

async function newUser(): Promise<{ username: string; password: string }> {
  const user = { username: `connect${Date.now()}${counter++}`, password: 'pw-connect-12345' };
  await server.createUser(user);
  return user;
}

async function localDevice(): Promise<LocalDevice> {
  const store = openMemoryStore();
  await migrate(store);
  return { store, repo: new LocalRepository(store), secrets: new MemorySecretStore() };
}

function connect(d: LocalDevice, user: { username: string; password: string }, deviceName = `LiVault-${randomUUID()}`) {
  return connectToServer({ store: d.store, secrets: d.secrets, http }, {
    serverUrl: server.baseUrl,
    ...user,
    deviceName,
    platform: 'test',
  });
}

async function sync(d: LocalDevice) {
  const api = await loadServerApi({ store: d.store, secrets: d.secrets, http });
  if (!api) throw new Error('test setup expected a connected device');
  return new SyncEngine({ store: d.store, repo: d.repo, api }).sync();
}

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server?.stop();
});

describe('connection and sync status', () => {
  it('adopts standalone licenses and attachments as private server-owned data', async () => {
    const user = await newUser();
    const A = await localDevice();
    const licenses: LocalLicense[] = [];
    for (const description of ['standalone one', 'standalone two', 'standalone three']) {
      licenses.push(await A.repo.createLicense({ description }));
    }
    const attachment = await A.repo.addAttachment(licenses[0].uuid, {
      name: 'standalone.txt',
      mimeType: 'text/plain',
      bytes: new Uint8Array([11, 12, 13]),
    });

    const connection = await connect(A, user);
    expect((await sync(A)).ok).toBe(true);
    expect((await getSyncStatus(A.store)).lastSyncAt).not.toBeNull();

    const apiA = await loadServerApi({ store: A.store, secrets: A.secrets, http });
    const serverChanges = await apiA!.pull(0);
    const licenseChange = serverChanges.changes.find((change) => change.entity_uuid === licenses[0].uuid)!;
    expect(licenseChange.payload?.visibility).toBe('private');
    expect(licenseChange.payload?.owner_user_id).toBe(connection.userId);
    expect(serverChanges.changes.some((change) => change.entity_uuid === attachment.uuid)).toBe(true);

    const B = await localDevice();
    await connect(B, user);
    const pulled = await sync(B);
    expect(pulled.ok).toBe(true);
    expect((await B.repo.listLicenses()).map((license) => license.description).sort()).toEqual([
      'standalone one', 'standalone three', 'standalone two',
    ]);
    expect((await B.repo.listAttachments(licenses[0].uuid)).map((row) => row.uuid)).toEqual([attachment.uuid]);
  });

  it('is idempotent across repeated syncs and reconnects using the same installation name', async () => {
    const user = await newUser();
    const A = await localDevice();
    const B = await localDevice();
    const license = await A.repo.createLicense({ description: 'only once' });
    const deviceName = `LiVault-${randomUUID()}`;

    const firstConnection = await connect(A, user, deviceName);
    expect((await sync(A)).pushed).toBe(1);
    expect((await sync(A)).pushed).toBe(0);
    const reconnected = await connect(A, user, deviceName);
    // A new registration; the previous one signed itself off.
    expect(reconnected.deviceId).not.toBe(firstConnection.deviceId);
    expect((await sync(A)).ok).toBe(true);

    await connect(B, user);
    const pull = await sync(B);
    expect(pull.ok).toBe(true);
    expect(pull.pulled).toBe(1);
    expect((await B.repo.listLicenses()).map((row) => row.uuid)).toEqual([license.uuid]);
  });

  it('leaves local data and disconnected status unchanged after URL or credential errors', async () => {
    const user = await newUser();
    const d = await localDevice();
    const license = await d.repo.createLicense({ description: 'must stay local' });
    const before = await d.store.query('SELECT * FROM licenses ORDER BY uuid');

    await expect(connectToServer({ store: d.store, secrets: d.secrets, http }, {
      serverUrl: 'not a server URL',
      ...user,
      deviceName: `LiVault-${randomUUID()}`,
      platform: 'test',
    })).rejects.toThrow();
    expect((await getSyncStatus(d.store)).connected).toBe(false);
    expect(await d.store.query('SELECT * FROM licenses ORDER BY uuid')).toEqual(before);

    await expect(connectToServer({ store: d.store, secrets: d.secrets, http }, {
      serverUrl: 'http://127.0.0.1:1',
      ...user,
      deviceName: `LiVault-${randomUUID()}`,
      platform: 'test',
    })).rejects.toThrow();
    expect((await getSyncStatus(d.store)).connected).toBe(false);
    expect(await d.store.query('SELECT * FROM licenses ORDER BY uuid')).toEqual(before);

    await expect(connectToServer({ store: d.store, secrets: d.secrets, http }, {
      serverUrl: server.baseUrl,
      username: user.username,
      password: 'wrong-password',
      deviceName: `LiVault-${randomUUID()}`,
      platform: 'test',
    })).rejects.toThrow();
    expect((await getSyncStatus(d.store)).connected).toBe(false);
    expect(await d.store.query('SELECT * FROM licenses ORDER BY uuid')).toEqual(before);
    expect(await d.secrets.get('device_token')).toBeNull();
    expect(await d.repo.getLicense(license.uuid)).not.toBeNull();
  });

  it('stores the device token only in SecretStore, never in local tables', async () => {
    const user = await newUser();
    const d = await localDevice();
    await d.repo.createLicense({ description: 'token isolation' });
    await connect(d, user);
    const token = await d.secrets.get('device_token');
    expect(token).toBeTruthy();

    const dump = JSON.stringify(await Promise.all([
      d.store.query('SELECT * FROM licenses'),
      d.store.query('SELECT * FROM attachments'),
      d.store.query('SELECT * FROM sync_state'),
      d.store.query('SELECT * FROM conflicts'),
    ]));
    expect(dump).not.toContain(token!);
  });

  it('disconnect removes server data and keeps what never was on a server', async () => {
    const user = await newUser();
    const d = await localDevice();
    const pushed = await d.repo.createLicense({ description: 'goes to the server' });
    await d.repo.addAttachment(pushed.uuid, { name: 'server.txt', bytes: new Uint8Array([1]) });
    await connect(d, user);
    expect((await sync(d)).ok).toBe(true);
    // Unsynced changes of a server entry are server data as well.
    await d.repo.updateLicense(pushed.uuid, { notes: 'not synced' });
    await d.repo.addAttachment(pushed.uuid, { name: 'late.txt', bytes: new Uint8Array([2]) });
    await d.store.exec('INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES (?, ?, ?)', [pushed.uuid, '{}', 'x']);
    const own = await d.repo.createLicense({ description: 'never synced' });
    await d.repo.addAttachment(own.uuid, { name: 'own.txt', bytes: new Uint8Array([3]) });
    expect(await countServerData(d.store)).toEqual({ entries: 1, unsynced: 1 });

    await disconnect({ store: d.store, secrets: d.secrets, http });

    expect(await d.secrets.get('device_token')).toBeNull();
    // The change counter for backups is no connection state and stays.
    expect(await d.store.query("SELECT * FROM sync_state WHERE key <> 'local_change_count'")).toEqual([]);
    expect(await d.store.query('SELECT uuid FROM licenses')).toEqual([{ uuid: own.uuid }]);
    expect(await d.store.query('SELECT original_name FROM attachments')).toEqual([{ original_name: 'own.txt' }]);
    expect(await d.store.query('SELECT * FROM conflicts')).toEqual([]);
    expect(await loadServerApi({ store: d.store, secrets: d.secrets, http })).toBeNull();
    expect(await countServerData(d.store)).toEqual({ entries: 0, unsynced: 0 });

    // The server still has everything that was synced.
    await connect(d, user);
    expect((await sync(d)).ok).toBe(true);
    expect((await d.repo.listLicenses()).map((l) => l.description).sort()).toEqual(['goes to the server', 'never synced']);
  });

  it('never carries entries over to another account or server', async () => {
    const first = await newUser();
    const second = await newUser();
    const d = await localDevice();
    const old = await d.repo.createLicense({ description: 'belongs to the first' });
    await connect(d, first);
    await sync(d);
    await d.repo.updateLicense(old.uuid, { notes: 'edited' });
    const own = await d.repo.createLicense({ description: 'own' });
    const deps = { store: d.store, secrets: d.secrets, http };
    const input = { serverUrl: server.baseUrl, ...second, deviceName: 'second', platform: 'test' };
    const token = await d.secrets.get('device_token');

    // Without consent nothing changes.
    await expect(connectToServer(deps, input)).rejects.toThrow(RemovalDeclinedError);
    await expect(connectToServer(deps, { ...input, confirmRemoval: async () => false })).rejects.toThrow(RemovalDeclinedError);
    expect(await d.secrets.get('device_token')).toBe(token);
    expect(await d.repo.listLicenses()).toHaveLength(2);

    let asked: unknown;
    await connectToServer(deps, { ...input, confirmRemoval: async (data) => { asked = data; return true; } });
    expect(asked).toEqual({ entries: 1, unsynced: 1 });
    expect((await d.repo.listLicenses()).map((l) => l.uuid)).toEqual([own.uuid]);
    expect(await d.store.query("SELECT * FROM sync_state WHERE key = 'cursor'")).toEqual([]);
    expect((await sync(d)).ok).toBe(true);
    const fresh = await localDevice();
    await connect(fresh, second);
    await sync(fresh);
    expect((await fresh.repo.listLicenses()).map((l) => l.description)).toEqual(['own']);
  });

  it('a sync that is still running cannot bring server data back', async () => {
    const user = await newUser();
    const other = await localDevice();
    await connect(other, user);
    await other.repo.createLicense({ description: 'on the server' });
    await sync(other);

    const d = await localDevice();
    await connect(d, user);
    const api = (await loadServerApi({ store: d.store, secrets: d.secrets, http }))!;
    const pull = api.pull.bind(api);
    api.pull = async (...args) => {
      const page = await pull(...args);
      await disconnect({ store: d.store, secrets: d.secrets, http });
      return page;
    };
    const report = await new SyncEngine({ store: d.store, repo: d.repo, api }).sync();
    expect(report.ok).toBe(false);
    expect(await d.store.query('SELECT * FROM licenses')).toEqual([]);
    expect(await d.store.query("SELECT * FROM sync_state WHERE key <> 'local_change_count'")).toEqual([]);
  });

  it('an API object of an earlier connection neither sends nor stores anything', async () => {
    const first = await newUser();
    const second = await newUser();
    const other = await localDevice();
    await connect(other, first);
    await other.repo.createLicense({ description: 'of the first account' });
    await sync(other);

    const d = await localDevice();
    await connect(d, first);
    const stale = (await loadServerApi({ store: d.store, secrets: d.secrets, http }))!;
    await disconnect({ store: d.store, secrets: d.secrets, http });
    await connect(d, second);
    await d.repo.createLicense({ description: 'for the second account' });

    const report = await new SyncEngine({ store: d.store, repo: d.repo, api: stale }).sync();
    expect(report).toMatchObject({ ok: false, pushed: 0, pulled: 0 });
    expect((await d.repo.listLicenses()).map((l) => l.description)).toEqual(['for the second account']);
    await sync(other);
    expect((await other.repo.listLicenses()).map((l) => l.description)).toEqual(['of the first account']);
    expect((await sync(d)).ok).toBe(true);
  });

  it('counts dirty licenses, attachments, pending conflicts, and last sync time', async () => {
    const user = await newUser();
    const d = await localDevice();
    const license = await d.repo.createLicense({ description: 'dirty license' });
    await d.repo.addAttachment(license.uuid, { name: 'pending.txt', bytes: new Uint8Array([1]) });
    await d.store.exec(
      'INSERT INTO conflicts (license_uuid, dropped_json, created_at) VALUES (?, ?, ?)',
      [license.uuid, JSON.stringify({ notes: { local: 'a', server: 'b' } }), '2026-12-19T00:00:00.000Z'],
    );
    await connect(d, user);
    await d.store.exec(
      'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ['last_sync_at', '2026-12-19T01:02:03.000Z'],
    );

    expect(await getSyncStatus(d.store)).toEqual({
      connected: true,
      serverUrl: server.baseUrl,
      dirtyLicenses: 1,
      dirtyAttachments: 1,
      pendingConflicts: 1,
      fieldsWaiting: 0,
      lastSyncAt: '2026-12-19T01:02:03.000Z',
    });
  });
});

describe('origin of entries', () => {
  it('still marks pushed and pulled entries as server data, also after an edit', async () => {
    const user = await newUser();
    const other = await localDevice();
    await connect(other, user);
    await other.repo.createLicense({ description: 'von anderem Gerät' });
    const sync = async (d: LocalDevice) => {
      const api = await loadServerApi({ store: d.store, secrets: d.secrets, http });
      const report = await new SyncEngine({ store: d.store, repo: d.repo, api: api! }).sync();
      expect(report.ok).toBe(true);
    };
    await sync(other);

    const d = await localDevice();
    const pushed = await d.repo.createLicense({ description: 'hier angelegt, dann synchronisiert' });
    await connect(d, user);
    await sync(d);
    await d.repo.updateLicense(pushed.uuid, { notes: 'danach geändert' });
    const own = await d.repo.createLicense({ description: 'noch nicht synchronisiert' });

    // The rule of OWN_LICENSE in app-desktop/src-tauri/src/backup.rs.
    const rows = await d.store.query<{ uuid: string }>(
      'SELECT uuid FROM licenses WHERE server_id IS NULL AND base_revision = 0 AND deleted = 0');
    expect(rows.map((r) => r.uuid)).toEqual([own.uuid]);
    expect(await d.repo.listLicenses()).toHaveLength(3);
  });
});
