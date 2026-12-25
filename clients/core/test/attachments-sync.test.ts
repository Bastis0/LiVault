import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient, NetworkError, type HttpClient } from '../src/http.js';
import { ServerApi, type PullChange } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { ensureAttachmentContent } from '../src/attachments.js';
import { ConflictService } from '../src/conflicts.js';
import type { SqlStore } from '../src/store.js';

const http = fetchHttpClient(10000);

interface Device {
  store: SqlStore;
  repo: LocalRepository;
  api: ServerApi;
  engine: SyncEngine;
  token: string;
}

let server: TestServer;
let counter = 0;

async function newUser(): Promise<{ username: string; password: string }> {
  const user = { username: `attach${Date.now()}${counter++}`, password: 'pw-test-12345' };
  await server.createUser(user);
  return user;
}

async function device(
  user: { username: string; password: string },
  client: HttpClient = http,
): Promise<Device> {
  const anonymous = new ServerApi(client, server.baseUrl);
  const registration = await anonymous.registerDevice({
    ...user,
    name: `attach-device-${counter++}`,
    platform: 'test',
  });
  const store = openMemoryStore();
  await migrate(store);
  const repo = new LocalRepository(store);
  const api = new ServerApi(client, server.baseUrl, registration.token);
  return {
    store,
    repo,
    api,
    engine: new SyncEngine({ store, repo, api }),
    token: registration.token,
  };
}

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server?.stop();
});

