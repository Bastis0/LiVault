import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { startTestServer, type TestServer } from './helpers/server.js';
import { fetchHttpClient, ApiError, NetworkError } from '../src/http.js';
import { ServerApi, friendlyServerMessage } from '../src/api.js';
import { MemorySecretStore } from '../src/secrets.js';

const http = fetchHttpClient(5000);
const newUuid = () => randomUUID().replace(/-/g, '');

describe('friendlyServerMessage', () => {
  it('replaces an HTML page by a short hint', () => {
    const page = '<!DOCTYPE html><html><head><title>404 Not Found</title></head><body>Server Error</body></html>';
    const msg = friendlyServerMessage(404, page);
    expect(msg).toContain('HTTP 404');
    expect(msg).not.toContain('<');
  });
  it('keeps short plain texts, cuts long ones, names an empty answer by status', () => {
    expect(friendlyServerMessage(401, 'Invalid credentials')).toBe('Invalid credentials');
    expect(friendlyServerMessage(500, 'x'.repeat(500)).length).toBe(201);
    expect(friendlyServerMessage(502, '  ')).toBe('HTTP 502');
  });
});

describe('ServerApi', () => {
  let server: TestServer;
  let api: ServerApi;
  beforeAll(async () => {
    server = await startTestServer();
    const anon = new ServerApi(http, server.baseUrl + '/');
    const reg = await anon.registerDevice({ username: 'admin', password: 'admin123', name: 't', platform: 'test' });
    api = new ServerApi(http, server.baseUrl, reg.token);
  });
  afterAll(async () => {
    await server?.stop();
  });

  it('registerDevice returns a token', async () => {
    const reg = await new ServerApi(http, server.baseUrl).registerDevice({
      username: 'admin', password: 'admin123', name: 'x', platform: 'test',
    });
    expect(reg.token).toMatch(/^[0-9a-f]+$/);
    expect(typeof reg.deviceId).toBe('number');
    expect(typeof reg.userId).toBe('number');
  });

  it('wrong password gives ApiError 401 without credentials in the message', async () => {
    const err = await new ServerApi(http, server.baseUrl)
      .registerDevice({ username: 'admin', password: 'wrong-pw-xyz', name: 'x', platform: 'test' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ApiError');
    expect(err.status).toBe(401);
    expect(err.message).not.toContain('wrong-pw-xyz');
  });

  it('pull(0) with token returns a page', async () => {
    const r = await api.pull(0);
    expect(Array.isArray(r.changes)).toBe(true);
    expect(typeof r.next_cursor).toBe('number');
    expect(r.has_more).toBe(false);
  });

  it('pull without token gives ApiError 401', async () => {
    const err = await new ServerApi(http, server.baseUrl).pull(0).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
  });

  it('push([]) returns []', async () => {
    expect(await api.push([])).toEqual([]);
  });

  it('closed port gives NetworkError', async () => {
    const err = await new ServerApi(http, 'http://127.0.0.1:1').pull(0).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.name).toBe('NetworkError');
  });

  it('times out with NetworkError and leaves no hanging request', async () => {
    const { createServer } = await import('node:net');
    const sockets = new Set<import('node:net').Socket>();
    const srv = createServer((sock) => {
      sockets.add(sock); // accepts, never answers
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const err = await fetchHttpClient(150)
      .request({ method: 'GET', url: `http://127.0.0.1:${port}/` })
      .catch((e) => e);
    sockets.forEach((s) => s.destroy());
    await new Promise((r) => srv.close(r));
    expect(err).toBeInstanceOf(NetworkError);
  });

  it('binary attachment round trip is byte-identical; wrong sha256 gives 400', async () => {
    const licUuid = newUuid();
    const now = new Date().toISOString();
    const [lic] = await api.push([
      { entity_type: 'license', uuid: licUuid, base_revision: 0, fields: { description: 'x' }, changed_at: now },
    ]);
    expect(lic.status).toBe('created');

    const bytes = new Uint8Array(randomBytes(4096));
    bytes[0] = 0x00;
    bytes[1] = 0xff;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const attUuid = newUuid();
    const [att] = await api.push([
      {
        entity_type: 'attachment', uuid: attUuid, base_revision: 0, changed_at: now,
        fields: { license_uuid: licUuid, original_name: 'a.bin', file_size: bytes.length, mime_type: 'application/pdf' },
      },
    ]);
    expect(att.status).toBe('created');

    const bad = await api
      .uploadAttachment(attUuid, bytes, { sha256: '0'.repeat(64), originalName: 'a.bin' })
      .catch((e) => e);
    expect(bad).toBeInstanceOf(ApiError);
    expect(bad.status).toBe(400);

    const up = await api.uploadAttachment(attUuid, bytes, { sha256, originalName: 'a.bin' });
    expect(up.sha256).toBe(sha256);
    const down = await api.downloadAttachment(attUuid);
    expect(Buffer.from(down).equals(Buffer.from(bytes))).toBe(true);
    const pulled = await api.pull(0);
    expect(pulled.changes.find((change) => change.entity_uuid === attUuid)?.payload?.mime_type).toBe('application/pdf');
  });
});

describe('MemorySecretStore', () => {
  it('stores, reads and deletes', async () => {
    const s = new MemorySecretStore();
    expect(await s.get('k')).toBeNull();
    await s.set('k', 'v');
    expect(await s.get('k')).toBe('v');
    await s.delete('k');
    expect(await s.get('k')).toBeNull();
  });
});
