// An entry created, shared and given a file in the web app must arrive on a
// device that has synced before, and the file must be downloadable there.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers/server.js';
import { openMemoryStore } from './helpers/nodeStore.js';
import { fetchHttpClient } from '../src/http.js';
import { ServerApi } from '../src/api.js';
import { migrate } from '../src/schema.js';
import { LocalRepository } from '../src/repository.js';
import { SyncEngine } from '../src/sync.js';
import { ensureAttachmentContent } from '../src/attachments.js';

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
});
afterAll(async () => {
  await server?.stop();
});

it.each(['share', 'visibility'])('web entry reaches a device that synced before (%s)', async (way) => {
  const user = { username: `handy-${way}`, password: 'pw-test-12345' };
  const userId = await server.createUser(user);
  const http = fetchHttpClient(10000);
  const { token } = await new ServerApi(http, server.baseUrl).registerDevice({ ...user, name: 'handy', platform: 'android' });
  const store = openMemoryStore();
  await migrate(store);
  const repo = new LocalRepository(store);
  const api = new ServerApi(http, server.baseUrl, token);
  const engine = new SyncEngine({ store, repo, api });

  const authorization = `Bearer ${await server.adminToken()}`;
  const web = async (method: string, path: string, body: object) => {
    const isForm = body instanceof FormData;
    const res = await fetch(server.baseUrl + path, {
      method,
      headers: { authorization, ...(isForm ? {} : { 'content-type': 'application/json' }) },
      body: isForm ? body : JSON.stringify(body),
    });
    expect(res.ok).toBe(true);
    return res.json() as Promise<{ id: number }>;
  };

  const { id } = await web('POST', '/api/licenses', { description: `Web ${way}`, status: 'active' });
  const form = new FormData();
  form.append('file', new Blob(['# Notiz\n'], { type: 'text/markdown' }), 'notiz.md');
  await web('POST', `/api/licenses/${id}/attachments`, form);

  // The device syncs while the entry is still private: nothing arrives.
  expect((await engine.sync()).ok).toBe(true);
  expect(await repo.listLicenses({ search: `Web ${way}` })).toEqual([]);

  if (way === 'share') await web('POST', `/api/licenses/${id}/shares`, { user_id: userId });
  else await web('PUT', `/api/licenses/${id}/visibility`, { visibility: 'group' });

  expect((await engine.sync()).ok).toBe(true);
  const [license] = await repo.listLicenses({ search: `Web ${way}` });
  const [attachment] = await repo.listAttachments(license.uuid);
  expect(attachment.original_name).toBe('notiz.md');
  const load = async () => new TextDecoder().decode(await ensureAttachmentContent({ store, repo, api }, attachment.uuid));
  expect(await load()).toBe('# Notiz\n');

  // A device that knows the attachment without a hash (server up to 1.3.7)
  // gets it with the next revision.
  await store.exec('UPDATE attachments SET sha256 = NULL, content = NULL, content_synced = 0, base_revision = 0');
  await expect(load()).rejects.toThrow('no valid SHA-256');
  await store.exec("UPDATE sync_state SET value = '0' WHERE key = 'cursor'");
  expect((await engine.sync()).ok).toBe(true);
  expect(await load()).toBe('# Notiz\n');
});