describe('attachment sync', () => {
  it('pushes metadata before content, pulls metadata, and verifies/caches downloads', async () => {
    const user = await newUser();
    const A = await device(user);
    const B = await device(user);
    const license = await A.repo.createLicense({ description: 'with attachment' });
    expect((await A.engine.sync()).ok).toBe(true);

    const bytes = new Uint8Array(randomBytes(1024));
    bytes[0] = 0;
    bytes[1] = 255;
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'proof.bin',
      mimeType: 'application/x-livault-test',
      bytes,
    });

    const pushed = await A.engine.sync();
    expect(pushed.ok).toBe(true);
    expect(pushed.pushed).toBe(1);
    expect(pushed.rejected).toEqual([]);
    expect((await A.store.query<{ content_synced: number; base_revision: number }>(
      'SELECT content_synced, base_revision FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0]).toEqual({ content_synced: 1, base_revision: 2 });

    const pulled = await B.engine.sync();
    expect(pulled.ok).toBe(true);
    const [remote] = await B.repo.listAttachments(license.uuid);
    expect(remote.uuid).toBe(attachment.uuid);
    expect(remote.has_content).toBe(false);
    expect(await B.repo.getAttachmentContent(attachment.uuid)).toBeNull();

    const downloaded = await ensureAttachmentContent({ store: B.store, repo: B.repo, api: B.api }, attachment.uuid);
    expect(downloaded).toEqual(bytes);
    expect((await B.repo.listAttachments(license.uuid))[0].has_content).toBe(true);
    expect((await B.repo.getAttachmentContent(attachment.uuid))?.byteLength).toBe(bytes.byteLength);
  });

  it('propagates attachment tombstones to another device', async () => {
    const user = await newUser();
    const A = await device(user);
    const B = await device(user);
    const license = await A.repo.createLicense({ description: 'remove attachment' });
    await A.engine.sync();
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'remove.txt',
      bytes: new Uint8Array([1, 2, 3]),
    });
    expect((await A.engine.sync()).ok).toBe(true);
    expect((await B.engine.sync()).ok).toBe(true);
    expect((await B.repo.listAttachments(license.uuid)).map((row) => row.uuid)).toEqual([attachment.uuid]);

    await A.repo.removeAttachment(attachment.uuid);
    const removed = await A.engine.sync();
    expect(removed.ok).toBe(true);
    expect(removed.rejected).toEqual([]);
    expect(await A.store.query('SELECT * FROM attachments WHERE uuid = ?', [attachment.uuid])).toEqual([]);

    const received = await B.engine.sync();
    expect(received.ok).toBe(true);
    expect(await B.repo.listAttachments(license.uuid)).toEqual([]);
    expect(await B.store.query('SELECT * FROM attachments WHERE uuid = ?', [attachment.uuid])).toEqual([]);
  });

  it('retains local license and pending attachment data when the server deletes the license', async () => {
    const user = await newUser();
    const A = await device(user);
    const license = await A.repo.createLicense({ description: 'retain pending attachment' });
    expect((await A.engine.sync()).ok).toBe(true);
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'pending.bin',
      bytes: new Uint8Array([41, 42, 43]),
    });
    const localLicense = (await A.repo.getLicense(license.uuid))!;

    let changes: PullChange[] = [{
      changelog_id: 100,
      entity_type: 'license',
      entity_id: localLicense.server_id!,
      entity_uuid: license.uuid,
      revision: localLicense.base_revision + 1,
      deleted: 1,
      updated_at: new Date().toISOString(),
    }, {
      changelog_id: 101,
      entity_type: 'attachment',
      entity_id: 200,
      entity_uuid: attachment.uuid,
      revision: 2,
      deleted: 1,
      updated_at: new Date().toISOString(),
    }];
    let pushedChanges: Array<{ entity_type: string; uuid: string }> = [];
    let uploads = 0;
    let allowPush = false;
    const api = new ServerApi(http, server.baseUrl, A.token);
    api.push = async (outgoing) => {
      pushedChanges.push(...outgoing);
      if (!allowPush) return [];
      return outgoing.map((change) => ({ uuid: change.uuid, status: 'applied' as const, revision: 2 }));
    };
    api.pull = async (cursor) => {
      const batch = changes;
      changes = [];
      return {
        changes: batch,
        next_cursor: batch.length ? Math.max(cursor + 1, 101) : cursor,
        has_more: false,
      };
    };
    api.uploadAttachment = async () => {
      uploads++;
      return { uuid: attachment.uuid, sha256: attachment.sha256! };
    };
    const engine = new SyncEngine({ store: A.store, repo: A.repo, api });

    const deleted = await engine.sync();
    expect(deleted.ok).toBe(true);
    expect(deleted.conflicts).toBe(1);
    expect(await A.repo.getLicense(license.uuid)).not.toBeNull();
    expect((await A.repo.getAttachmentContent(attachment.uuid))?.join(',')).toBe('41,42,43');
    expect((await A.store.query<{ dirty: number; content_synced: number }>(
      'SELECT dirty, content_synced FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0]).toEqual({ dirty: 1, content_synced: 0 });
    const conflictService = new ConflictService(A.store, A.repo);
    const [deletionConflict] = await conflictService.list();
    expect(deletionConflict.kind).toBe('server-deleted');
    await expect(conflictService.resolve(deletionConflict.id, 'dismiss')).rejects.toThrow(/Use discard/);
    expect(await A.repo.getLicense(license.uuid)).not.toBeNull();
    expect(pushedChanges).toEqual([]);
    expect(uploads).toBe(0);

    // Repeated sync attempts remain blocked and do not duplicate the conflict.
    pushedChanges = [];
    changes = [];
    const blockedRetry = await engine.sync();
    expect(blockedRetry.ok).toBe(true);
    expect(blockedRetry.rejected).toContainEqual(expect.objectContaining({ uuid: attachment.uuid }));
    expect((await conflictService.list())).toHaveLength(1);
    expect(pushedChanges).toEqual([]);
    expect(uploads).toBe(0);

    // A later active server revision indicates an external restore. It clears
    // the marker; retained attachment metadata/content can sync on the next run.
    changes = [{
      changelog_id: 102,
      entity_type: 'license',
      entity_id: localLicense.server_id!,
      entity_uuid: license.uuid,
      revision: localLicense.base_revision + 2,
      deleted: 0,
      updated_at: new Date().toISOString(),
      payload: { id: localLicense.server_id, description: 'restored', visibility: 'private' },
    }];
    expect((await engine.sync()).ok).toBe(true);
    expect(await conflictService.list()).toEqual([]);
    expect(uploads).toBe(0);

    allowPush = true;
    await engine.sync();
    expect(pushedChanges).toContainEqual(expect.objectContaining({ entity_type: 'attachment', uuid: attachment.uuid }));
    expect(uploads).toBe(1);
  });

  it('applies a license tombstone normally when no attachment changes are pending', async () => {
    const user = await newUser();
    const A = await device(user);
    const license = await A.repo.createLicense({ description: 'clean tombstone' });
    expect((await A.engine.sync()).ok).toBe(true);
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'synced.bin',
      bytes: new Uint8Array([51, 52]),
    });
    expect((await A.engine.sync()).ok).toBe(true);

    const localLicense = (await A.repo.getLicense(license.uuid))!;
    A.api.pull = async (cursor) => ({
      changes: [{
        changelog_id: cursor + 1,
        entity_type: 'license',
        entity_id: localLicense.server_id!,
        entity_uuid: license.uuid,
        revision: localLicense.base_revision + 1,
        deleted: 1,
        updated_at: new Date().toISOString(),
      }],
      next_cursor: cursor + 1,
      has_more: false,
    });

    const result = await A.engine.sync();
    expect(result.ok).toBe(true);
    expect(result.conflicts).toBe(0);
    expect(await A.repo.getLicense(license.uuid)).toBeNull();
    expect(await A.store.query('SELECT * FROM attachments WHERE uuid = ?', [attachment.uuid])).toEqual([]);
    expect(await A.store.query('SELECT * FROM conflicts WHERE license_uuid = ?', [license.uuid])).toEqual([]);
  });

  it('pushes a new license before its attachment in the same sync', async () => {
    const user = await newUser();
    const A = await device(user);
    const B = await device(user);
    const license = await A.repo.createLicense({ description: 'created together' });
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'together.dat',
      bytes: new Uint8Array([7, 8, 9]),
    });

    const pushed = await A.engine.sync();
    expect(pushed.ok).toBe(true);
    expect(pushed.pushed).toBe(2);
    expect(pushed.rejected).toEqual([]);
    expect((await A.repo.getLicense(license.uuid))?.server_id).not.toBeNull();

    expect((await B.engine.sync()).ok).toBe(true);
    expect((await B.repo.listAttachments(license.uuid)).map((row) => row.uuid)).toEqual([attachment.uuid]);
  });

  it('resolves an attachment received before its license in the pull pages', async () => {
    const user = await newUser();
    const deviceA = await device(user);
    const licenseUuid = randomUUID().replace(/-/g, '');
    const attachmentUuid = randomUUID().replace(/-/g, '');
    const updatedAt = new Date().toISOString();
    const licenseChange: PullChange = {
      changelog_id: 10,
      entity_type: 'license',
      entity_id: 42,
      entity_uuid: licenseUuid,
      revision: 1,
      deleted: 0,
      updated_at: updatedAt,
      payload: { id: 42, description: 'arrives second', visibility: 'private', owner_user_id: 1 },
    };
    const attachmentChange: PullChange = {
      changelog_id: 9,
      entity_type: 'attachment',
      entity_id: 3,
      entity_uuid: attachmentUuid,
      revision: 1,
      deleted: 0,
      updated_at: updatedAt,
      payload: {
        uuid: attachmentUuid,
        license_id: 42,
        filename: 'late.bin',
        original_name: 'late.bin',
        file_size: 5,
        mime_type: 'application/octet-stream',
        sha256: null,
      },
    };
    const orderedApi = new ServerApi(http, server.baseUrl, deviceA.token);
    orderedApi.pull = async () => ({ changes: [attachmentChange, licenseChange], next_cursor: 10, has_more: false });
    const engine = new SyncEngine({ store: deviceA.store, repo: deviceA.repo, api: orderedApi });

    const result = await engine.sync();
    expect(result.ok).toBe(true);
    expect((await deviceA.repo.listAttachments(licenseUuid)).map((row) => row.uuid)).toEqual([attachmentUuid]);
    expect((await deviceA.store.query<{ license_server_id: number; license_uuid: string }>(
      'SELECT license_server_id, license_uuid FROM attachments WHERE uuid = ?', [attachmentUuid],
    ))[0]).toEqual({ license_server_id: 42, license_uuid: licenseUuid });
  });

  it('keeps content pending after a network error and retries it on the next sync', async () => {
    const user = await newUser();
    let failNextUpload = false;
    const flakyHttp: HttpClient = {
      async request(request) {
        if (failNextUpload && request.method === 'PUT' && request.url.endsWith('/content')) {
          failNextUpload = false;
          throw new NetworkError('simulated upload interruption');
        }
        return http.request(request);
      },
    };
    const A = await device(user, flakyHttp);
    const license = await A.repo.createLicense({ description: 'retry upload' });
    expect((await A.engine.sync()).ok).toBe(true);
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'retry.bin',
      bytes: new Uint8Array([10, 11, 12]),
    });

    failNextUpload = true;
    const failed = await A.engine.sync();
    expect(failed.ok).toBe(false);
    expect(failed.rejected).toContainEqual({ uuid: attachment.uuid, reason: 'simulated upload interruption' });
    expect((await A.store.query<{ content_synced: number; dirty: number }>(
      'SELECT content_synced, dirty FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0]).toEqual({ content_synced: 0, dirty: 0 });

    const retried = await A.engine.sync();
    expect(retried.ok).toBe(true);
    expect(retried.rejected).toEqual([]);
    expect((await A.store.query<{ content_synced: number }>(
      'SELECT content_synced FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0].content_synced).toBe(1);
  });

  it('recovers when attachment metadata was created but the push response was lost', async () => {
    const user = await newUser();
    let loseAttachmentResponse = false;
    const responseLossHttp: HttpClient = {
      async request(request) {
        if (request.method === 'POST' && request.url.endsWith('/api/sync/push') && typeof request.body === 'string') {
          const body = JSON.parse(request.body) as { changes?: Array<{ entity_type?: string }> };
          const hasAttachment = body.changes?.some((change) => change.entity_type === 'attachment') ?? false;
          const response = await http.request(request);
          if (hasAttachment && loseAttachmentResponse) {
            loseAttachmentResponse = false;
            throw new NetworkError('simulated lost push response');
          }
          return response;
        }
        return http.request(request);
      },
    };
    const A = await device(user, responseLossHttp);
    const license = await A.repo.createLicense({ description: 'lost attachment response' });
    expect((await A.engine.sync()).ok).toBe(true);
    const attachment = await A.repo.addAttachment(license.uuid, {
      name: 'recovered.bin',
      bytes: new Uint8Array([31, 32, 33]),
    });
    // Force the retried base_revision 0 push down the server-wins merge path.
    await A.store.exec('UPDATE attachments SET changed_at = ? WHERE uuid = ?', ['2000-01-01T00:00:00.000Z', attachment.uuid]);

    loseAttachmentResponse = true;
    const lost = await A.engine.sync();
    expect(lost.ok).toBe(false);
    expect((await A.store.query<{ dirty: number; content_synced: number }>(
      'SELECT dirty, content_synced FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0]).toEqual({ dirty: 1, content_synced: 0 });

    const recovered = await A.engine.sync();
    expect(recovered.ok).toBe(true);
    expect(recovered.pushed).toBe(0);
    expect(recovered.rejected).toEqual([]);
    expect((await A.store.query<{ dirty: number; content_synced: number }>(
      'SELECT dirty, content_synced FROM attachments WHERE uuid = ?', [attachment.uuid],
    ))[0]).toEqual({ dirty: 0, content_synced: 1 });
  });

  it('does not cache content if the downloaded bytes fail the SHA-256 check', async () => {
    const user = await newUser();
    const A = await device(user);
    const B = await device(user);
    const license = await A.repo.createLicense({ description: 'corrupt download' });
    await A.engine.sync();
    const bytes = new Uint8Array([21, 22, 23, 24]);
    const attachment = await A.repo.addAttachment(license.uuid, { name: 'valid.bin', bytes });
    await A.engine.sync();
    await B.engine.sync();

    const corruptHttp: HttpClient = {
      async request(request) {
        const response = await http.request(request);
        if (request.method !== 'GET' || !request.url.endsWith(`/attachments/${attachment.uuid}`)) return response;
        const corrupted = response.body.slice();
        corrupted[0] ^= 0xff;
        return { ...response, body: corrupted };
      },
    };
    const corruptApi = new ServerApi(corruptHttp, server.baseUrl, B.token);
    await expect(ensureAttachmentContent({ store: B.store, repo: B.repo, api: corruptApi }, attachment.uuid))
      .rejects.toThrow(/SHA-256 mismatch/);
    expect(await B.repo.getAttachmentContent(attachment.uuid)).toBeNull();
  });
});
